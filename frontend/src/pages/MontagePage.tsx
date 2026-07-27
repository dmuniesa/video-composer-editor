import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, media, fmtTime, fmtBytes } from '../lib/api'
import { useProjectEvents } from '../lib/sse'
import { usePreviewGain } from '../lib/usePreviewGain'
import type { ComposeReport, SongInfo, TimelineClip, Track, Video } from '../lib/types'
import InfoTip from '../components/InfoTip'
import {
  IcChevronDown, IcDownload, IcFilm, IcGear, IcLevels, IcMagnet, IcMonitor, IcNormalize, IcPause, IcPlay,
  IcPin, IcPlus, IcRange, IcRedo, IcRefresh, IcRipple, IcScissors, IcSkipBack, IcSparkles, IcStar, IcTrackMinus,
  IcTrackPlus, IcTrash, IcUndo, IcVolumeOff, IcVolumeOn, IcZoomIn, IcZoomOut,
} from '../components/icons'
import ScrubThumb from '../components/ScrubThumb'
import StarRating from '../components/StarRating'
import VideoDetail from '../components/VideoDetail'
import Waveform from '../components/Waveform'
import { folderKey, folderKeyList, matchesQuery } from '../lib/videoFilter'
import { sectionColor } from './MusicPage'

const RULER_H = 26
const TL_AUDIO_H = 88 // mirrors .tl-audio height in index.css — where the video tracks begin
const HEADER_W = 44 // width of the fixed (sticky-left) lane-header column
const SNAP_PX = 8
/** seconds before a clip boundary to start preloading the next clip into the
 *  idle <video>, so the swap at the boundary is seamless (no black frame). */
const PRELOAD_LOOKAHEAD = 2

const SEQ_RATIOS = [
  { label: '16:9', w: 16, h: 9 },
  { label: '9:16', w: 9, h: 16 },
  { label: '4:3', w: 4, h: 3 },
  { label: '1:1', w: 1, h: 1 },
  { label: '21:9', w: 21, h: 9 },
  { label: '4:5', w: 4, h: 5 },
]
const SEQ_TIERS = [
  { label: '4K', v: 2160 },
  { label: '1440p', v: 1440 },
  { label: '1080p', v: 1080 },
  { label: '720p', v: 720 },
  { label: '480p', v: 480 },
]

type SortKey = 'recorded' | 'name' | 'duration' | 'stars' | 'ai'

const SORT_OPTIONS: { key: SortKey; label: string; cmp: (a: Video, b: Video) => number }[] = [
  {
    key: 'recorded',
    label: 'Recording order',
    // shot_at ascending; files without a capture date fall to the end, then by name
    cmp: (a, b) =>
      (a.shot_at ? Date.parse(a.shot_at) : Infinity) - (b.shot_at ? Date.parse(b.shot_at) : Infinity) ||
      a.filename.localeCompare(b.filename),
  },
  { key: 'name', label: 'Name (A→Z)', cmp: (a, b) => a.filename.localeCompare(b.filename) },
  { key: 'duration', label: 'Duration (long→short)', cmp: (a, b) => b.duration - a.duration },
  {
    key: 'stars',
    label: 'Rating',
    cmp: (a, b) => b.stars - a.stars || (b.ai_score ?? 0) - (a.ai_score ?? 0),
  },
  { key: 'ai', label: 'AI score', cmp: (a, b) => (b.ai_score ?? -1) - (a.ai_score ?? -1) },
]

interface DragState {
  clipId: number
  mode: 'move' | 'trim-l' | 'trim-r'
  startX: number
  orig: TimelineClip
  trackId: number
  /** local preview while dragging */
  preview: TimelineClip
  previewTrackId: number
}

// Volume is stored as linear gain; the lane header offers it as a dB dropdown.
const DB_OPTIONS = [6, 3, 0, -3, -6, -9, -12, -18, -24]
const dbToGain = (db: number) => Math.pow(10, db / 20)
const gainToDbOption = (g: number): number => {
  if (g <= 0) return DB_OPTIONS[DB_OPTIONS.length - 1]
  const db = 20 * Math.log10(g)
  return DB_OPTIONS.reduce((best, o) => (Math.abs(o - db) < Math.abs(best - db) ? o : best), DB_OPTIONS[0])
}

/** Separate mute toggle + volume icon that opens a compact dB dropdown.
 * Kept as narrow as possible for the fixed header column. */
function AudioControls({
  muted,
  volume,
  onToggleMute,
  onVolume,
}: {
  muted: boolean
  volume: number
  onToggleMute: () => void
  onVolume: (v: number) => void
}) {
  const [open, setOpen] = useState(false)
  const db = gainToDbOption(volume)
  return (
    <div className={`vol-drop ${open ? 'open' : ''}`} onPointerDown={(e) => e.stopPropagation()}>
      <button
        className={`vol-mute ${muted ? 'on' : ''}`}
        title={muted ? 'Unmute' : 'Mute'}
        onClick={onToggleMute}
      >
        {muted ? <IcVolumeOff /> : <IcVolumeOn />}
      </button>
      <button
        className={`vol-trigger ${muted ? 'muted' : ''}`}
        title={`Volume ${db > 0 ? '+' : ''}${db} dB`}
        onClick={() => setOpen((o) => !o)}
      >
        <IcLevels />
      </button>
      {open && (
        <>
          <div
            className="vol-overlay"
            onPointerDown={(e) => {
              e.stopPropagation()
              setOpen(false)
            }}
          />
          <div className="vol-list" onPointerDown={(e) => e.stopPropagation()}>
            {DB_OPTIONS.map((o) => (
              <button
                key={o}
                className={`vol-opt ${!muted && o === db ? 'sel' : ''}`}
                onClick={() => {
                  onVolume(dbToGain(o))
                  setOpen(false)
                }}
              >
                {o > 0 ? `+${o}` : o} dB
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

export default function MontagePage({ pid }: { pid: string }) {
  const navigate = useNavigate()
  const [videos, setVideos] = useState<Video[]>([])
  const [ctx, setCtx] = useState<{ x: number; y: number; videoId: number } | null>(null)
  const [detailId, setDetailId] = useState<number | null>(null)
  const [binQuery, setBinQuery] = useState('')
  const [binFolder, setBinFolder] = useState('*')
  const [song, setSong] = useState<SongInfo | null>(null)
  const [peaks, setPeaks] = useState<[number, number][]>([])
  /** per-video audio waveform peaks, for the clip-audio lanes (loaded lazily) */
  const [videoPeaks, setVideoPeaks] = useState<Map<number, [number, number][]>>(new Map())
  const peaksRequested = useRef<Set<number>>(new Set())
  /** collapsed lane headers (declutter only): keys 'song' | `v${id}` | `a${id}` */
  const [hidden, setHidden] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(`montageHidden:${pid}`) || '[]'))
    } catch {
      return new Set()
    }
  })
  const toggleHidden = (key: string) =>
    setHidden((h) => {
      const n = new Set(h)
      if (n.has(key)) n.delete(key)
      else n.add(key)
      localStorage.setItem(`montageHidden:${pid}`, JSON.stringify([...n]))
      return n
    })
  const [tracks, setTracks] = useState<Track[]>([])
  const [canUndo, setCanUndo] = useState(false)
  const [canRedo, setCanRedo] = useState(false)
  const [pxPerSec, setPxPerSec] = useState(20)
  const [snap, setSnap] = useState(true)
  const [selectedClip, setSelectedClip] = useState<number | null>(null)
  const [clipCtx, setClipCtx] = useState<{ x: number; y: number; clipId: number } | null>(null)
  const [gapCtx, setGapCtx] = useState<{ x: number; y: number; trackId: number; time: number } | null>(null)
  /** right-click menu on a clip's audio lane (per-clip dB editor) */
  const [audioClipCtx, setAudioClipCtx] = useState<{ x: number; y: number; clipId: number } | null>(null)
  const [audioGainInput, setAudioGainInput] = useState('0')
  const [normalizeAudio, setNormalizeAudio] = useState(false)
  const [normalizeTargetLufs, setNormalizeTargetLufs] = useState(-16)
  const [normalizing, setNormalizing] = useState(false)
  /** progress of an in-flight normalize job, shown in the inspector status bar */
  const [normJob, setNormJob] = useState<{ progress: number; message: string } | null>(null)
  /** timeline time where a drag/drop is currently butting against a clip edge — drives the black snap line */
  const [snapEdge, setSnapEdge] = useState<number | null>(null)
  const [speedInput, setSpeedInput] = useState('1')
  const [compFps, setCompFps] = useState(25)
  const [compW, setCompW] = useState(1920)
  const [compH, setCompH] = useState(1080)
  const [seqOpen, setSeqOpen] = useState(false)
  const [binView, setBinView] = useState<'list' | 'details' | 'grid'>(
    () => (localStorage.getItem('montageBinView') as 'list' | 'details' | 'grid') || 'list',
  )
  /** grid view: thumbnail card width (px) */
  const [binGridSize, setBinGridSize] = useState(
    () => Number(localStorage.getItem('montageBinGridSize')) || 140,
  )
  /** grid view: number of thumbnail columns */
  const [binGridCols, setBinGridCols] = useState(
    () => Number(localStorage.getItem('montageBinGridCols')) || 2,
  )
  /** thumbnail-size popover (grid view only) */
  const [gridSizePopOpen, setGridSizePopOpen] = useState(false)
  const gridBtnRef = useRef<HTMLButtonElement>(null)
  /** viewport-fixed popover position, captured on open so panel resizes while
      dragging the slider don't move the popover out from under the cursor */
  const [sizePopPos, setSizePopPos] = useState<{ top: number; right: number } | null>(null)
  const [binWidth, setBinWidth] = useState(() => Number(localStorage.getItem('montageBinWidth')) || 300)
  const [binSort, setBinSort] = useState<SortKey>(
    () => (localStorage.getItem('montageBinSort') as SortKey) || 'recorded',
  )
  /** show AI-suggested ranges (highlights) as extra draggable bin entries */
  const [showAiRanges, setShowAiRanges] = useState(
    () => localStorage.getItem('montageShowAiRanges') === '1',
  )
  const [drag, setDrag] = useState<DragState | null>(null)
  const [dropTrack, setDropTrack] = useState<number | null>(null)
  /** payload of the bin item being dragged, so we can preview its size/position over a track */
  const [binDrag, setBinDrag] = useState<{ video_id: number; t_in: number; t_out: number } | null>(null)
  /** snapped drop position while hovering a track with a bin item */
  const [dropPos, setDropPos] = useState<{ trackId: number; time: number } | null>(null)
  // `playhead` is NOT React state on purpose: the RAF loop advances it ~60×/sec,
  // and as state it re-rendered this whole (huge) page every frame. It now lives
  // in `playheadRef` (painted straight to the DOM); the preview <video>/<audio>
  // are synced imperatively from the same RAF tick — no React commits per frame.
  const [previewOpen, setPreviewOpen] = useState(true)
  const [previewLowRes, setPreviewLowRes] = useState(
    () => localStorage.getItem('montagePreviewLowRes') !== '0',
  )
  /** clip audio in the preview (preview.mp3). Off = only the mute video + song. */
  const [clipAudioOn, setClipAudioOn] = useState(
    () => localStorage.getItem('montageClipAudio') !== '0',
  )
  /** auto-scroll the timeline to keep the playhead in view during playback */
  const [followPlayhead, setFollowPlayhead] = useState(
    () => localStorage.getItem('montageFollowPlayhead') !== '0',
  )
  /** null = default position (anchored bottom-right via CSS); otherwise the last
   *  dragged position, kept for the session. */
  const [popPos, setPopPos] = useState<{ x: number; y: number } | null>(() => {
    const raw = sessionStorage.getItem('montagePreviewPos')
    try { return raw ? JSON.parse(raw) : null } catch { return null }
  })
  /** null = CSS default size; otherwise the last size from the native resize:both
   *  handle, kept for the session. */
  const [previewSize, setPreviewSize] = useState<{ w: number; h: number } | null>(() => {
    const raw = sessionStorage.getItem('montagePreviewSize')
    try { return raw ? JSON.parse(raw) : null } catch { return null }
  })
  const [playing, setPlaying] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [toast, setToast] = useState('')
  const [composerProvider, setComposerProvider] = useState('mcp')
  const [composerAvailable, setComposerAvailable] = useState(false)
  const [instructions, setInstructions] = useState('')
  const [composing, setComposing] = useState(false)
  const [composeResult, setComposeResult] = useState('')
  // Collapsible bin sections — Auto-compose, External response, Clips. Each
  // remembers its open/collapsed state for the browser session (a workspace
  // layout preference, not project data), so sessionStorage, not localStorage.
  const [composeOpen, setComposeOpen] = useState(
    () => sessionStorage.getItem('montageSec:compose') !== '0',
  )
  const [externalOpen, setExternalOpen] = useState(
    () => sessionStorage.getItem('montageSec:external') !== '0',
  )
  const [clipsOpen, setClipsOpen] = useState(
    () => sessionStorage.getItem('montageSec:clips') !== '0',
  )
  const toggleSec = (
    key: 'compose' | 'external' | 'clips',
    open: boolean,
    setOpen: (v: boolean) => void,
  ) => {
    const next = !open
    sessionStorage.setItem(`montageSec:${key}`, next ? '1' : '0')
    setOpen(next)
  }
  // External round-trip: copy the prompt, run it outside, paste the reply back.
  const [replyText, setReplyText] = useState('')
  const [composeReport, setComposeReport] = useState<ComposeReport | null>(null)
  const [analyzeBusy, setAnalyzeBusy] = useState(false)
  const [copyingPrompt, setCopyingPrompt] = useState(false)
  const audioRef = useRef<HTMLAudioElement>(null)
  /** Two stacked <video> elements for seamless clip transitions: while one shows
   *  the active clip, the other (hidden) preloads the NEXT clip with its src
   *  loaded and seeked to the entry point, so swapping at a clip boundary never
   *  flashes black (a single <video> goes blank while it loads the new src). */
  const vidARef = useRef<HTMLVideoElement>(null)
  const vidBRef = useRef<HTMLVideoElement>(null)
  /** which video is visible — state for the className, ref for the RAF tick */
  const [activeVidIdx, setActiveVidIdx] = useState(0)
  const activeVidIdxRef = useRef(0)
  /** the clip src each video has loaded (vsrc), or null — cheap "right clip?" check */
  const vidLoadedRef = useRef<[string | null, string | null]>([null, null])
  /** a clip swap waiting for the inactive video to decode its first frame */
  const pendingSwapRef = useRef<{ vsrc: string } | null>(null)
  /** separate clip-audio element (preview.mp3) — the preview video is mute, so
   * the clip's sound is played and gain-controlled through this element */
  const clipAudioRef = useRef<HTMLAudioElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  /** viewport x (px) where the playhead should stay after a zoom change */
  const zoomAnchor = useRef<number | null>(null)
  // ---- playhead decoupled from React state ----
  /** single source of truth for the playhead time, advanced every RAF frame */
  const playheadRef = useRef(0)
  /** mirrors of state read inside the RAF tick, so its closure never goes stale */
  const pxPerSecRef = useRef(pxPerSec)
  const followRef = useRef(followPlayhead)
  /** latest preview-sync fn; the RAF tick calls this every frame imperatively
   *  (no setState) so clip switches + play/pause land within one frame */
  const syncPreviewRef = useRef<(t: number, immediate?: boolean) => void>(() => {})
  /** last size seen by the ResizeObserver, to dedupe no-op resize callbacks */
  const lastSizeRef = useRef<{ w: number; h: number } | null>(previewSize)
  // DOM nodes of the 4 playhead-driven visuals — written directly from the RAF
  // tick instead of via React state, so they update at 60fps with zero commits.
  const tbTimeRef = useRef<HTMLSpanElement>(null)
  const popTimeRef = useRef<HTMLSpanElement>(null)
  const popSliderRef = useRef<HTMLInputElement>(null)
  const playheadLineRef = useRef<HTMLDivElement>(null)
  // Mirror state into refs during render so the RAF tick (a long-lived closure)
  // always reads the latest values without having to be rebuilt every frame.
  pxPerSecRef.current = pxPerSec
  followRef.current = followPlayhead
  activeVidIdxRef.current = activeVidIdx

  // Routes the preview <video> through a Web Audio GainNode so per-clip gains
  // (including boosts above 0 dB) are audible in the montage preview.
  const { bind: bindPreviewGain, setGain: setPreviewGain, resume: resumePreviewGain } = usePreviewGain()

  const zoomAt = useCallback(
    (factor: number) => {
      const nz = Math.min(120, Math.max(4, pxPerSec * factor))
      if (nz === pxPerSec) return
      const el = scrollRef.current
      if (el) {
        const viewX = playheadRef.current * pxPerSec - el.scrollLeft
        // keep the playhead where it is on screen; if it's off-screen, bring it to the centre
        zoomAnchor.current = viewX >= 0 && viewX <= el.clientWidth ? viewX : el.clientWidth / 2
      }
      setPxPerSec(nz)
    },
    [pxPerSec],
  )

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && zoomAnchor.current != null) {
      el.scrollLeft = Math.max(0, playheadRef.current * pxPerSec - zoomAnchor.current)
      zoomAnchor.current = null
    }
  }, [pxPerSec])

  const refreshTimeline = useCallback(() => {
    api
      .timeline(pid)
      .then((t) => {
        setTracks(t.tracks)
        setCanUndo(t.can_undo)
        setCanRedo(t.can_redo)
        setNormalizeAudio(!!t.normalize_audio)
        setNormalizeTargetLufs(t.normalize_target_lufs ?? -16)
      })
      .catch((e) => setToast(e.message))
  }, [pid])

  const doUndo = useCallback(() => {
    setSelectedClip(null) // the selected clip may not exist after the restore
    api.undoTimeline(pid).then(refreshTimeline).catch((e) => setToast(e.message))
  }, [pid, refreshTimeline])

  const doRedo = useCallback(() => {
    setSelectedClip(null)
    api.redoTimeline(pid).then(refreshTimeline).catch((e) => setToast(e.message))
  }, [pid, refreshTimeline])

  const refreshVideos = useCallback(() => {
    api.videos(pid).then(setVideos).catch(() => {})
  }, [pid])

  // Lazily load each used video's audio peaks for the clip-audio lanes; request
  // each id at most once (waveforms don't change once extracted).
  useEffect(() => {
    const ids = new Set<number>()
    for (const t of tracks) for (const c of t.clips) ids.add(c.video_id)
    for (const id of ids) {
      if (peaksRequested.current.has(id)) continue
      peaksRequested.current.add(id)
      api
        .videoPeaks(pid, id)
        .then((p) => setVideoPeaks((m) => new Map(m).set(id, p.peaks)))
        .catch(() => {})
    }
  }, [pid, tracks])

  useEffect(() => {
    peaksRequested.current = new Set()
    setVideoPeaks(new Map())
    refreshVideos()
    api.song(pid).then(setSong).catch(() => {})
    api.songPeaks(pid).then((p) => setPeaks(p.peaks)).catch(() => {})
    api.getProject(pid).then((p) => {
      setComposerProvider(p.composer_provider)
      setComposerAvailable(p.composer_available)
      setCompFps(p.composition_fps || 25)
      setCompW(p.composition_width || 1920)
      setCompH(p.composition_height || 1080)
      // start expanded only when it can actually be used — but once the user has
      // chosen (a session value exists), leave it as they set it
      if (sessionStorage.getItem('montageSec:compose') === null) {
        setComposeOpen(p.composer_available && p.composer_provider !== 'mcp')
      }
    }).catch(() => {})
    refreshTimeline()
    // Recover an in-flight normalize job (e.g. after a page refresh mid-run) so
    // the button stays "busy" and the inspector keeps showing progress.
    api
      .jobs(pid)
      .then((js) => {
        const j = js.find(
          (x) => x.kind === 'normalize' && (x.status === 'running' || x.status === 'queued'),
        )
        if (j) {
          setNormalizing(true)
          setNormJob({ progress: j.progress ?? 0, message: j.message ?? '' })
        }
      })
      .catch(() => {})
  }, [pid, refreshTimeline, refreshVideos])

  useProjectEvents(pid, (e) => {
    if (e.event === 'timeline') refreshTimeline()
    if (e.event === 'videos' || e.event === 'video') refreshVideos()
    if (e.event === 'job') {
      const job = e.data as { kind?: string; status?: string; progress?: number; message?: string }
      if (job.kind === 'normalize') {
        if (job.status === 'running' || job.status === 'queued') {
          setNormalizing(true)
          setNormJob({ progress: job.progress ?? 0, message: job.message ?? '' })
        } else {
          // done | error — the job's final "timeline" event refreshes the gains
          setNormalizing(false)
          setNormJob(null)
        }
      }
    }
    if (e.event === 'compose') {
      setComposing(false)
      const d = e.data as {
        status: string
        applied?: number
        errors?: string[]
        summary?: string
        error?: string
      }
      setComposeResult(
        d.status === 'done'
          ? `✓ ${d.applied} action(s) applied${d.errors?.length ? `, ${d.errors.length} rejected` : ''}${d.summary ? ` — ${d.summary}` : ''}`
          : `✗ ${d.error}`,
      )
    }
  })

  const compose = () => {
    setComposeResult('')
    setComposing(true)
    api.compose(pid, instructions).catch((err) => {
      setComposing(false)
      setToast(err.message)
    })
  }

  // External round-trip (works even with the provider down/unavailable):
  // copy the exact prompt, run it outside, paste the reply, analyze, apply.
  const copyPrompt = () => {
    setCopyingPrompt(true)
    api
      .composePrompt(pid, instructions)
      .then((r) =>
        navigator.clipboard.writeText(r.prompt).then(
          () => setToast('Prompt copied — run it externally, then paste the reply back'),
          () => setToast('Could not write to the clipboard'),
        ),
      )
      .catch((err) => setToast(err.message))
      .finally(() => setCopyingPrompt(false))
  }

  const analyzeReply = () => {
    setComposeReport(null)
    setAnalyzeBusy(true)
    api
      .composeValidate(pid, replyText)
      .then(setComposeReport)
      .catch((err) => setToast(err.message))
      .finally(() => setAnalyzeBusy(false))
  }

  const applyReply = () => {
    setComposeResult('')
    setComposing(true)
    api.composeApply(pid, replyText).catch((err) => {
      setComposing(false)
      setToast(err.message)
    })
  }

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(''), 4000)
    return () => clearTimeout(t)
  }, [toast])

  useEffect(() => {
    localStorage.setItem('montageBinView', binView)
  }, [binView])
  useEffect(() => {
    localStorage.setItem('montageBinGridSize', String(binGridSize))
  }, [binGridSize])
  useEffect(() => {
    localStorage.setItem('montageBinGridCols', String(binGridCols))
  }, [binGridCols])
  useEffect(() => {
    if (binView !== 'grid') setGridSizePopOpen(false)
  }, [binView])
  /** pin the popover to its opening position (viewport-fixed) */
  useLayoutEffect(() => {
    if (!gridSizePopOpen || !gridBtnRef.current) { setSizePopPos(null); return }
    const r = gridBtnRef.current.getBoundingClientRect()
    setSizePopPos({ top: r.bottom + 6, right: window.innerWidth - r.right })
  }, [gridSizePopOpen])
  /** grid view: fit the bin panel to `cols` columns of `size`-wide cards.
      GAP matches .bin-list gap, PAD matches .bin padding (index.css). */
  useEffect(() => {
    if (binView !== 'grid') return
    const GAP = 8, PAD = 10
    setBinWidth(binGridCols * binGridSize + (binGridCols - 1) * GAP + 2 * PAD)
  }, [binView, binGridSize, binGridCols])
  useEffect(() => {
    localStorage.setItem('montageBinWidth', String(binWidth))
  }, [binWidth])
  useEffect(() => {
    localStorage.setItem('montageBinSort', binSort)
  }, [binSort])
  useEffect(() => {
    localStorage.setItem('montageShowAiRanges', showAiRanges ? '1' : '0')
  }, [showAiRanges])
  useEffect(() => {
    localStorage.setItem('montagePreviewLowRes', previewLowRes ? '1' : '0')
  }, [previewLowRes])
  useEffect(() => {
    localStorage.setItem('montageClipAudio', clipAudioOn ? '1' : '0')
  }, [clipAudioOn])
  useEffect(() => {
    localStorage.setItem('montageFollowPlayhead', followPlayhead ? '1' : '0')
  }, [followPlayhead])
  useEffect(() => {
    if (popPos) sessionStorage.setItem('montagePreviewPos', JSON.stringify(popPos))
  }, [popPos])
  useEffect(() => {
    if (previewSize) sessionStorage.setItem('montagePreviewSize', JSON.stringify(previewSize))
  }, [previewSize])

  // The popup uses the browser's native resize:both corner handle, which changes
  // the element but not React state — so a re-render would snap it back. Watch
  // the box and capture size into state (debounced) so it survives remounts.
  // The initial fire and any no-op layout shifts are deduped against lastSizeRef,
  // so playback (which never resizes the popup) can't trigger re-renders from here.
  useEffect(() => {
    if (!previewOpen) return
    const el = popRef.current
    if (!el) return
    lastSizeRef.current = { w: el.offsetWidth, h: el.offsetHeight }
    let t: number | undefined
    const ro = new ResizeObserver((entries) => {
      // offsetWidth/Height are border-box integers — matches the width/height
      // style under box-sizing: border-box, so restore is exact (no border drift).
      const tgt = entries[0].target as HTMLElement
      const next = { w: tgt.offsetWidth, h: tgt.offsetHeight }
      const last = lastSizeRef.current
      if (last && last.w === next.w && last.h === next.h) return // no-op resize
      lastSizeRef.current = next
      setPreviewSize(next)
      window.clearTimeout(t)
      t = window.setTimeout(() => sessionStorage.setItem('montagePreviewSize', JSON.stringify(next)), 200)
    })
    ro.observe(el)
    return () => { ro.disconnect(); window.clearTimeout(t) }
  }, [previewOpen])

  // ---- composition frame size: resolution tier × aspect ratio ----
  const applySeqSize = (tier: number, ratioW: number, ratioH: number) => {
    // the tier is the short edge; the ratio decides which side is long
    let w: number
    let h: number
    if (ratioW >= ratioH) {
      h = tier
      w = Math.round((tier * ratioW) / ratioH / 2) * 2
    } else {
      w = tier
      h = Math.round((tier * ratioH) / ratioW / 2) * 2
    }
    setCompW(w)
    setCompH(h)
    api.updateProject(pid, { composition_width: w, composition_height: h }).catch((e) => setToast(e.message))
  }
  const curTier = Math.min(compW, compH)
  const curRatio = compW / compH
  const nearestRatio = SEQ_RATIOS.reduce((best, r) =>
    Math.abs(r.w / r.h - curRatio) < Math.abs(best.w / best.h - curRatio) ? r : best,
  )

  const startBinResize = (e: React.PointerEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = binWidth
    const move = (ev: PointerEvent) => {
      setBinWidth(Math.max(220, Math.min(720, startW + ev.clientX - startX)))
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const duration = Math.max(
    song?.duration ?? 0,
    ...tracks.flatMap((t) => t.clips.map((c) => c.timeline_start + c.duration)),
    60,
  )
  const width = duration * pxPerSec

  const videoById = useMemo(() => new Map(videos.map((v) => [v.id, v])), [videos])
  // video ids that have at least one clip on the timeline — to mark them as
  // "in use" in the bin so the still-available ones are easy to spot manually.
  const usedVideoIds = useMemo(
    () => new Set(tracks.flatMap((t) => t.clips.map((c) => c.video_id))),
    [tracks],
  )
  const kept = useMemo(() => videos.filter((v) => !v.rejected), [videos])

  // ---- clip-audio lane helpers ----
  const updateSongAudio = (patch: { muted?: boolean; volume?: number }) => {
    setSong((s) => (s ? { ...s, ...patch } : s)) // optimistic
    api.songAudio(pid, patch).catch((e) => setToast(e.message))
  }
  const updateTrackAudio = (tid: number, patch: { muted?: boolean; volume?: number }) => {
    setTracks((ts) =>
      ts.map((t) =>
        t.id === tid
          ? { ...t, audio_muted: patch.muted ?? t.audio_muted, audio_volume: patch.volume ?? t.audio_volume }
          : t,
      ),
    )
    api.trackAudio(pid, tid, patch).catch((e) => setToast(e.message))
  }
  /** Per-clip audio gain (dB) from the clip's right-click menu. A mix parameter,
   * so (like track volume) it updates optimistically and stays out of undo. */
  const setClipGain = (clip: TimelineClip, db: number) => {
    const clamped = Math.max(-24, Math.min(24, isFinite(db) ? db : 0))
    setAudioGainInput(String(clamped))
    setTracks((ts) =>
      ts.map((t) => ({
        ...t,
        clips: t.clips.map((c) => (c.id === clip.id ? { ...c, audio_gain_db: clamped } : c)),
      })),
    )
    api.clipAudio(pid, clip.id, { audio_gain_db: clamped }).catch((e) => {
      setToast(e.message)
      refreshTimeline()
    })
  }
  /** Toggle EBU R128 loudness normalisation across all clips. Enabling runs the
   *  per-clip loudness measurement as a background job (real progress over SSE);
   *  disabling is instant. The flag is persisted immediately server-side, so the
   *  button stays in its committed state throughout — a mid-run timeline refresh
   *  can't flip it back. */
  const toggleNormalize = () => {
    const next = !normalizeAudio
    setNormalizing(next) // busy only when enabling (the measurement job runs then)
    setNormalizeAudio(next) // optimistic — the button stays active while measuring
    if (next) setNormJob({ progress: 0, message: '' })
    api
      .normalizeAudio(pid, { enabled: next, target_lufs: normalizeTargetLufs })
      .then(() => {
        // Enable: the job emits a final "timeline" event that refreshes gains,
        // and the flag is already committed — no immediate refresh (it would be
        // redundant). Disable: refresh so the waveforms drop the norm gain.
        if (!next) refreshTimeline()
      })
      .catch((e) => {
        setToast(e.message)
        refreshTimeline()
      })
      .finally(() => {
        if (!next) setNormalizing(false) // enable clears `normalizing` on the job's terminal event
      })
  }
  /** the slice of a video's waveform peaks covered by one clip's source range */
  const clipPeaks = (clip: { video_id: number; source_in: number; source_out: number }): [number, number][] => {
    const all = videoPeaks.get(clip.video_id)
    const vid = videoById.get(clip.video_id)
    if (!all || all.length === 0 || !vid || !vid.duration) return []
    const a = Math.max(0, Math.floor((clip.source_in / vid.duration) * all.length))
    const b = Math.min(all.length, Math.ceil((clip.source_out / vid.duration) * all.length))
    return b > a ? all.slice(a, b) : []
  }
  const folders = useMemo(() => folderKeyList(kept), [kept])
  const binVideos = useMemo(() => {
    const cmp = (SORT_OPTIONS.find((o) => o.key === binSort) ?? SORT_OPTIONS[0]).cmp
    return kept
      .filter((v) => matchesQuery(v, binQuery))
      .filter((v) => binFolder === '*' || folderKey(v) === binFolder)
      .sort(cmp)
  }, [kept, binQuery, binFolder, binSort])
  // how many of the currently shown bin entries are already on the timeline
  const usedInBin = useMemo(
    () => binVideos.reduce((n, v) => n + (usedVideoIds.has(v.id) ? 1 : 0), 0),
    [binVideos, usedVideoIds],
  )

  /** range-like items shown for a bin entry: the user's saved ranges always,
   *  plus AI highlights when the toggle is on. Each is draggable to the
   *  timeline as a sub-clip (video_id + t_in/t_out). */
  const binRangeItems = (v: Video) => [
    ...v.ranges.map((r) => ({ key: `r${r.id}`, t_in: r.t_in, t_out: r.t_out, label: r.label, ai: false })),
    ...(showAiRanges
      ? v.highlights.map((h, i) => ({ key: `h${i}`, t_in: h.t_in, t_out: h.t_out, label: h.reason, ai: true }))
      : []),
  ]

  const snapPoints = useMemo(() => {
    if (!song) return []
    const pts = [...song.beats]
    for (const s of song.sections) pts.push(s.start, s.end)
    return pts.sort((a, b) => a - b)
  }, [song])

  /** start/end of every placed clip — the magnetic targets that keep clips butted together */
  const clipEdges = useMemo(() => {
    const edges: { t: number; clipId: number }[] = []
    for (const t of tracks)
      for (const c of t.clips) {
        edges.push({ t: c.timeline_start, clipId: c.id })
        edges.push({ t: c.timeline_start + c.duration, clipId: c.id })
      }
    return edges
  }, [tracks])

  // Snaps a start time `t` to the nearest beat/section boundary or clip edge.
  // With `duration` set, the clip's right edge is a candidate too, so a clip can
  // butt-join against the clip in front of it or behind the gap it fills.
  // `excludeClipId` skips a clip's own edges so it doesn't snap to itself.
  const snapTime = useCallback(
    (t: number, opts?: { excludeClipId?: number; duration?: number }) => {
      if (!snap) return Math.max(0, t)
      const threshold = SNAP_PX / pxPerSec
      const dur = opts?.duration ?? 0
      let best = t
      let bestDist = threshold
      const consider = (candidateStart: number, dist: number) => {
        if (dist < bestDist) {
          best = candidateStart
          bestDist = dist
        }
      }
      for (const p of snapPoints) {
        consider(p, Math.abs(p - t))
        if (dur) consider(p - dur, Math.abs(p - (t + dur)))
      }
      for (const e of clipEdges) {
        if (e.clipId === opts?.excludeClipId) continue
        consider(e.t, Math.abs(e.t - t))
        if (dur) consider(e.t - dur, Math.abs(e.t - (t + dur)))
      }
      return Math.max(0, best)
    },
    [snap, snapPoints, clipEdges, pxPerSec],
  )

  // Which clip edge, if any, the given positions (a clip's left/right edges)
  // currently line up with — drives the black snap indicator. Only clip-to-clip
  // butt joins are shown; beats snap silently so the line doesn't flicker.
  const snappedEdge = useCallback(
    (positions: number[], excludeClipId?: number): number | null => {
      if (!snap) return null
      for (const pos of positions)
        for (const e of clipEdges) {
          if (e.clipId === excludeClipId) continue
          if (Math.abs(e.t - pos) < 1e-4) return e.t
        }
      return null
    },
    [snap, clipEdges],
  )

  // ---- audio/video preview ----
  const clipAt = useCallback(
    (t: number): TimelineClip | null => {
      // Topmost track wins where clips overlap across tracks.
      for (const track of tracks) {
        const c = track.clips.find((c) => c.timeline_start <= t && t < c.timeline_start + c.duration)
        if (c) return c
      }
      return null
    },
    [tracks],
  )

  /** Paint the playhead to its 4 DOM consumers directly (no React commit).
   *  Stable — reads only refs — so it never needs to be in a dependency array. */
  const paintPlayhead = useCallback((t: number) => {
    playheadRef.current = t
    if (tbTimeRef.current) tbTimeRef.current.textContent = fmtTime(t)
    if (popTimeRef.current) popTimeRef.current.textContent = `preview · ${fmtTime(t)}`
    // Don't fight the user while they drag the popup slider.
    const sl = popSliderRef.current
    if (sl && document.activeElement !== sl) sl.value = String(t)
    if (playheadLineRef.current)
      playheadLineRef.current.style.left = `${HEADER_W + t * pxPerSecRef.current}px`
  }, [])

  /** Sync the preview <video> + clip <audio> to the clip at time `t`. Called every
   *  RAF frame (imperatively — no setState) so clip switches and play/pause land
   *  within one frame, with no React re-render. Also called from seek() and once
   *  per edit (see the effect below) so paused scrubbing and track edits follow.
   *  Recreated when its inputs change; the RAF tick always calls the latest copy
   *  via syncPreviewRef. */
  const syncPreview = useCallback(
    (t: number, immediate = false) => {
      const master = audioRef.current
      const ca = clipAudioRef.current
      const playing = !!master && !master.paused
      const ai = activeVidIdxRef.current
      const active = ai === 0 ? vidARef.current : vidBRef.current
      const inactive = ai === 0 ? vidBRef.current : vidARef.current
      if (!active) return

      const clip = clipAt(t)
      if (!clip) {
        // No clip under the playhead: stop + clear both videos to black (a paused
        // video keeps showing its last frame unless we tear down its src).
        for (const v of [active, inactive]) {
          if (!v) continue
          if (!v.paused) v.pause()
          if (v.src) {
            v.removeAttribute('src')
            v.load()
          }
        }
        vidLoadedRef.current = [null, null]
        pendingSwapRef.current = null
        if (ca && !ca.paused) ca.pause()
        return
      }

      const vsrc = previewLowRes ? media.preview(pid, clip.video_id) : media.video(pid, clip.video_id)
      const asrc = media.audio(pid, clip.video_id)
      const speed = clip.speed || 1
      const want = clip.source_in + (t - clip.timeline_start) * speed
      // While playing, tolerate small drift; while paused, always seek to the exact frame.
      const seekIfDrift = (el: HTMLMediaElement) => {
        if (!playing || Math.abs(el.currentTime - want) > 0.5 * Math.max(1, speed)) el.currentTime = want
        if (el.playbackRate !== speed) el.playbackRate = speed
      }
      // Make `el` (the new active video, at index `newIdx`) visible and playing,
      // pause the old one, and flip the CSS visibility synchronously via the DOM
      // (waiting for the React commit would show the old clip for one more frame).
      const showIdx = (newIdx: number, el: HTMLVideoElement, src: string) => {
        seekIfDrift(el)
        el.muted = true
        if (playing && el.paused) el.play().catch(() => {})
        if (!playing && !el.paused) el.pause()
        const oldActive = newIdx === 0 ? vidBRef.current : vidARef.current
        if (oldActive && !oldActive.paused) oldActive.pause()
        activeVidIdxRef.current = newIdx
        vidLoadedRef.current[newIdx] = src
        if (vidARef.current) vidARef.current.classList.toggle('on', newIdx === 0)
        if (vidBRef.current) vidBRef.current.classList.toggle('on', newIdx === 1)
        setActiveVidIdx(newIdx) // keep React state in sync (no-op visually)
      }

      // A seek targets a specific frame NOW, so it discards any deferred swap
      // armed earlier (resolving a stale one would show the wrong clip).
      if (immediate) pendingSwapRef.current = null
      // Resolve a pending swap once the idle video has decoded a frame. This is
      // what makes transitions seamless during playback: by the time we cross a
      // boundary the next clip is already loaded in the idle video.
      const ps = pendingSwapRef.current
      if (!immediate && ps && inactive && inactive.readyState >= 2 && inactive.src.endsWith(ps.vsrc)) {
        pendingSwapRef.current = null
        showIdx(1 - ai, inactive, ps.vsrc)
      }

      const ai2 = activeVidIdxRef.current
      const active2 = ai2 === 0 ? vidARef.current : vidBRef.current
      const inactive2 = ai2 === 0 ? vidBRef.current : vidARef.current
      if (!active2) return

      if (vidLoadedRef.current[ai2] === vsrc) {
        // Active already shows the right clip — drift-correct + play/pause.
        seekIfDrift(active2)
        active2.muted = true
        if (playing && active2.paused) active2.play().catch(() => {})
        if (!playing && !active2.paused) active2.pause()
      } else if (inactive2 && vidLoadedRef.current[1 - ai2] === vsrc && inactive2.readyState >= 2) {
        // The idle video already has this clip loaded + decoded — swap now. This
        // is what makes a seek to a preloaded clip instant.
        showIdx(1 - ai2, inactive2, vsrc)
      } else if (inactive2 && !immediate) {
        // Playback, clip not preloaded yet: load into the idle video and arm a
        // pending swap (resolved on a later tick once decoded). Keeps showing the
        // old clip's last frame meanwhile — better than a black flash.
        if (vidLoadedRef.current[1 - ai2] !== vsrc) {
          inactive2.src = vsrc
          vidLoadedRef.current[1 - ai2] = vsrc
        }
        inactive2.currentTime = want
        inactive2.playbackRate = speed
        inactive2.muted = true
        pendingSwapRef.current = { vsrc }
      } else {
        // A seek (immediate) to a clip that isn't preloaded: load it straight into
        // the active video. May flash black while it decodes, but shows the right
        // frame at once — and crucially the RIGHT clip, not a stale one.
        if (vidLoadedRef.current[ai2] !== vsrc) {
          active2.src = vsrc
          vidLoadedRef.current[ai2] = vsrc
        }
        active2.currentTime = want
        active2.playbackRate = speed
        active2.muted = true
        if (playing && active2.paused) active2.play().catch(() => {})
        if (!playing && !active2.paused) active2.pause()
      }

      // Preload the NEXT clip into whichever video is idle, so the next boundary
      // is seamless too — but only when the active is settled and nothing competes.
      const ai3 = activeVidIdxRef.current
      const inactive3 = ai3 === 0 ? vidBRef.current : vidARef.current
      if (!pendingSwapRef.current && inactive3 && vidLoadedRef.current[ai3] === vsrc) {
        let nextStart = Infinity
        for (const track of tracks)
          for (const c of track.clips)
            if (c.timeline_start > t && c.timeline_start < nextStart) nextStart = c.timeline_start
        if (isFinite(nextStart) && nextStart - t <= PRELOAD_LOOKAHEAD) {
          const nextClip = clipAt(nextStart + 0.001)
          if (nextClip) {
            const nsrc = previewLowRes ? media.preview(pid, nextClip.video_id) : media.video(pid, nextClip.video_id)
            if (vidLoadedRef.current[1 - ai3] !== nsrc) {
              inactive3.src = nsrc
              vidLoadedRef.current[1 - ai3] = nsrc
              inactive3.currentTime = nextClip.source_in
              inactive3.playbackRate = nextClip.speed || 1
              inactive3.muted = true
            }
          }
        }
      }

      // Clip audio (single element — its src switch isn't visible, so no buffer).
      if (ca && clipAudioOn) {
        if (!ca.src.endsWith(asrc)) {
          ca.src = asrc
          ca.currentTime = want
        } else if (!playing || Math.abs(ca.currentTime - want) > 0.5 * Math.max(1, speed)) {
          ca.currentTime = want
        }
        if (ca.playbackRate !== speed) ca.playbackRate = speed
        const tr = tracks.find((tr) => tr.clips.some((c) => c.id === clip.id))
        ca.muted = !!tr?.audio_muted
        bindPreviewGain(ca)
        const finalDb = (normalizeAudio ? clip.norm_gain_db || 0 : 0) + (clip.audio_gain_db || 0)
        setPreviewGain((tr?.audio_volume ?? 1) * Math.pow(10, finalDb / 20))
        if (playing && ca.paused) ca.play().catch(() => {})
        if (!playing && !ca.paused) ca.pause()
      } else if (ca) {
        if (!ca.paused) ca.pause()
        if (ca.src) {
          ca.removeAttribute('src')
          ca.load()
        }
      }
    },
    [clipAt, pid, previewLowRes, clipAudioOn, tracks, normalizeAudio, bindPreviewGain, setPreviewGain],
  )
  syncPreviewRef.current = syncPreview

  // The <audio> element only mounts once the song has loaded, so this must
  // re-run on `song` — with [] it would bind before the element exists.
  // The tick advances the playhead at ~60fps but does NOT call setState: it paints
  // the 4 DOM consumers directly and syncs the <video>/<audio> imperatively via
  // syncPreviewRef. Play/pause of those elements is driven by the master audio's
  // own play/pause events below, so stopping the song stops them instantly.
  useEffect(() => {
    const el = audioRef.current
    if (!el) return
    let raf = 0
    const tick = () => {
      const t = el.currentTime
      paintPlayhead(t)
      syncPreviewRef.current(t) // follow the clip at t (src switch, seek, gain, play/pause)

      // Auto-scroll the timeline to keep the playhead in view during playback.
      if (followRef.current) {
        const sc = scrollRef.current
        if (sc) {
          const x = HEADER_W + t * pxPerSecRef.current
          if (x < sc.scrollLeft + 40) sc.scrollLeft = Math.max(0, x - 40)
          else if (x > sc.scrollLeft + sc.clientWidth - 40) sc.scrollLeft = x - sc.clientWidth + 40
        }
      }

      raf = requestAnimationFrame(tick)
    }
    const onPlay = () => {
      setPlaying(true)
      raf = requestAnimationFrame(tick)
    }
    const onPause = () => {
      setPlaying(false)
      cancelAnimationFrame(raf)
      // Stop the preview elements immediately — the tick that used to pause them
      // per-frame no longer runs once the master audio is paused.
      const ca = clipAudioRef.current
      if (vidARef.current && !vidARef.current.paused) vidARef.current.pause()
      if (vidBRef.current && !vidBRef.current.paused) vidBRef.current.pause()
      if (ca && !ca.paused) ca.pause()
    }
    el.addEventListener('play', onPlay)
    el.addEventListener('pause', onPause)
    if (!el.paused) onPlay()
    return () => {
      el.removeEventListener('play', onPlay)
      el.removeEventListener('pause', onPause)
      cancelAnimationFrame(raf)
    }
  }, [song, paintPlayhead])

  // Apply the song's mute/volume to its <audio> element for the preview mix.
  useEffect(() => {
    const el = audioRef.current
    if (!el) return
    el.muted = !!song?.muted
    el.volume = Math.max(0, Math.min(1, song?.volume ?? 1))
  }, [song?.muted, song?.volume])

  // drag the preview popup around by its header
  const startPopDrag = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest('button')) return
    const pop = popRef.current
    const parent = pop?.offsetParent as HTMLElement | null
    if (!pop || !parent) return
    e.preventDefault()
    const rect = pop.getBoundingClientRect()
    const prect = parent.getBoundingClientRect()
    const offX = e.clientX - rect.left
    const offY = e.clientY - rect.top
    const move = (ev: PointerEvent) => {
      const x = Math.max(0, Math.min(ev.clientX - prect.left - offX, prect.width - rect.width))
      const y = Math.max(0, Math.min(ev.clientY - prect.top - offY, prect.height - rect.height))
      setPopPos({ x, y })
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  // grow/shrink the preview window in steps while keeping the video aspect ratio
  const zoomPreview = (dir: 1 | -1) => {
    const el = popRef.current
    if (!el) return
    const parent = el.offsetParent as HTMLElement | null
    const ratio = compW / compH
    const stage = el.querySelector('.preview-pop-stage') as HTMLElement | null
    // fixed chrome = header + controls + borders (everything that isn't the stage)
    const chrome = stage ? el.offsetHeight - stage.offsetHeight : 0
    const step = 48
    const minW = 180
    const maxW = parent ? Math.floor(parent.clientWidth * 0.92) : Math.floor(window.innerWidth * 0.92)
    const maxH = parent ? Math.floor(parent.clientHeight * 0.88) : Math.floor(window.innerHeight * 0.88)
    const curW = el.offsetWidth
    const curH = el.offsetHeight
    const nextW = Math.max(minW, Math.min(curW + dir * step, maxW))
    const stageH = Math.round((nextW - 2) / ratio)
    const nextH = Math.max(150, Math.min(stageH + chrome, maxH))
    setPreviewSize({ w: nextW, h: nextH })
    // anchor the resize at the bottom-right corner: shift the top-left position
    // by the size delta so the bottom-right edge stays put (only once dragged)
    if (popPos) {
      setPopPos({
        x: Math.max(0, popPos.x - (nextW - curW)),
        y: Math.max(0, popPos.y - (nextH - curH)),
      })
    }
  }

  const togglePlay = () => {
    const a = audioRef.current
    if (!a) return
    if (a.paused) {
      void a.play()
      // Start playback of the preview video AND the separate clip-audio element
      // within this user gesture so the browser allows audio — calling play()
      // later from the sync effect is outside the gesture and gets silently
      // blocked by autoplay policy. Once started here both elements are unlocked
      // and the effect can drive clip switches.
      resumePreviewGain() // unlock the Web Audio context in this gesture
      // Play the clip directly on the active video within the user gesture
      // (autoplay unlock). syncPreview takes over from the next RAF tick.
      const ai = activeVidIdxRef.current
      const pv = ai === 0 ? vidARef.current : vidBRef.current
      const ca = clipAudioRef.current
      const clip = clipAt(playheadRef.current)
      if (pv && clip) {
        const vsrc = previewLowRes ? media.preview(pid, clip.video_id) : media.video(pid, clip.video_id)
        const asrc = media.audio(pid, clip.video_id)
        const speed = clip.speed || 1
        const want = clip.source_in + (playheadRef.current - clip.timeline_start) * speed
        if (vidLoadedRef.current[ai] !== vsrc || !pv.src.endsWith(vsrc)) {
          pv.src = vsrc
          vidLoadedRef.current[ai] = vsrc
        }
        pv.currentTime = want
        pv.playbackRate = speed
        pv.muted = true // the video is mute; the clip's sound comes from `ca`
        if (ca && clipAudioOn) {
          if (!ca.src.endsWith(asrc)) ca.src = asrc
          ca.currentTime = want
          ca.playbackRate = speed
          const tr = tracks.find((t) => t.clips.some((c) => c.id === clip.id))
          ca.muted = !!(tr?.audio_muted)
          bindPreviewGain(ca) // route the clip audio through the gain node
          const finalDb = (normalizeAudio ? clip.norm_gain_db || 0 : 0) + (clip.audio_gain_db || 0)
          setPreviewGain((tr?.audio_volume ?? 1) * Math.pow(10, finalDb / 20))
          ca.play().catch(() => {})
        }
        pv.play().catch(() => {})
      }
    } else {
      a.pause()
    }
  }

  // Re-sync the preview when something OTHER than the playhead it depends on
  // changes (a track edit, undo/redo, a quality toggle, the popup re-opening) —
  // this covers the paused case, where the RAF tick isn't running. While playing,
  // the tick re-syncs every frame anyway, so this just fires once per edit.
  useEffect(() => {
    // When the popup (re)opens the <video>s are fresh elements — forget which
    // clip each had loaded so syncPreview reloads instead of trusting stale srcs.
    if (previewOpen) {
      vidLoadedRef.current = [null, null]
      pendingSwapRef.current = null
    }
    syncPreviewRef.current(playheadRef.current, true)
  }, [syncPreview, previewOpen])

  const seek = (t: number) => {
    const clamped = Math.max(0, t)
    if (audioRef.current) audioRef.current.currentTime = clamped
    playheadRef.current = clamped
    paintPlayhead(clamped)
    // immediate=true: load the right clip seeked to the exact frame NOW (no
    // deferred swap), so a click on the timeline lands at once on the right frame.
    syncPreview(clamped, true)
  }

  // Jump the playhead to the first placed clip of `videoId` (earliest
  // timeline_start across all tracks), select it so it's highlighted, and
  // scroll the timeline so it's centred. Called by the bin's "on timeline"
  // badge to navigate to a clip already on the timeline.
  const goToFirstClip = (videoId: number) => {
    const clips = tracks.flatMap((t) => t.clips).filter((c) => c.video_id === videoId)
    if (clips.length === 0) return
    const first = clips.reduce((a, b) => (b.timeline_start < a.timeline_start ? b : a))
    seek(first.timeline_start)
    setSelectedClip(first.id)
    const el = scrollRef.current
    if (el) {
      const mid = first.timeline_start + first.duration / 2
      el.scrollLeft = Math.max(0, HEADER_W + mid * pxPerSec - el.clientWidth / 2)
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (ctx || clipCtx || gapCtx || audioClipCtx) {
        if (e.key === 'Escape') {
          setCtx(null)
          setClipCtx(null)
          setGapCtx(null)
          setAudioClipCtx(null)
        }
        return
      }
      if (detailId != null) return // the detail drawer has its own shortcuts
      const tag = (e.target as HTMLElement).tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault()
        if (e.shiftKey) {
          if (canRedo) doRedo()
        } else if (canUndo) doUndo()
        return
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault()
        if (canRedo) doRedo()
        return
      }
      if (e.key === ' ') {
        e.preventDefault()
        togglePlay()
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedClip != null) {
        const track = trackOf(selectedClip)
        const clip = track?.clips.find((c) => c.id === selectedClip)
        if (e.shiftKey && track && clip) {
          rippleDelete(clip, track) // close the gap left behind
        } else {
          api.deleteClip(pid, selectedClip).then(refreshTimeline).catch((err) => setToast(err.message))
          setSelectedClip(null)
        }
      } else if (e.key === 's' || e.key === 'S') setSnap((v) => !v)
      else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault()
        const dir = e.key === 'ArrowRight' ? 1 : -1
        if (e.shiftKey) {
          scrollRef.current?.scrollBy({ left: dir * 120 })
        } else {
          const frame = 1 / Math.max(1, compFps)
          seek(playheadRef.current + dir * frame)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectedClip, pid, refreshTimeline, ctx, clipCtx, gapCtx, detailId, compFps, tracks, canUndo, canRedo, doUndo, doRedo])

  // ---- bin context menu ----
  const openCtxMenu = (videoId: number) => (e: React.MouseEvent) => {
    e.preventDefault()
    const v = videoById.get(videoId)
    const estH = 250 + (v?.ranges.length ?? 0) * 30
    setCtx({
      x: Math.min(e.clientX, window.innerWidth - 300),
      y: Math.min(e.clientY, window.innerHeight - estH),
      videoId,
    })
  }

  const rateVideo = (id: number, patch: { stars?: number; rejected?: boolean }) => {
    setVideos((prev) => prev.map((v) => (v.id === id ? { ...v, ...patch } : v)))
    api.rate(pid, [id], patch).catch((e) => {
      setToast(e.message)
      refreshVideos()
    })
  }

  const setClipSpeed = (clip: TimelineClip, speed: number) => {
    if (!isFinite(speed) || speed < 0.05 || speed > 20) {
      setToast('speed must be between 0.05 and 20')
      return
    }
    setSpeedInput(String(speed))
    api.updateClip(pid, clip.id, { speed }).then(refreshTimeline).catch((e) => {
      setToast(e.message)
      refreshTimeline()
    })
  }

  const placeAtPlayhead = (v: Video, tIn: number, tOut: number) => {
    setCtx(null)
    const track = tracks[0]
    if (!track) {
      setToast('no track to place on — add one first')
      return
    }
    api
      .addClip(pid, {
        track_id: track.id,
        video_id: v.id,
        timeline_start: snapTime(playheadRef.current, { duration: tOut - tIn }),
        source_in: tIn,
        source_out: tOut,
      })
      .then(refreshTimeline)
      .catch((e) => setToast(e.message))
  }

  const trackOf = (clipId: number) => tracks.find((t) => t.clips.some((c) => c.id === clipId))

  // Delete a clip and pull every later clip on its track left by the clip's
  // duration, so no black gap is left behind (Premiere's Shift+Delete).
  const rippleDelete = (clip: TimelineClip, track: Track) => {
    setClipCtx(null)
    setSelectedClip(null)
    const later = track.clips.filter((c) => c.id !== clip.id && c.timeline_start >= clip.timeline_start)
    ;(async () => {
      try {
        await api.deleteClip(pid, clip.id)
        for (const c of later) {
          await api.updateClip(pid, c.id, { timeline_start: Math.max(0, c.timeline_start - clip.duration) })
        }
      } catch (e) {
        setToast((e as Error).message)
      } finally {
        refreshTimeline()
      }
    })()
  }

  // Close the empty gap under `t`: pull the next clip (and everything after it)
  // left until it butts against the clip in front (or the start of the timeline).
  const closeGapAt = (track: Track, t: number) => {
    setGapCtx(null)
    const clips = [...track.clips].sort((a, b) => a.timeline_start - b.timeline_start)
    const next = clips.find((c) => c.timeline_start > t)
    if (!next) {
      setToast('no clip after this point to pull back')
      return
    }
    const prevEnd = clips
      .filter((c) => c.id !== next.id && c.timeline_start < next.timeline_start)
      .reduce((m, c) => Math.max(m, c.timeline_start + c.duration), 0)
    const delta = next.timeline_start - prevEnd
    if (delta <= 0.0001) {
      setToast('no gap here')
      return
    }
    const toMove = clips.filter((c) => c.timeline_start >= next.timeline_start)
    ;(async () => {
      try {
        for (const c of toMove) {
          await api.updateClip(pid, c.id, { timeline_start: c.timeline_start - delta })
        }
      } catch (e) {
        setToast((e as Error).message)
      } finally {
        refreshTimeline()
      }
    })()
  }

  // ---- drag from bin ----
  const startBinDrag = (payload: { video_id: number; t_in: number; t_out: number }) => (e: React.DragEvent) => {
    // Range rows/segments can live inside the draggable .bin-item (grid view).
    // dragstart bubbles, so without this the parent's handler would run too and
    // overwrite the payload with the whole clip (t_in 0 → t_out duration).
    e.stopPropagation()
    e.dataTransfer.setData('application/x-montage', JSON.stringify(payload))
    e.dataTransfer.effectAllowed = 'copy'
    setBinDrag(payload)
  }

  const endBinDrag = () => {
    setBinDrag(null)
    setDropTrack(null)
    setDropPos(null)
    setSnapEdge(null)
  }

  // where a bin item would land on `track` given the pointer position
  const dropTimeAt = (track: HTMLElement, clientX: number) => {
    const rect = track.getBoundingClientRect()
    const duration = binDrag ? binDrag.t_out - binDrag.t_in : 0
    return snapTime((clientX - rect.left) / pxPerSec, { duration })
  }

  // ---- drop from bin ----
  const onDrop = (track: Track) => (e: React.DragEvent) => {
    e.preventDefault()
    endBinDrag()
    const raw = e.dataTransfer.getData('application/x-montage')
    if (!raw) return
    const data = JSON.parse(raw) as { video_id: number; t_in: number; t_out: number }
    const t = dropTimeAt(e.currentTarget as HTMLElement, e.clientX)
    api
      .addClip(pid, {
        track_id: track.id,
        video_id: data.video_id,
        timeline_start: t,
        source_in: data.t_in,
        source_out: data.t_out,
      })
      .then(refreshTimeline)
      .catch((err) => setToast(err.message))
  }

  // ---- clip drag / trim ----
  const startDrag = (clip: TimelineClip, trackId: number, mode: DragState['mode']) => (e: React.PointerEvent) => {
    e.stopPropagation()
    if (e.button !== 0) return // right-click opens the context menu, not a drag
    e.preventDefault()
    setSelectedClip(clip.id)
    const video = videoById.get(clip.video_id)
    const speed = clip.speed || 1
    const startX = e.clientX
    const state: DragState = {
      clipId: clip.id,
      mode,
      startX,
      orig: clip,
      trackId,
      preview: clip,
      previewTrackId: trackId,
    }
    setDrag(state)

    const move = (ev: PointerEvent) => {
      const dt = (ev.clientX - startX) / pxPerSec
      const p = { ...state.orig }
      let previewTrackId = state.trackId
      if (mode === 'move') {
        p.timeline_start = snapTime(state.orig.timeline_start + dt, {
          excludeClipId: state.orig.id,
          duration: state.orig.duration,
        })
        // vertical track change: hit-test the real track rows by pointer Y so
        // collapsed / variable-height tracks still map correctly.
        const rows = Array.from(
          scrollRef.current?.querySelectorAll<HTMLElement>('.tl-track[data-track-id]') ?? [],
        )
        if (rows.length) {
          const first = rows[0].getBoundingClientRect()
          const last = rows[rows.length - 1].getBoundingClientRect()
          if (ev.clientY <= first.top) previewTrackId = Number(rows[0].dataset.trackId)
          else if (ev.clientY >= last.bottom) previewTrackId = Number(rows[rows.length - 1].dataset.trackId)
          else
            for (const el of rows) {
              const r = el.getBoundingClientRect()
              if (ev.clientY >= r.top && ev.clientY < r.bottom) {
                previewTrackId = Number(el.dataset.trackId)
                break
              }
            }
        }
      } else if (mode === 'trim-l') {
        // timeline deltas convert to source seconds at the clip's speed
        const maxIn = state.orig.source_out - 0.2 * speed
        let newStart = snapTime(state.orig.timeline_start + dt, { excludeClipId: state.orig.id })
        const delta = newStart - state.orig.timeline_start
        let newIn = state.orig.source_in + delta * speed
        if (newIn < 0) {
          newStart -= newIn / speed
          newIn = 0
        }
        if (newIn > maxIn) {
          newStart -= (newIn - maxIn) / speed
          newIn = maxIn
        }
        p.timeline_start = newStart
        p.source_in = newIn
      } else {
        const end = snapTime(state.orig.timeline_start + state.orig.duration + dt, {
          excludeClipId: state.orig.id,
        })
        let newOut = state.orig.source_in + Math.max(0.2, end - state.orig.timeline_start) * speed
        if (video?.duration) newOut = Math.min(newOut, video.duration)
        p.source_out = newOut
      }
      p.duration = (p.source_out - p.source_in) / speed
      state.preview = p
      state.previewTrackId = previewTrackId
      // black snap line: which edge of the dragged clip is currently butting a neighbour
      const positions =
        mode === 'move'
          ? [p.timeline_start, p.timeline_start + p.duration]
          : mode === 'trim-l'
            ? [p.timeline_start]
            : [p.timeline_start + p.duration]
      setSnapEdge(snappedEdge(positions, state.orig.id))
      setDrag({ ...state })
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setDrag(null)
      setSnapEdge(null)
      const p = state.preview
      const changed =
        p.timeline_start !== state.orig.timeline_start ||
        p.source_in !== state.orig.source_in ||
        p.source_out !== state.orig.source_out ||
        state.previewTrackId !== state.trackId
      if (!changed) return
      api
        .updateClip(pid, clip.id, {
          timeline_start: p.timeline_start,
          source_in: p.source_in,
          source_out: p.source_out,
          track_id: state.previewTrackId,
        })
        .then(refreshTimeline)
        .catch((err) => {
          setToast(err.message)
          refreshTimeline()
        })
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  // ---- ruler ticks ----
  const tickStep = pxPerSec >= 60 ? 1 : pxPerSec >= 25 ? 2 : pxPerSec >= 10 ? 5 : 15
  const ticks: number[] = []
  for (let t = 0; t <= duration; t += tickStep) ticks.push(t)

  const selected = selectedClip != null
    ? tracks.flatMap((t) => t.clips).find((c) => c.id === selectedClip)
    : undefined

  return (
    <div className="montage-layout">
      <div
        className={`bin bin-view-${binView}${clipsOpen ? '' : ' clips-collapsed'}`}
        style={{ width: binWidth }}
      >
        <div className="compose-panel">
          <div
            className="compose-head"
            onClick={() => toggleSec('compose', composeOpen, setComposeOpen)}
            title={composeOpen ? 'Collapse' : 'Expand'}
          >
            <span className="hint">{composeOpen ? '▾' : '▸'}</span>
            <span className="compose-title">
              ✨ Auto-compose
              <span className={`chip ${composerAvailable && composerProvider !== 'mcp' ? 'ok' : ''}`}>
                {composerProvider}
              </span>
            </span>
            <InfoTip>
              <b>AI auto-compose</b>
              <p>
                Writes your instructions once and the whole project (clips, song sections, beats,
                current timeline) is sent to the composer provider, which places clips on the
                timeline — they appear purple, live.
              </p>
              <p>
                With <b>Claude via MCP</b> (the default) this button stays disabled: compose by
                talking to Claude with the MCP server registered (see the Guide). Pick agy or an
                OpenAI endpoint in <b>Settings → Composer provider</b> to compose from here.
              </p>
            </InfoTip>
          </div>
          {composeOpen && (
            <>
              <textarea
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder="e.g. “best clips on the choruses, calm shots on the verses”"
                rows={2}
              />
              <button
                className="primary"
                onClick={compose}
                disabled={composing || !composerAvailable || composerProvider === 'mcp'}
                title={
                  composerProvider === 'mcp'
                    ? 'Composer provider is Claude via MCP — see the ? help'
                    : !composerAvailable
                      ? `provider “${composerProvider}” unavailable — check Settings`
                      : ''
                }
              >
                {composing ? 'Composing…' : 'Compose'}
              </button>
              {/* External response is nested under Auto-compose so a single
                collapse folds both away. It keeps its own toggle so you can
                still hide just this part when the panel is open. */}
              <div className="compose-external">
                <div className="compose-external-head">
                  <button
                    type="button"
                    className="section-collapse-toggle"
                    onClick={() => toggleSec('external', externalOpen, setExternalOpen)}
                    title={externalOpen ? 'Collapse' : 'Expand'}
                  >
                    <span className="hint">{externalOpen ? '▾' : '▸'}</span>
                    <span className="compose-external-title">External response</span>
                  </button>
                  <button
                    className="tb-btn"
                    onClick={copyPrompt}
                    disabled={copyingPrompt}
                    title="Copy the exact prompt (with the full project context) to run outside the app, then paste the reply below"
                  >
                    {copyingPrompt ? 'Copying…' : 'Copy prompt'}
                  </button>
                </div>
                {externalOpen && (
                  <>
                    <textarea
                      value={replyText}
                      onChange={(e) => setReplyText(e.target.value)}
                      placeholder={'Paste the model\'s JSON reply — {"summary":…, "actions":[…]} — or just the actions array'}
                      rows={3}
                    />
                    <div className="compose-external-actions">
                      <button
                        className="tb-btn"
                        onClick={analyzeReply}
                        disabled={analyzeBusy || !replyText.trim()}
                        title="Validate the pasted reply without changing the timeline"
                      >
                        {analyzeBusy ? 'Analyzing…' : 'Analyze'}
                      </button>
                      <button
                        className="primary"
                        onClick={applyReply}
                        disabled={composing || !replyText.trim()}
                      >
                        {composing ? 'Applying…' : 'Apply'}
                      </button>
                    </div>
                    {composeReport && (
                      <div
                        className={`compose-report ${
                          composeReport.rejected.length || composeReport.warnings.length ? 'warn' : 'ok'
                        }`}
                      >
                        <div className="compose-report-summary">
                          {composeReport.rejected.length || composeReport.warnings.length
                            ? `⚠ ${composeReport.would_apply}/${composeReport.action_count} would apply · ${composeReport.rejected.length} rejected · ${composeReport.warnings.length} warning(s)`
                            : `✓ clean — ${composeReport.would_apply} action(s) would apply · ${composeReport.result.clips} clip(s) on ${composeReport.result.tracks} track(s), ends at ${fmtTime(composeReport.result.ends_at)}`}
                        </div>
                        {composeReport.rejected.length > 0 && (
                          <ul className="compose-report-list">
                            {composeReport.rejected.map((r, i) => (
                              <li key={i}>
                                <b>#{r.index}</b> {r.action}: {r.reason}
                              </li>
                            ))}
                          </ul>
                        )}
                        {composeReport.warnings.length > 0 && (
                          <ul className="compose-report-list">
                            {composeReport.warnings.map((w, i) => (
                              <li key={i}>{w}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            </>
          )}
          {composeResult && <div className="hint">{composeResult}</div>}
        </div>
        <div className="bin-head">
          <button
            type="button"
            className="section-collapse-toggle bin-title-toggle"
            onClick={() => toggleSec('clips', clipsOpen, setClipsOpen)}
            title={clipsOpen ? 'Collapse' : 'Expand'}
          >
            <span className="hint">{clipsOpen ? '▾' : '▸'}</span>
            <span className="bin-title">
              Clips <span className="hint">{binVideos.length}</span>
              {usedInBin > 0 && (
                <span className="hint bin-used-count" title="clips already placed on the timeline">
                  · {usedInBin} on timeline
                </span>
              )}
            </span>
          </button>
          <select
            className="bin-sort"
            value={binSort}
            onChange={(e) => setBinSort(e.target.value as SortKey)}
            title="sort order"
          >
            {SORT_OPTIONS.map((o) => (
              <option key={o.key} value={o.key}>↕ {o.label}</option>
            ))}
          </select>
          <div className="bin-view-toggle">
            <button className={binView === 'list' ? 'active' : ''} title="compact list" onClick={() => setBinView('list')}>☰</button>
            <button className={binView === 'details' ? 'active' : ''} title="list with details" onClick={() => setBinView('details')}>≣</button>
            <div className="bin-grid-btn-wrap">
              <button
                ref={gridBtnRef}
                className={binView === 'grid' ? 'active' : ''}
                title="large thumbnails — click again to resize"
                onClick={() => { setBinView('grid'); setGridSizePopOpen((v) => !v) }}
              >▦</button>
              {binView === 'grid' && gridSizePopOpen && (
                <>
                  <div className="pop-backdrop" onClick={() => setGridSizePopOpen(false)} />
                  <div
                    className="bin-size-pop"
                    style={sizePopPos ? { position: 'fixed', top: sizePopPos.top, right: sizePopPos.right } : undefined}
                  >
                    <div className="bin-size-row">
                      <input
                        type="range"
                        min={80}
                        max={280}
                        step={2}
                        value={binGridSize}
                        onChange={(e) => setBinGridSize(Number(e.target.value))}
                      />
                      <span className="bin-size-val">{binGridSize}px</span>
                    </div>
                    <div className="bin-size-row bin-cols-row">
                      <span className="bin-cols-label">columns</span>
                      <div className="bin-cols-stepper">
                        <button className="bin-cols-btn" title="fewer columns" onClick={() => setBinGridCols((c) => Math.max(1, c - 1))}>−</button>
                        <span className="bin-cols-num">{binGridCols}</span>
                        <button className="bin-cols-btn" title="more columns" onClick={() => setBinGridCols((c) => Math.min(6, c + 1))}>+</button>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
          <button
            className={`bin-ai-toggle${showAiRanges ? ' active' : ''}`}
            aria-pressed={showAiRanges}
            onClick={() => setShowAiRanges((v) => !v)}
            title="show/hide AI-suggested ranges (highlights) — drag them to the timeline like any range"
          >
            <IcSparkles /> AI
          </button>
          <InfoTip>
            <b>Bin tips</b>
            <ul>
              <li><b>Drag</b> a clip — or one of its ranges — onto a track.</li>
              <li><b>Right-click</b> for actions: place at playhead, details, Review, rate, reject.</li>
              <li><b>Double-click</b> opens the detail (player, ranges, tags).</li>
              <li>Hover a thumbnail to <b>scrub</b> through the clip.</li>
              <li>Filter with free text, <code>#hashtag</code> or a subfolder.</li>
              <li>Purple clips on the timeline were placed by AI.</li>
            </ul>
          </InfoTip>
        </div>
        <div className="bin-filter">
          <input
            placeholder="filter — text or #tag"
            value={binQuery}
            onChange={(e) => setBinQuery(e.target.value)}
          />
          {folders.length > 1 && (
            <select value={binFolder} onChange={(e) => setBinFolder(e.target.value)} title="subfolder">
              <option value="*">all folders</option>
              {folders.map((f) => (
                <option key={f} value={f}>{f === '' ? '(root)' : f}</option>
              ))}
            </select>
          )}
          {(binQuery || binFolder !== '*') && (
            <span className="hint">
              {binVideos.length}/{kept.length}
              <button
                className="small"
                style={{ marginLeft: 6 }}
                onClick={() => {
                  setBinQuery('')
                  setBinFolder('*')
                }}
              >
                ✕
              </button>
            </span>
          )}
        </div>
        <div
          className={`bin-list bin-view-${binView}`}
          style={binView === 'grid' ? { gridTemplateColumns: `repeat(${binGridCols}, minmax(0, 1fr))` } : undefined}
        >
          {binVideos.map((v) => {
            const rangeItems = binRangeItems(v)
            return (
            <div key={v.id} className="bin-entry" onContextMenu={openCtxMenu(v.id)}>
              <div
                className={`bin-item${usedVideoIds.has(v.id) ? ' used' : ''}`}
                draggable
                onDoubleClick={() => setDetailId(v.id)}
                onDragStart={startBinDrag({ video_id: v.id, t_in: 0, t_out: v.duration })}
                onDragEnd={endBinDrag}
              >
                <ScrubThumb pid={pid} videoId={v.id} duration={v.duration}>
                  {usedVideoIds.has(v.id) && (
                    <span
                      className="bin-used"
                      title="click to jump to this clip on the timeline"
                      onClick={(e) => {
                        e.stopPropagation()
                        goToFirstClip(v.id)
                      }}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      ● on timeline
                    </span>
                  )}
                  {binView === 'grid' && <span className="bin-grid-dur">{fmtTime(v.duration)}</span>}
                </ScrubThumb>
                {binView === 'grid' && rangeItems.length > 0 && (
                  <div className="bin-grid-ranges" title="drag a segment to the timeline">
                    {rangeItems.map((it) => (
                      <div
                        key={it.key}
                        className={`bin-grid-seg${it.ai ? ' ai' : ''}`}
                        style={{
                          left: `${(it.t_in / v.duration) * 100}%`,
                          width: `${((it.t_out - it.t_in) / v.duration) * 100}%`,
                        }}
                        draggable
                        onDragStart={startBinDrag({ video_id: v.id, t_in: it.t_in, t_out: it.t_out })}
                        onDragEnd={endBinDrag}
                        title={`${it.ai ? 'AI · ' : ''}${it.label || (it.ai ? 'suggestion' : 'range')} · ${fmtTime(it.t_in)}–${fmtTime(it.t_out)}`}
                      />
                    ))}
                  </div>
                )}
                <div className="meta">
                  <div className="name" title={v.rel_path}>{v.filename}</div>
                  <div className="sub">
                    {'★'.repeat(v.stars)}{v.ai_score != null ? ` · AI ${v.ai_score}` : ''} · {fmtTime(v.duration)}
                  </div>
                  {binView === 'details' && (
                    <div className="sub">
                      {v.width > 0 ? `${v.width}×${v.height}` : '—'}
                      {v.fps > 0 ? ` · ${Math.round(v.fps)} fps` : ''}
                      {v.codec ? ` · ${v.codec}` : ''}
                      {v.size > 0 ? ` · ${fmtBytes(v.size)}` : ''}
                    </div>
                  )}
                  <div className="sub">
                    {v.hashtags.slice(0, 3).map((t) => (
                      <span key={t} className="bin-tag" onClick={() => setBinQuery(`#${t}`)}>
                        #{t}{' '}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
              {binView !== 'grid' &&
                rangeItems.map((it) => (
                  <div
                    key={it.key}
                    className={`bin-range${it.ai ? ' ai' : ''}`}
                    draggable
                    onDragStart={startBinDrag({ video_id: v.id, t_in: it.t_in, t_out: it.t_out })}
                    onDragEnd={endBinDrag}
                    title={`${it.ai ? 'AI suggestion · ' : ''}${fmtTime(it.t_in)}–${fmtTime(it.t_out)}`}
                  >
                    {it.ai ? '✦' : '◳'} {it.label || (it.ai ? 'AI suggestion' : 'range')} {fmtTime(it.t_in)}–{fmtTime(it.t_out)}
                  </div>
                ))}
            </div>
            )
          })}
        </div>
        {binVideos.length === 0 && kept.length > 0 && (
          <div className="hint bin-empty" style={{ textAlign: 'center', padding: 12 }}>
            no clips match the filter
          </div>
        )}
      </div>

      <div className="bin-resizer" onPointerDown={startBinResize} title="drag to resize the clip list" />

      <div className="montage-main">
        <div className="montage-toolbar">
          <div className="tb-group">
            <button className="tb-btn" onClick={doUndo} disabled={!canUndo} title="Undo (Ctrl+Z)"><IcUndo /></button>
            <button className="tb-btn" onClick={doRedo} disabled={!canRedo} title="Redo (Ctrl+Shift+Z / Ctrl+Y)"><IcRedo /></button>
          </div>
          <span className="tb-sep" />
          <div className="tb-group">
            <button className="tb-btn" onClick={() => zoomAt(1 / 1.4)} title="zoom out"><IcZoomOut /></button>
            <button className="tb-btn" onClick={() => zoomAt(1.4)} title="zoom in"><IcZoomIn /></button>
          </div>
          <button
            className={`tb-btn tb-toggle${snap ? ' active' : ''}`}
            aria-pressed={snap}
            onClick={() => setSnap((v) => !v)}
            title="snap clips to beats and to the edges of neighbouring clips, so they butt together with no black gaps (S)"
          >
            <IcMagnet /> Snap
          </button>
          <button
            className={`tb-btn tb-toggle${normalizeAudio ? ' active' : ''}`}
            aria-pressed={normalizeAudio}
            disabled={normalizing}
            onClick={toggleNormalize}
            title="normalise every clip's audio to a common loudness (EBU R128, -16 LUFS) so no clip is much louder or quieter than the others — only the clips, not the music track"
          >
            <IcNormalize /> {normalizing ? 'Normalizing…' : 'Normalize'}
          </button>
          <span className="tb-sep" />
          <div className="tb-group">
            <button className="tb-btn" onClick={() => api.addTrack(pid).then(refreshTimeline)} title="add a video track">
              <IcTrackPlus />
            </button>
            {tracks.length > 1 && (
              <button
                className="tb-btn"
                onClick={() => api.removeTrack(pid, tracks[tracks.length - 1].id).then(refreshTimeline).catch((e) => setToast(e.message))}
                title="remove the top video track"
              >
                <IcTrackMinus />
              </button>
            )}
          </div>
          <span className="tb-sep" />
          <div className="seq-menu">
            <button className="tb-btn" onClick={() => setSeqOpen((v) => !v)} title="composition settings — written to the exported sequence">
              <IcGear /> {compW}×{compH} · {compFps} fps <IcChevronDown />
            </button>
            {seqOpen && (
              <>
                <div className="seq-overlay" onMouseDown={() => setSeqOpen(false)} />
                <div className="seq-dropdown">
                  <div className="seq-title">Sequence</div>
                  <label className="seq-row">
                    <span>Frame rate</span>
                    <select
                      value={compFps}
                      onChange={(e) => {
                        const fps = Number(e.target.value)
                        setCompFps(fps)
                        api.updateProject(pid, { composition_fps: fps }).catch((err) => setToast(err.message))
                      }}
                    >
                      {[23.976, 24, 25, 29.97, 30, 50, 59.94, 60].map((f) => (
                        <option key={f} value={f}>{f} fps</option>
                      ))}
                    </select>
                  </label>
                  <label className="seq-row">
                    <span>Resolution</span>
                    <select
                      value={curTier}
                      onChange={(e) => applySeqSize(Number(e.target.value), nearestRatio.w, nearestRatio.h)}
                    >
                      {SEQ_TIERS.map((t) => (
                        <option key={t.v} value={t.v}>{t.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="seq-row">
                    <span>Aspect ratio</span>
                    <select
                      value={nearestRatio.label}
                      onChange={(e) => {
                        const r = SEQ_RATIOS.find((x) => x.label === e.target.value)!
                        applySeqSize(curTier, r.w, r.h)
                      }}
                    >
                      {SEQ_RATIOS.map((r) => (
                        <option key={r.label} value={r.label}>{r.label}</option>
                      ))}
                    </select>
                  </label>
                  <div className="seq-row hint"><span>Output size</span><span>{compW} × {compH}</span></div>
                </div>
              </>
            )}
          </div>
          <span className="spacer" style={{ flex: 1 }} />
          <div className="tb-group">
            <button className="tb-btn" onClick={() => seek(0)} title="go to start"><IcSkipBack /></button>
            <button className="tb-btn" onClick={togglePlay} title="play/pause (Space)" disabled={!song}>
              {playing ? <IcPause /> : <IcPlay />}
            </button>
          </div>
          <span className="tb-time" ref={tbTimeRef}>{fmtTime(0)}</span>
          <span className="tb-sep" />
          <button
            className={`tb-btn tb-toggle${previewOpen ? ' active' : ''}`}
            aria-pressed={previewOpen}
            onClick={() => setPreviewOpen((v) => !v)}
            title={previewOpen ? 'close the preview window' : 'open a floating video preview'}
          >
            <IcMonitor /> Preview
          </button>
          <div className="export-menu">
            <button className="primary tb-export" onClick={() => setExportOpen((v) => !v)}>
              <IcDownload /> Export <IcChevronDown />
            </button>
            {exportOpen && (
              <div className="export-dropdown" onClick={() => setExportOpen(false)}>
                <a href={`/api/projects/${pid}/export.xml`} download>
                  <b>Premiere Pro</b>
                  <span className="hint">montage.xml · File → Import</span>
                </a>
                <a href={`/api/projects/${pid}/export-resolve.xml`} download>
                  <b>DaVinci Resolve</b>
                  <span className="hint">montage-resolve.xml · File → Import → Timeline</span>
                </a>
                <a href={`/api/projects/${pid}/export.fcpxml`} download>
                  <b>Final Cut Pro</b>
                  <span className="hint">montage.fcpxml · File → Import → XML</span>
                </a>
              </div>
            )}
          </div>
        </div>

        {song && <audio ref={audioRef} src={media.song(pid)} style={{ display: 'none' }} />}
        {/* clip audio for the montage preview (separate from the mute preview.mp4);
            src is set imperatively per active clip by the preview sync effect */}
        <audio ref={clipAudioRef} style={{ display: 'none' }} crossOrigin="anonymous" />

        {previewOpen && (
          <div
            className="preview-pop"
            ref={popRef}
            style={{
              ...(popPos ? { left: popPos.x, top: popPos.y, right: 'auto', bottom: 'auto' } : {}),
              ...(previewSize ? { width: previewSize.w, height: previewSize.h } : {}),
            }}
          >
            <div className="preview-pop-head" onPointerDown={startPopDrag}>
              <span ref={popTimeRef}>preview · {fmtTime(0)}</span>
              <span style={{ display: 'flex', gap: 4 }}>
                <button
                  className={`small tb-toggle${previewLowRes ? ' active' : ''}`}
                  aria-pressed={previewLowRes}
                  onClick={() => setPreviewLowRes((v) => !v)}
                  title={previewLowRes ? 'low-res proxy (smooth) — click for full quality' : 'full quality — click for smooth low-res'}
                >
                  {previewLowRes ? 'SD' : 'HD'}
                </button>
                <button
                  className={`small tb-toggle${clipAudioOn ? ' active' : ''}`}
                  aria-pressed={clipAudioOn}
                  onClick={() => setClipAudioOn((v) => !v)}
                  title={clipAudioOn ? 'clip audio on — click to mute clip audio (song keeps playing) for the smoothest preview' : 'clip audio off — click to enable clip audio'}
                >
                  {clipAudioOn ? <IcVolumeOn /> : <IcVolumeOff />}
                </button>
                <button
                  className={`small tb-toggle${followPlayhead ? ' active' : ''}`}
                  aria-pressed={followPlayhead}
                  onClick={() => setFollowPlayhead((v) => !v)}
                  title="auto-scroll the timeline to keep the playhead visible during playback"
                >
                  <IcPin />
                </button>
                <button className="small" onClick={() => zoomPreview(-1)} title="smaller (keep aspect ratio)">−</button>
                <button className="small" onClick={() => zoomPreview(1)} title="bigger (keep aspect ratio)">+</button>
                <button className="small" onClick={() => setPreviewOpen(false)} title="close">✕</button>
              </span>
            </div>
            <div className="preview-pop-stage" style={{ aspectRatio: `${compW} / ${compH}` }}>
              <video ref={vidARef} playsInline muted className={activeVidIdx === 0 ? 'on' : ''} />
              <video ref={vidBRef} playsInline muted className={activeVidIdx === 1 ? 'on' : ''} />
            </div>
            <div className="preview-pop-controls">
              <button className="small" onClick={() => seek(0)} title="go to start">⏮</button>
              <button className="small" onClick={togglePlay} title="play/pause (Space)" disabled={!song}>
                {playing ? '⏸' : '▶'}
              </button>
              <input
                ref={popSliderRef}
                type="range"
                min={0}
                max={duration}
                step={0.1}
                defaultValue={0}
                onChange={(e) => seek(Number(e.target.value))}
              />
            </div>
          </div>
        )}

        <div className="timeline-scroll" ref={scrollRef}>
          <div className="timeline-inner" style={{ width: HEADER_W + width + 60 }}>
            {/* ruler (with a fixed corner over the header column) */}
            <div className="tl-lane-row ruler">
              <div className="tl-lane-hdr corner" />
              <div
                className="tl-ruler"
                onPointerDown={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect()
                  seek((e.clientX - rect.left) / pxPerSec)
                }}
              >
                <svg width={width} height={RULER_H}>
                  {ticks.map((t) => (
                    <g key={t}>
                      <line x1={t * pxPerSec} x2={t * pxPerSec} y1={RULER_H - 8} y2={RULER_H} stroke="#555c6b" />
                      <text x={t * pxPerSec + 3} y={RULER_H - 10} fill="#9aa1b0" fontSize={10}>
                        {fmtTime(t)}
                      </text>
                    </g>
                  ))}
                </svg>
              </div>
            </div>

            {/* song lane: fixed header cell + scrolling body (sections + waveform + beats) */}
            <div className="tl-lane-row">
              <div
                className={`tl-lane-hdr main ${hidden.has('song') ? 'collapsed' : ''}`}
                onPointerDown={(e) => e.stopPropagation()}
              >
                <span className="lane-name">A1</span>
                {song && !hidden.has('song') && (
                  <AudioControls
                    muted={song.muted}
                    volume={song.volume}
                    onToggleMute={() => updateSongAudio({ muted: !song.muted })}
                    onVolume={(v) => updateSongAudio({ volume: v })}
                  />
                )}
                <button
                  className="hide-btn"
                  title={hidden.has('song') ? 'Show track' : 'Hide track'}
                  onClick={() => toggleHidden('song')}
                >
                  {hidden.has('song') ? '▸' : '▾'}
                </button>
              </div>
              <div
                className={`tl-audio ${hidden.has('song') ? 'collapsed' : ''}`}
                onPointerDown={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect()
                  seek((e.clientX - rect.left) / pxPerSec)
                }}
              >
              {song && !hidden.has('song') && (
                <>
                  <div style={{ position: 'relative', height: 18 }}>
                    {song.sections.map((s) => (
                      <div
                        key={s.id}
                        title={s.label}
                        style={{
                          position: 'absolute',
                          left: s.start * pxPerSec,
                          width: (s.end - s.start) * pxPerSec,
                          top: 1,
                          bottom: 1,
                          background: sectionColor(s.label),
                          opacity: 0.8,
                          borderRadius: 3,
                          fontSize: 10,
                          paddingLeft: 4,
                          overflow: 'hidden',
                          whiteSpace: 'nowrap',
                          color: '#fff',
                        }}
                      >
                        {s.label}
                      </div>
                    ))}
                  </div>
                  <Waveform peaks={peaks} width={width} height={54} color="#3d5a8f" />
                  <svg width={width} height={12} style={{ display: 'block' }}>
                    {song.beats.map((b, i) => (
                      <line
                        key={i}
                        x1={b * pxPerSec}
                        x2={b * pxPerSec}
                        y1={0}
                        y2={song.downbeats.includes(b) ? 12 : 6}
                        stroke={song.downbeats.includes(b) ? '#f3c245' : '#4a5160'}
                      />
                    ))}
                  </svg>
                </>
              )}
              {!song && !hidden.has('song') && (
                <div className="empty-note" style={{ padding: 20 }}>
                  No song analyzed yet — see the Music page.
                </div>
              )}
              </div>
            </div>

            {/* video tracks: fixed header cell + scrolling track body */}
            {tracks.map((track) => (
              <div key={track.id} className="tl-lane-row">
                <div
                  className={`tl-lane-hdr video ${hidden.has(`v${track.id}`) ? 'collapsed' : ''}`}
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  <span className="lane-name">{track.name}</span>
                  <button
                    className="hide-btn"
                    title={hidden.has(`v${track.id}`) ? 'Show track' : 'Hide track'}
                    onClick={() => toggleHidden(`v${track.id}`)}
                  >
                    {hidden.has(`v${track.id}`) ? '▸' : '▾'}
                  </button>
                </div>
              <div
                data-track-id={track.id}
                className={`tl-track ${dropTrack === track.id ? 'drop-target' : ''} ${
                  hidden.has(`v${track.id}`) ? 'collapsed' : ''
                }`}
                onDragOver={(e) => {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'copy'
                  setDropTrack(track.id)
                  const time = dropTimeAt(e.currentTarget as HTMLElement, e.clientX)
                  setDropPos((cur) =>
                    cur && cur.trackId === track.id && cur.time === time ? cur : { trackId: track.id, time },
                  )
                  const dur = binDrag ? binDrag.t_out - binDrag.t_in : 0
                  setSnapEdge(snappedEdge([time, time + dur]))
                }}
                onDragLeave={(e) => {
                  // ignore leaves into child elements of the same track
                  if (e.currentTarget.contains(e.relatedTarget as Node)) return
                  setDropTrack((cur) => (cur === track.id ? null : cur))
                  setDropPos((cur) => (cur && cur.trackId === track.id ? null : cur))
                  setSnapEdge(null)
                }}
                onDrop={onDrop(track)}
                onPointerDown={(e) => {
                  if (e.target === e.currentTarget) {
                    const rect = e.currentTarget.getBoundingClientRect()
                    seek((e.clientX - rect.left) / pxPerSec)
                    setSelectedClip(null)
                  }
                }}
                onContextMenu={(e) => {
                  // clips stop propagation, so this only fires on empty track space
                  if (e.target !== e.currentTarget) return
                  e.preventDefault()
                  const rect = e.currentTarget.getBoundingClientRect()
                  setGapCtx({
                    x: Math.min(e.clientX, window.innerWidth - 240),
                    y: Math.min(e.clientY, window.innerHeight - 120),
                    trackId: track.id,
                    time: (e.clientX - rect.left) / pxPerSec,
                  })
                }}
              >
                {!hidden.has(`v${track.id}`) && track.clips.map((clip) => {
                  const isDragged = drag?.clipId === clip.id
                  const shown = isDragged ? drag.preview : clip
                  const shownTrack = isDragged ? drag.previewTrackId : track.id
                  if (isDragged && shownTrack !== track.id) return null
                  const video = videoById.get(clip.video_id)
                  return (
                    <div
                      key={clip.id}
                      className={`tl-clip ${selectedClip === clip.id ? 'selected' : ''} ${clip.placed_by !== 'user' ? 'by-ai' : ''}`}
                      style={{ left: shown.timeline_start * pxPerSec, width: Math.max(shown.duration * pxPerSec, 8) }}
                      onPointerDown={startDrag(clip, track.id, 'move')}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        setSelectedClip(clip.id)
                        setSpeedInput(String(clip.speed || 1))
                        setClipCtx({
                          x: Math.min(e.clientX, window.innerWidth - 320),
                          y: Math.min(e.clientY, window.innerHeight - 340),
                          clipId: clip.id,
                        })
                      }}
                    >
                      {video && (
                        <img className="film" src={media.thumb(pid, clip.video_id)} alt="" draggable={false} />
                      )}
                      <div className="label">
                        {video?.filename ?? clip.video_id} · {fmtTime(shown.duration)}
                        {(clip.speed || 1) !== 1 ? ` · ${clip.speed}×` : ''}
                      </div>
                      <div className="trim l" onPointerDown={startDrag(clip, track.id, 'trim-l')} />
                      <div className="trim r" onPointerDown={startDrag(clip, track.id, 'trim-r')} />
                    </div>
                  )
                })}
                {/* preview of where a bin item will land */}
                {binDrag && dropPos?.trackId === track.id && (
                  <div
                    className="tl-clip drop-ghost"
                    style={{
                      left: dropPos.time * pxPerSec,
                      width: Math.max((binDrag.t_out - binDrag.t_in) * pxPerSec, 8),
                    }}
                  >
                    {videoById.has(binDrag.video_id) && (
                      <img className="film" src={media.thumb(pid, binDrag.video_id)} alt="" draggable={false} />
                    )}
                    <div className="label">{fmtTime(dropPos.time)}</div>
                  </div>
                )}
                {/* ghost while dragging across tracks */}
                {drag && drag.previewTrackId === track.id && drag.trackId !== track.id && (
                  <div
                    className="tl-clip"
                    style={{
                      left: drag.preview.timeline_start * pxPerSec,
                      width: Math.max(drag.preview.duration * pxPerSec, 8),
                      opacity: 0.6,
                    }}
                  >
                    {videoById.has(drag.preview.video_id) && (
                      <img className="film" src={media.thumb(pid, drag.preview.video_id)} alt="" draggable={false} />
                    )}
                  </div>
                )}
              </div>
              </div>
            ))}

            {/* clip-audio lanes: one per video track, below the video tracks.
                Shows each clip's original audio waveform; mute/volume here feed
                the export. */}
            {tracks.map((track) => {
              const collapsed = hidden.has(`a${track.id}`)
              return (
                <div key={`audio-${track.id}`} className="tl-lane-row">
                  <div
                    className={`tl-lane-hdr audio ${collapsed ? 'collapsed' : ''}`}
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    <span className="lane-name">A{track.index + 2}</span>
                    {!collapsed && (
                      <AudioControls
                        muted={track.audio_muted}
                        volume={track.audio_volume}
                        onToggleMute={() => updateTrackAudio(track.id, { muted: !track.audio_muted })}
                        onVolume={(v) => updateTrackAudio(track.id, { volume: v })}
                      />
                    )}
                    <button
                      className="hide-btn"
                      title={collapsed ? 'Show track' : 'Hide track'}
                      onClick={() => toggleHidden(`a${track.id}`)}
                    >
                      {collapsed ? '▸' : '▾'}
                    </button>
                  </div>
                  <div
                    className={`tl-clip-audio ${track.audio_muted ? 'muted' : ''} ${collapsed ? 'collapsed' : ''}`}
                    onPointerDown={(e) => {
                      if (e.target === e.currentTarget) {
                        const rect = e.currentTarget.getBoundingClientRect()
                        seek((e.clientX - rect.left) / pxPerSec)
                      }
                    }}
                  >
                  {!collapsed &&
                    track.clips.map((clip) => {
                      // Follow the live drag preview so the audio moves/trims with
                      // the clip, matching the video lane above.
                      const isDragged = drag?.clipId === clip.id
                      const shown = isDragged ? drag.preview : clip
                      const shownTrack = isDragged ? drag.previewTrackId : track.id
                      if (isDragged && shownTrack !== track.id) return null
                      const w = Math.max(shown.duration * pxPerSec, 4)
                      const cp = clipPeaks(shown)
                      // visual-only: scale the waveform by the clip's effective
                      // audio level — track volume (0 if muted) × the clip's gain
                      // (normalisation gain when on + user dB offset).
                      const clipGainDb =
                        (normalizeAudio ? clip.norm_gain_db || 0 : 0) + (clip.audio_gain_db || 0)
                      const trackLin = track.audio_muted ? 0 : track.audio_volume ?? 1
                      const clipGain = trackLin * Math.pow(10, clipGainDb / 20)
                      return (
                        <div
                          key={clip.id}
                          className="tl-audio-clip"
                          style={{ left: shown.timeline_start * pxPerSec, width: w }}
                          title={videoById.get(clip.video_id)?.filename ?? ''}
                          onContextMenu={(e) => {
                            e.preventDefault()
                            e.stopPropagation()
                            setAudioGainInput(String(clip.audio_gain_db ?? 0))
                            setAudioClipCtx({
                              x: Math.min(e.clientX, window.innerWidth - 300),
                              y: Math.min(e.clientY, window.innerHeight - 240),
                              clipId: clip.id,
                            })
                          }}
                        >
                          {cp.length > 0 ? (
                            <Waveform peaks={cp} width={w} height={40} color="#3f7d5a" gain={clipGain} />
                          ) : (
                            <div className="no-audio">
                              {videoPeaks.has(clip.video_id) ? 'no audio' : '…'}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  {/* audio ghost while dragging a clip in from another track */}
                  {!collapsed && drag && drag.previewTrackId === track.id && drag.trackId !== track.id && (
                    <div
                      className="tl-audio-clip"
                      style={{
                        left: drag.preview.timeline_start * pxPerSec,
                        width: Math.max(drag.preview.duration * pxPerSec, 4),
                        opacity: 0.6,
                      }}
                    >
                      <Waveform
                        peaks={clipPeaks(drag.preview)}
                        width={Math.max(drag.preview.duration * pxPerSec, 4)}
                        height={40}
                        color="#3f7d5a"
                      />
                    </div>
                  )}
                  {/* audio preview of where a bin item will drop */}
                  {!collapsed && binDrag && dropPos?.trackId === track.id && (
                    <div
                      className="tl-audio-clip drop-ghost"
                      style={{
                        left: dropPos.time * pxPerSec,
                        width: Math.max((binDrag.t_out - binDrag.t_in) * pxPerSec, 4),
                      }}
                    >
                      <Waveform
                        peaks={clipPeaks({
                          video_id: binDrag.video_id,
                          source_in: binDrag.t_in,
                          source_out: binDrag.t_out,
                        })}
                        width={Math.max((binDrag.t_out - binDrag.t_in) * pxPerSec, 4)}
                        height={40}
                        color="#3f7d5a"
                      />
                    </div>
                  )}
                  </div>
                </div>
              )
            })}

            {snapEdge != null && (
              <div className="tl-snapline" style={{ left: HEADER_W + snapEdge * pxPerSec, top: RULER_H + TL_AUDIO_H }} />
            )}
            <div className="tl-playhead" ref={playheadLineRef} style={{ left: HEADER_W }} />
          </div>
        </div>

        <div className="inspector">
          {normalizing && normJob ? (
            <span className="norm-status" title="measuring each clip's loudness (EBU R128)">
              <IcNormalize /> Normalizing audio
              <span className="norm-bar">
                <span style={{ width: `${Math.round(normJob.progress * 100)}%` }} />
              </span>
              <span className="hint">{normJob.message || `${Math.round(normJob.progress * 100)}%`}</span>
            </span>
          ) : selected ? (
            <>
              <span>clip #{selected.id} · {videoById.get(selected.video_id)?.filename}</span>
              <span>start {fmtTime(selected.timeline_start)}</span>
              <span>src {fmtTime(selected.source_in)} → {fmtTime(selected.source_out)}</span>
              <span>len {fmtTime(selected.duration)}</span>
              <span>speed {selected.speed || 1}×</span>
              <span>by {selected.placed_by}</span>
              <button
                className="small danger"
                onClick={() => {
                  api.deleteClip(pid, selected.id).then(refreshTimeline)
                  setSelectedClip(null)
                }}
              >
                delete (Del)
              </button>
            </>
          ) : (
            <span>
              Space = play · click clip to select · drag edges to trim · Del = delete ·
              auto-compose with the panel on the left, or connect Claude via MCP (see README)
            </span>
          )}
        </div>
      </div>
      {ctx && (() => {
        const v = videoById.get(ctx.videoId)
        if (!v) return null
        return (
          <>
            <div
              className="ctx-overlay"
              onMouseDown={() => setCtx(null)}
              onContextMenu={(e) => {
                e.preventDefault()
                setCtx(null)
              }}
            />
            <div className="ctx-menu" style={{ left: ctx.x, top: ctx.y }}>
              <div className="ctx-header">
                <span className="ctx-title">{v.filename}</span>
                <span className="hint">
                  {fmtTime(v.duration)} · {v.width}×{v.height} · {Math.round(v.fps)} fps
                  {v.ai_score != null ? ` · AI ${v.ai_score}` : ''}
                </span>
              </div>
              <button className="ctx-item" onClick={() => placeAtPlayhead(v, 0, v.duration)}>
                <span className="ctx-ic"><IcPlus /></span>
                <span className="ctx-label">Place at playhead</span>
                <span className="hint">{fmtTime(playheadRef.current)}</span>
              </button>
              {v.ranges.map((r) => (
                <button key={r.id} className="ctx-item" onClick={() => placeAtPlayhead(v, r.t_in, r.t_out)}>
                  <span className="ctx-ic"><IcRange /></span>
                  <span className="ctx-label">Place “{r.label || 'range'}”</span>
                  <span className="hint">{fmtTime(r.t_in)}–{fmtTime(r.t_out)}</span>
                </button>
              ))}
              <div className="ctx-sep" />
              <button
                className="ctx-item"
                onClick={() => {
                  setDetailId(v.id)
                  setCtx(null)
                }}
              >
                <span className="ctx-ic"><IcFilm /></span>
                <span className="ctx-label">Details — player, ranges & tags</span>
              </button>
              <button className="ctx-item" onClick={() => navigate(`/p/${pid}/review?video=${v.id}`)}>
                <span className="ctx-ic"><IcStar /></span>
                <span className="ctx-label">Show in Review</span>
                <span className="hint">→</span>
              </button>
              <div className="ctx-sep" />
              <div className="ctx-rate">
                <StarRating stars={v.stars} onChange={(stars) => rateVideo(v.id, { stars })} />
                <button
                  className="small danger"
                  onClick={() => {
                    rateVideo(v.id, { rejected: true })
                    setCtx(null)
                  }}
                >
                  ✕ reject
                </button>
              </div>
            </div>
          </>
        )
      })()}
      {clipCtx && (() => {
        const cclip = tracks.flatMap((t) => t.clips).find((c) => c.id === clipCtx.clipId)
        if (!cclip) return null // clip vanished (SSE refresh)
        const v = videoById.get(cclip.video_id)
        const speed = cclip.speed || 1
        const canSplit =
          cclip.timeline_start + 0.05 < playheadRef.current &&
          playheadRef.current < cclip.timeline_start + cclip.duration - 0.05
        const nearestBeat = snapPoints.length
          ? snapPoints.reduce((best, p) =>
              Math.abs(p - cclip.timeline_start) < Math.abs(best - cclip.timeline_start) ? p : best,
            )
          : null
        return (
          <>
            <div
              className="ctx-overlay"
              onMouseDown={() => setClipCtx(null)}
              onContextMenu={(e) => {
                e.preventDefault()
                setClipCtx(null)
              }}
            />
            <div className="ctx-menu" style={{ left: clipCtx.x, top: clipCtx.y }}>
              <div className="ctx-header">
                <span className="ctx-title">{v?.filename ?? `clip #${cclip.id}`}</span>
                <span className="hint">
                  {fmtTime(cclip.duration)}
                  {v ? ` · ${v.width}×${v.height} · ${Math.round(v.fps)} fps` : ''}
                  {speed !== 1 ? ` · ${speed}×` : ''}
                </span>
              </div>
              <div className="ctx-speed">
                <span className="hint">speed</span>
                {[0.25, 0.5, 0.75, 1, 1.5, 2].map((s) => (
                  <button
                    key={s}
                    className={`small ${speed === s ? 'primary' : ''}`}
                    onClick={() => setClipSpeed(cclip, s)}
                  >
                    {s}×
                  </button>
                ))}
                <input
                  type="number"
                  min={0.05}
                  max={20}
                  step={0.05}
                  value={speedInput}
                  onChange={(e) => setSpeedInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') setClipSpeed(cclip, Number(speedInput))
                  }}
                  onBlur={() => {
                    const n = Number(speedInput)
                    if (n && n !== speed) setClipSpeed(cclip, n)
                  }}
                />
              </div>
              <div className="ctx-sep" />
              <button
                className="ctx-item"
                disabled={!canSplit}
                title={canSplit ? '' : 'move the playhead inside this clip'}
                onClick={() => {
                  api.splitClip(pid, cclip.id, playheadRef.current).then(refreshTimeline).catch((e) => setToast(e.message))
                  setClipCtx(null)
                }}
              >
                <span className="ctx-ic"><IcScissors /></span>
                <span className="ctx-label">Split at playhead</span>
                <span className="hint">{fmtTime(playheadRef.current)}</span>
              </button>
              <button
                className="ctx-item"
                disabled={nearestBeat == null}
                onClick={() => {
                  if (nearestBeat == null) return
                  api
                    .updateClip(pid, cclip.id, { timeline_start: nearestBeat })
                    .then(refreshTimeline)
                    .catch((e) => setToast(e.message))
                  setClipCtx(null)
                }}
              >
                <span className="ctx-ic"><IcMagnet /></span>
                <span className="ctx-label">Snap to nearest beat</span>
                {nearestBeat != null && <span className="hint">{fmtTime(nearestBeat)}</span>}
              </button>
              <div className="ctx-sep" />
              <button
                className="ctx-item"
                onClick={() => {
                  setDetailId(cclip.video_id)
                  setClipCtx(null)
                }}
              >
                <span className="ctx-ic"><IcFilm /></span>
                <span className="ctx-label">Details — player, ranges & tags</span>
              </button>
              <button className="ctx-item" onClick={() => navigate(`/p/${pid}/review?video=${cclip.video_id}`)}>
                <span className="ctx-ic"><IcStar /></span>
                <span className="ctx-label">Show in Review</span>
                <span className="hint">→</span>
              </button>
              <div className="ctx-sep" />
              <button
                className="ctx-item danger"
                onClick={() => {
                  const track = trackOf(cclip.id)
                  if (track) rippleDelete(cclip, track)
                }}
              >
                <span className="ctx-ic"><IcRipple /></span>
                <span className="ctx-label">Ripple delete — close gap</span>
                <span className="hint">⇧Del</span>
              </button>
              <button
                className="ctx-item danger"
                onClick={() => {
                  api.deleteClip(pid, cclip.id).then(refreshTimeline).catch((e) => setToast(e.message))
                  setSelectedClip(null)
                  setClipCtx(null)
                }}
              >
                <span className="ctx-ic"><IcTrash /></span>
                <span className="ctx-label">Delete clip</span>
                <span className="hint">Del</span>
              </button>
            </div>
          </>
        )
      })()}
      {gapCtx && (
        <>
          <div
            className="ctx-overlay"
            onMouseDown={() => setGapCtx(null)}
            onContextMenu={(e) => {
              e.preventDefault()
              setGapCtx(null)
            }}
          />
          <div className="ctx-menu" style={{ left: gapCtx.x, top: gapCtx.y }}>
            <button
              className="ctx-item"
              onClick={() => {
                const track = tracks.find((t) => t.id === gapCtx.trackId)
                if (track) closeGapAt(track, gapCtx.time)
              }}
            >
              <span className="ctx-ic"><IcRipple /></span>
              <span className="ctx-label">Close gap — pull next clip back</span>
            </button>
          </div>
        </>
      )}
      {audioClipCtx && (() => {
        const cclip = tracks.flatMap((t) => t.clips).find((c) => c.id === audioClipCtx.clipId)
        if (!cclip) return null // clip vanished (SSE refresh)
        const v = videoById.get(cclip.video_id)
        const userDb = cclip.audio_gain_db || 0
        const normDb = normalizeAudio ? (cclip.norm_gain_db || 0) : 0
        const eff = normDb + userDb
        const fmt = (d: number) => `${d > 0 ? '+' : ''}${d.toFixed(1)} dB`
        return (
          <>
            <div
              className="ctx-overlay"
              onMouseDown={() => setAudioClipCtx(null)}
              onContextMenu={(e) => {
                e.preventDefault()
                setAudioClipCtx(null)
              }}
            />
            <div className="ctx-menu" style={{ left: audioClipCtx.x, top: audioClipCtx.y }}>
              <div className="ctx-header">
                <span className="ctx-title">{v?.filename ?? `clip #${cclip.id}`}</span>
                <span className="hint">clip audio gain</span>
              </div>
              <div className="ctx-speed">
                <span className="hint">gain</span>
                {[-12, -6, -3, 0, 3, 6, 12].map((d) => (
                  <button
                    key={d}
                    className={`small ${Math.abs(userDb - d) < 1e-6 ? 'primary' : ''}`}
                    onClick={() => setClipGain(cclip, d)}
                  >
                    {d > 0 ? `+${d}` : d}
                  </button>
                ))}
                <input
                  type="number"
                  min={-24}
                  max={24}
                  step={0.5}
                  value={audioGainInput}
                  onChange={(e) => setAudioGainInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') setClipGain(cclip, Number(audioGainInput))
                  }}
                  onBlur={() => {
                    const n = Number(audioGainInput)
                    if (isFinite(n) && Math.abs(n - userDb) > 1e-6) setClipGain(cclip, n)
                  }}
                />
                <span className="hint">dB</span>
              </div>
              <div className="ctx-rate hint">
                <span>{normalizeAudio ? 'norm + user' : 'user gain'}</span>
                <span>{normalizeAudio ? `${fmt(normDb)} + ${fmt(userDb)} = ${fmt(eff)}` : fmt(userDb)}</span>
              </div>
              <div className="ctx-sep" />
              <button
                className="ctx-item"
                onClick={() => {
                  setClipGain(cclip, 0)
                  setAudioClipCtx(null)
                }}
              >
                <span className="ctx-ic"><IcRefresh /></span>
                <span className="ctx-label">Reset gain to 0 dB</span>
              </button>
            </div>
          </>
        )
      })()}
      {detailId != null && videoById.get(detailId) && (
        <VideoDetail
          pid={pid}
          video={videoById.get(detailId)!}
          onClose={() => setDetailId(null)}
          onChanged={refreshVideos}
          onRate={(stars) => rateVideo(detailId, { stars })}
          onReject={(rejected) => rateVideo(detailId, { rejected })}
          onDelete={() => {
            const id = detailId
            setDetailId(null)
            api.deleteVideo(pid, id).then(() => { refreshVideos(); refreshTimeline() }).catch((e) => setToast(e.message))
          }}
        />
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}
