"""Per-clip loudness measurement (EBU R128 / LUFS) via ffmpeg's loudnorm filter,
and project-wide audio normalisation.

Each clip's integrated loudness is measured over its source range, then a
constant gain ``norm_gain_db = target - measured`` is stored on the clip so every
clip lands at the same target loudness when the gains are applied.

This gain is NOT a loudnorm filter applied at render time — the app does not
render video; it exports editor XML (xmeml/fcpxml) and previews client-side. So
normalisation must be pre-computed as a per-clip dB gain and expressed in the
export XML and the preview mix (see export.py / xmeml.py / fcpxml.py and the
frontend preview wiring)."""
from __future__ import annotations

import json
import logging
import re
import subprocess
from pathlib import Path
from typing import Callable

from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import db as dbm
from ..models import TimelineClip, Video
from . import frames

log = logging.getLogger(__name__)

# loudnorm prints its measurement as a multi-line JSON block on stderr; grab the
# block that opens with "input_i" (the integrated loudness field).
_LOUDNORM_JSON_RE = re.compile(r'\{\s*"input_i"\s*:.*?\}', re.S)

# Clamp the per-clip normalisation gain so one wildly-quiet clip can't demand an
# absurd boost (which would clip hard and swamp the mix). Matches the UI clamp.
GAIN_MIN_DB = -24.0
GAIN_MAX_DB = 24.0
# Below this measured loudness the input is effectively silent (loudnorm reports
# -inf or -70 for all-gated audio); leave the gain at 0 rather than +inf.
SILENT_LUFS = -70.0


def measure_clip_lufs(video_path: Path, source_in: float, source_out: float) -> float:
    """Integrated loudness (LUFS, EBU R128) of a clip's source range.

    Runs ffmpeg's loudnorm in measurement mode over ``-ss source_in -t dur``
    (fast seek before -i, like frames.extract_frame), decodes to null, and parses
    the JSON block loudnorm prints on stderr. Returns the input integrated
    loudness. Returns -inf for an empty range; the caller treats that as skip."""
    dur = max(0.0, source_out - source_in)
    if dur <= 0:
        return float("-inf")
    args = [
        "-ss", f"{source_in:.3f}",
        "-t", f"{dur:.3f}",
        "-i", str(video_path),
        "-af", "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json",
        "-f", "null",
        "-",
    ]
    # NOTE: -loglevel must be info (or warning) here, NOT error — loudnorm emits
    # its JSON at info level, so frames._run_ffmpeg (which uses -loglevel error)
    # would suppress it. Capture stderr and parse the block out.
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "info", "-y", *args],
        capture_output=True,
        text=True,
        timeout=120,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg loudnorm failed: {(proc.stderr or '').strip()[-400:]}")
    m = _LOUDNORM_JSON_RE.search(proc.stderr or "")
    if not m:
        raise RuntimeError("loudnorm produced no JSON measurement")
    info = json.loads(m.group(0))
    return float(info["input_i"])


def _clip_video_path(video: Video | None, video_dir: Path) -> Path | None:
    """Absolute media path for a clip's source video, mirroring export._gather."""
    if video is None:
        return None
    base = Path(video.source.path) if video.source is not None else video_dir
    return base / video.rel_path


def _clip_measure_path(video: Video | None, video_dir: Path, raw_path: Path) -> Path:
    """Best local file to measure a clip's loudness on.

    Prefers the per-video ``preview.mp3`` derivative over the raw source: the
    source often lives on a network share (UNC/SMB) where ffmpeg's loudnorm
    times out (>120 s) just reading a large MOV's moov atom. ``preview.mp3`` is
    the source's full audio extracted locally (see ``frames.make_clip_audio``),
    so the clip's ``source_in``/``source_out`` map to identical offsets and the
    integrated LUFS is within ~0.1 LU of measuring the raw file — well inside
    EBU's ±1 LU tolerance.

    If ``preview.mp3`` is absent it is generated on demand (one cheap audio-only
    demux+encode, cached for next time); only when it can't be produced (e.g.
    preview-audio extraction disabled, or no audio stream) do we fall back to the
    raw source, which may still time out over a slow link."""
    if video is None:
        return raw_path
    preview = dbm.cache_dir_for(video_dir) / video.cache_key / "preview.mp3"
    if preview.is_file():
        return preview
    try:
        generated = frames.make_clip_audio(raw_path, preview.parent)
    except Exception as exc:  # noqa: BLE001 - measurement must still be attempted
        log.debug("normalize: preview-audio generation failed for %s: %s", raw_path.name, exc)
        generated = None
    return generated or raw_path


def normalize_project(
    db: Session,
    video_dir: Path,
    target_lufs: float = -16.0,
    on_progress: Callable[[int, int, TimelineClip], None] | None = None,
) -> list[dict]:
    """Measure every clip and store ``norm_gain_db = clamp(target - measured)``.

    Clips with no resolvable file, or whose audio measures as silent (-inf / very
    low), keep ``norm_gain_db = 0``. Per-clip failures are captured in the report
    instead of aborting the whole run. The caller is responsible for committing.

    Only ``TimelineClip`` rows are normalised — the background song is a separate
    concept and is intentionally left untouched.

    ``on_progress(i, total, clip)`` is called at the start of each clip (1-indexed)
    so the caller can report per-clip progress over SSE without changing behavior."""
    clips = list(db.scalars(select(TimelineClip)))
    video_ids = [c.video_id for c in clips]
    videos = {v.id: v for v in db.scalars(select(Video).where(Video.id.in_(video_ids)))} if video_ids else {}
    report: list[dict] = []
    total = len(clips)
    measured_n = skipped_n = error_n = 0
    log.info("normalize: %d clip(s) → target %.1f LUFS", total, target_lufs)
    for i, clip in enumerate(clips, start=1):
        if on_progress is not None:
            on_progress(i, total, clip)
        entry: dict = {"clip_id": clip.id}
        video = videos.get(clip.video_id)
        raw_path = _clip_video_path(video, video_dir)
        if raw_path is None or not raw_path.exists():
            error_n += 1
            clip.norm_gain_db = 0.0
            entry["error"] = "missing media"
            log.warning("normalize clip %d/%d (id %d): missing media", i, total, clip.id)
            report.append(entry)
            continue
        # Measure on the local preview.mp3 derivative where possible — the raw
        # source may be on a slow network share where loudnorm times out reading
        # the moov atom. preview.mp3 is the full source audio, so the clip's
        # source_in/out map to identical offsets (LUFS within ~0.1 LU of raw).
        measure_path = _clip_measure_path(video, video_dir, raw_path)
        try:
            measured = measure_clip_lufs(measure_path, clip.source_in, clip.source_out)
        except Exception as exc:  # one bad file must not fail the batch
            error_n += 1
            clip.norm_gain_db = 0.0
            entry["error"] = str(exc)[:200]
            log.warning("normalize clip %d/%d (id %d): %s", i, total, clip.id, exc)
            report.append(entry)
            continue
        if measured == float("-inf") or measured <= SILENT_LUFS:
            skipped_n += 1
            clip.norm_gain_db = 0.0
            entry["measured_lufs"] = None
            log.info("normalize clip %d/%d (id %d): silent (%.1f LUFS) → +0.0 dB", i, total, clip.id, measured)
            report.append(entry)
            continue
        measured_n += 1
        gain = target_lufs - measured
        clip.norm_gain_db = max(GAIN_MIN_DB, min(GAIN_MAX_DB, gain))
        entry["measured_lufs"] = round(measured, 2)
        entry["norm_gain_db"] = round(clip.norm_gain_db, 2)
        log.info(
            "normalize clip %d/%d (id %d): %.1f LUFS → %+.1f dB",
            i, total, clip.id, measured, clip.norm_gain_db,
        )
        report.append(entry)
    log.info("normalize done: %d measured, %d skipped, %d error(s)", measured_n, skipped_n, error_n)
    return report
