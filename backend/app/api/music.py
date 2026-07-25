"""Song analysis results, waveform peaks, and section editing."""
from __future__ import annotations

import json
from pathlib import Path

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from sqlalchemy import select

from .. import db as dbm, settings
from ..events import broadcaster
from ..models import Project, Song, SongSection
from ..services import ai, jobs, lyrics as lyrics_svc, pipeline
from .deps import resolve_project

router = APIRouter()

AUDIO_EXTENSIONS = {".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".aiff"}


def _lyrics_dict(song: Song) -> dict | None:
    row = song.lyrics
    if row is None:
        return None
    out = {
        "status": row.status,
        "error": row.error,
        "language": row.language,
        "model": row.model,
        "segments": row.segments,
        "vocal_ranges": [],
        "instrumental_ranges": [],
    }
    if row.status == "ready":
        vocals = lyrics_svc.vocal_ranges(row.segments)
        out["vocal_ranges"] = vocals
        out["instrumental_ranges"] = lyrics_svc.instrumental_ranges(
            vocals, song.duration, settings.get().lyrics.min_instrumental_gap
        )
    return out


def _song_dict(song: Song) -> dict:
    lyr = _lyrics_dict(song)
    vocals = lyr["vocal_ranges"] if lyr and lyr["status"] == "ready" else None
    return {
        "path": song.path,
        "duration": song.duration,
        "bpm": song.bpm,
        "beats": song.beats,
        "downbeats": song.downbeats,
        "status": song.status,
        "error": song.error,
        "muted": song.muted,
        "volume": song.volume,
        "lyrics": lyr,
        "lyrics_enabled": settings.get().lyrics.enabled,
        "sections": [
            {
                "id": s.id,
                "start": s.start,
                "end": s.end,
                "label": s.label,
                "source": s.source,
                "energy": s.energy,
                "vocal_ratio": (
                    lyrics_svc.vocal_ratio(s.start, s.end, vocals)
                    if vocals is not None
                    else None
                ),
            }
            for s in song.sections
        ],
    }


@router.get("/projects/{pid}/song")
def song_get(pid: str) -> dict:
    video_dir = resolve_project(pid)
    with dbm.open_session(video_dir) as db:
        song = db.scalar(select(Song))
        if song is None:
            raise HTTPException(404, "no song set")
        return _song_dict(song)


class RelinkSong(BaseModel):
    path: str


@router.post("/projects/{pid}/song/relink")
def song_relink(pid: str, body: RelinkSong) -> dict:
    """Re-point the song at a new file location WITHOUT losing its analysis
    (BPM, beats, sections, lyrics). Use it when the audio file was moved or
    renamed on disk — e.g. after relocating media independently of the project.
    Only the recorded path changes; everything else is kept."""
    video_dir = resolve_project(pid)
    new = Path(body.path).expanduser()
    if not new.is_file():
        raise HTTPException(400, f"not a file: {new}")
    if new.suffix.lower() not in AUDIO_EXTENSIONS:
        raise HTTPException(400, f"unsupported audio format: {new.suffix}")
    resolved = str(new.resolve())
    with dbm.open_session(video_dir) as db:
        song = db.scalar(select(Song))
        if song is None:
            raise HTTPException(404, "no song set")
        song.path = resolved
        project = db.scalar(select(Project))
        if project is not None:
            project.song_path = resolved
        db.commit()
        result = _song_dict(song)
    broadcaster.publish(pid, "song", {})
    return result


class SongAudioUpdate(BaseModel):
    muted: bool | None = None
    volume: float | None = None


@router.patch("/projects/{pid}/song/audio")
def song_audio_update(pid: str, body: SongAudioUpdate) -> dict:
    """Mute / volume for the main song audio lane."""
    video_dir = resolve_project(pid)
    with dbm.open_session(video_dir) as db:
        song = db.scalar(select(Song))
        if song is None:
            raise HTTPException(404, "no song set")
        if body.muted is not None:
            song.muted = body.muted
        if body.volume is not None:
            song.volume = max(0.0, min(4.0, body.volume))  # up to ~+12 dB
        db.commit()
        result = {"muted": song.muted, "volume": song.volume}
    broadcaster.publish(pid, "timeline", {"source": "song-audio"})
    return result


@router.get("/projects/{pid}/song/peaks")
def song_peaks(pid: str) -> dict:
    video_dir = resolve_project(pid)
    path = dbm.cache_dir_for(video_dir) / "song_peaks.json"
    if not path.is_file():
        raise HTTPException(404, "peaks not ready")
    return json.loads(path.read_text())


@router.post("/projects/{pid}/song/reanalyze")
def song_reanalyze(pid: str) -> dict:
    video_dir = resolve_project(pid)
    with dbm.open_session(video_dir) as db:
        if db.scalar(select(Song)) is None:
            raise HTTPException(404, "no song set")
    pipeline.queue_song_job(pid, video_dir)
    return {"ok": True}


@router.post("/projects/{pid}/song/lyrics")
def song_transcribe(pid: str) -> dict:
    """(Re)run the lyrics transcription for the song (local Whisper or
    Gemini via agy, per Settings)."""
    video_dir = resolve_project(pid)
    if not settings.get().lyrics.enabled:
        raise HTTPException(409, "Lyrics analysis is disabled — enable it in Settings.")
    if not lyrics_svc.available():
        raise HTTPException(409, lyrics_svc.unavailable_reason())
    with dbm.open_session(video_dir) as db:
        song = db.scalar(select(Song))
        if song is None or song.status != "ready":
            raise HTTPException(409, "song not analyzed yet")
    if not pipeline.queue_lyrics_job(pid, video_dir, force=True):
        raise HTTPException(409, "a lyrics transcription is already running")
    return {"ok": True}


@router.post("/projects/{pid}/song/label")
def song_label(pid: str) -> dict:
    """Re-run AI semantic labeling on existing sections."""
    video_dir = resolve_project(pid)
    if not ai.available():
        raise HTTPException(409, ai.unavailable_reason())
    with dbm.open_session(video_dir) as db:
        song = db.scalar(select(Song))
        if song is None or song.status != "ready":
            raise HTTPException(409, "song not analyzed yet")

    def work(job):
        with dbm.open_session(video_dir) as db:
            song = db.scalar(select(Song))
            sections = [
                {"start": s.start, "end": s.end, "energy": s.energy, "cluster": 0}
                for s in song.sections
            ]
            if song.lyrics is not None and song.lyrics.status == "ready":
                lyrics_svc.attach_hints(sections, song.lyrics.segments)
            labels = ai.label_sections(song.duration, song.bpm or 0.0, sections)
            for section, label in zip(song.sections, labels):
                if label:
                    section.label = label
                    section.source = "ai"
            db.commit()
        broadcaster.publish(pid, "song", {})

    jobs.submit(pid, "label", "label sections", work, pool="ai")
    return {"ok": True}


class SectionEdit(BaseModel):
    label: str | None = None
    start: float | None = None
    end: float | None = None


@router.patch("/projects/{pid}/song/sections/{sid}")
def section_update(pid: str, sid: int, body: SectionEdit) -> dict:
    video_dir = resolve_project(pid)
    with dbm.open_session(video_dir) as db:
        section = db.get(SongSection, sid)
        if section is None:
            raise HTTPException(404, "section not found")
        if body.label is not None:
            section.label = body.label
            section.source = "user"
        if body.start is not None:
            section.start = body.start
        if body.end is not None:
            section.end = body.end
        db.commit()
    broadcaster.publish(pid, "song", {})
    return {"ok": True}


class SectionSplit(BaseModel):
    at: float


@router.post("/projects/{pid}/song/sections/{sid}/split")
def section_split(pid: str, sid: int, body: SectionSplit) -> dict:
    video_dir = resolve_project(pid)
    with dbm.open_session(video_dir) as db:
        section = db.get(SongSection, sid)
        if section is None:
            raise HTTPException(404, "section not found")
        if not section.start + 0.5 < body.at < section.end - 0.5:
            raise HTTPException(400, "split point outside section")
        db.add(
            SongSection(
                song_id=section.song_id,
                start=body.at,
                end=section.end,
                label="",
                source="user",
                energy=section.energy,
            )
        )
        section.end = body.at
        section.source = "user"
        db.commit()
    broadcaster.publish(pid, "song", {})
    return {"ok": True}


@router.delete("/projects/{pid}/song/sections/{sid}")
def section_merge_left(pid: str, sid: int) -> dict:
    """Deleting a section merges it into its left neighbour (or extends the
    right neighbour when it is the first section)."""
    video_dir = resolve_project(pid)
    with dbm.open_session(video_dir) as db:
        section = db.get(SongSection, sid)
        if section is None:
            raise HTTPException(404, "section not found")
        song = db.get(Song, section.song_id)
        ordered = sorted(song.sections, key=lambda s: s.start)
        idx = next(i for i, s in enumerate(ordered) if s.id == sid)
        if len(ordered) <= 1:
            raise HTTPException(400, "cannot delete the only section")
        if idx > 0:
            ordered[idx - 1].end = section.end
        else:
            ordered[idx + 1].start = section.start
        db.delete(section)
        db.commit()
    broadcaster.publish(pid, "song", {})
    return {"ok": True}
