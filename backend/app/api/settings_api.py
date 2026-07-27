"""Application settings endpoints + per-project frame re-extraction."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException
from sqlalchemy import select

from .. import db as dbm, logbuffer, settings
from ..events import broadcaster
from ..models import Video
from ..services import agy_auth, ai, frames, pipeline
from .deps import resolve_project

router = APIRouter()


@router.get("/settings")
def settings_get() -> dict:
    data = settings.get().model_dump()
    data["ai_status"] = {
        "available": ai.available(),
        "provider": ai.provider(),
        "agy_installed": agy_auth.installed(),
    }
    return data


@router.put("/settings")
def settings_put(body: settings.Settings) -> dict:
    settings.save(body)
    logbuffer.apply_level()  # apply the verbose-logging toggle live
    return settings_get()


@router.post("/settings/test_ai")
def settings_test_ai() -> dict:
    """Send a trivial prompt through the configured provider."""
    return ai.test_connection()


# --- Antigravity CLI (agy) in-app sign-in -------------------------------------
# agy stores its OAuth token in the OS keyring, which is empty on a fresh server
# container. These endpoints drive `agy auth login` from the browser so the user
# doesn't need an SSH session to sign in once.

@router.get("/agy/auth/status")
def agy_auth_status() -> dict:
    """Cheap status: is agy installed, and is a sign-in already waiting for a code?"""
    return agy_auth.status()


@router.post("/agy/auth/probe")
def agy_auth_probe() -> dict:
    """Actively check whether agy is signed in (runs a trivial `agy -p` call)."""
    return agy_auth.probe()


@router.post("/agy/auth/start")
def agy_auth_start() -> dict:
    """Start `agy auth login` and return the authorization URL it prints."""
    try:
        url = agy_auth.start()
    except Exception as exc:  # noqa: BLE001 - surface the message to the UI
        raise HTTPException(400, str(exc))
    return {"url": url}


@router.post("/agy/auth/complete")
def agy_auth_complete(body: dict) -> dict:
    """Paste the authorization code into the waiting sign-in."""
    code = str(body.get("code", "")).strip()
    if not code:
        raise HTTPException(400, "No code provided.")
    return agy_auth.submit_code(code)


@router.post("/agy/auth/cancel")
def agy_auth_cancel() -> dict:
    """Kill a pending sign-in."""
    return agy_auth.cancel()


@router.post("/agy/models")
def agy_models() -> dict:
    """Run ``agy models`` on the backend, cache the result in settings, and
    return it so the Settings page can populate the Model dropdown with the
    account's actually-reachable models (instead of a hardcoded list).

    On success the list is persisted (``ai.agy_models``) so it survives a page
    reload; on any failure the previously cached list is left untouched."""
    res = agy_auth.list_models()
    if res["models"]:
        s = settings.get()
        # Re-read in case the in-memory cache changed; assign + save atomically
        # under settings' own lock.
        s.ai.agy_models = res["models"]
        settings.save(s)
    return res


@router.post("/projects/{pid}/reextract")
def project_reextract(pid: str) -> dict:
    """Delete derived frames/thumbnails/filmstrips and re-queue media jobs so
    the current frame settings take effect on every video of the project."""
    video_dir = resolve_project(pid)
    with dbm.open_session(video_dir) as db:
        videos = list(db.scalars(select(Video)))
        for v in videos:
            frames.clear_derived_frames(pipeline.video_cache(video_dir, v.cache_key))
            v.frame_count = 0
        db.commit()
    for v in videos:
        pipeline.queue_media_job(pid, video_dir, v.id)
    return {"queued": len(videos)}


@router.post("/projects/{pid}/clear_analysis")
def project_clear_analysis(pid: str) -> dict:
    """Delete the AI-generated analysis (description, score, hashtags, raw
    response) from every video in this project. Use this when the AI produced
    wrong or mixed-up descriptions (e.g. after the agy shared-scratch bug) and
    you want them gone. Extracted frames are kept; clips go back to 'extracted'
    so analysis can be re-run manually from the Library when you're ready.
    Does NOT re-run the AI itself.
    """
    video_dir = resolve_project(pid)
    with dbm.open_session(video_dir) as db:
        videos = list(db.scalars(select(Video)))
        cleared = 0
        for v in videos:
            if v.status == "analyzing":
                continue  # a job is mid-flight; leave it alone
            if v.analysis is not None:
                db.delete(v.analysis)
                cleared += 1
            # Reset terminal states so the clip can be re-analyzed later.
            # pending/extracting are left alone (media not ready).
            if v.status in ("ready", "error"):
                v.status = "extracted"
                v.error = None
        db.commit()
    broadcaster.publish(pid, "videos", {})
    return {"cleared": cleared}
