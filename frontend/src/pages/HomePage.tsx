import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api } from '../lib/api'
import { useReveal } from '../lib/useReveal'
import FileBrowser from '../components/FileBrowser'
import { IcClapper, IcClose, IcFolder, IcMonitor, IcMore, IcMusic, IcSparkles, IcTrash } from '../components/icons'

const STEPS = [
  {
    icon: '📁',
    title: 'Scan',
    text: 'Add one or more folders of videos. Frames, thumbnails and proxies are extracted automatically.',
  },
  {
    icon: '✨',
    title: 'Analyze',
    text: 'AI describes, scores and tags every clip — Gemini or any OpenAI-compatible endpoint.',
  },
  {
    icon: '⭐',
    title: 'Review',
    text: 'Cull Lightroom-style: rate, reject, and mark the best moments of each clip.',
  },
  {
    icon: '🎵',
    title: 'Music',
    text: 'Your song is analyzed locally: BPM, beats and structure sections to cut against.',
  },
  {
    icon: '🎞️',
    title: 'Montage',
    text: 'Drag clips onto a multi-track timeline with beat snapping — or let AI place them.',
  },
  {
    icon: '📤',
    title: 'Export',
    text: 'One click gives you a ready sequence for your editor — Premiere Pro, DaVinci Resolve or Final Cut Pro.',
  },
]

const FEATURES = [
  {
    icon: <IcMonitor />,
    title: '100% local',
    text: 'Footage, models and your projects stay on your machine — nothing is uploaded unless you pick a cloud provider.',
  },
  {
    icon: <IcSparkles />,
    title: 'AI-rated clips',
    text: 'Every clip is described, scored and tagged automatically, so you cull and pick the best moments in seconds.',
  },
  {
    icon: <IcMusic />,
    title: 'Beat-synced',
    text: 'Your song is analyzed for BPM, beats and sections, and clips snap to the groove on a real multi-track timeline.',
  },
]

export default function HomePage() {
  const navigate = useNavigate()
  // Reveal-on-scroll anchors for the below-the-fold sections (see lib/useReveal).
  const recentRef = useReveal()
  const howRef = useReveal()
  const featuresRef = useReveal()
  const ctaRef = useReveal()
  const [recent, setRecent] = useState<{ id: string; video_dir: string; name: string }[]>([])
  const [browsing, setBrowsing] = useState<null | 'new' | 'import' | 'move'>(null)
  const [error, setError] = useState('')
  // Project awaiting a destination when Move falls back to the in-app browser.
  const [moveTarget, setMoveTarget] = useState<{ id: string; name: string; video_dir: string } | null>(null)
  // Move progress: a 'moving' banner while the folder is being relocated, then
  // a 'done' confirmation that auto-clears. Moving can take a while when the
  // destination is on another drive (copy + delete), so this keeps the user
  // informed instead of leaving the page looking frozen.
  const [moveStatus, setMoveStatus] = useState<null | {
    kind: 'moving' | 'done'
    name: string
    to: string
  }>(null)
  const doneTimer = useRef<number | undefined>(undefined)

  useEffect(() => {
    api.listProjects().then(setRecent).catch(() => {})
  }, [])

  useEffect(() => () => window.clearTimeout(doneTimer.current), [])

  const refresh = () => api.listProjects().then(setRecent).catch(() => {})

  const importDir = async (dir: string) => {
    try {
      const p = await api.importProject(dir)
      navigate(`/p/${p.id}/setup`)
    } catch (e) {
      setError(String((e as Error).message))
    }
  }

  // Import opens the native OS folder dialog directly; fall back to the in-app
  // browser panel when no native dialog is available (headless Linux w/o Tk).
  const chooseImport = async () => {
    setError('')
    try {
      const r = await api.pickPath('dir')
      if (!r.ok) {
        setBrowsing('import')
        return
      }
      if (r.path) importDir(r.path)
    } catch (e) {
      setError(String((e as Error).message))
    }
  }

  const removeFromList = (r: { id: string; name: string; video_dir: string }) => {
    setError('')
    if (
      !window.confirm(
        `Remove "${r.name}" from the list?\n\nThe project folder stays on disk with all its ` +
          `data, so you can re-import it later from:\n${r.video_dir}`,
      )
    )
      return
    api
      .removeProject(r.id, false)
      .then(refresh)
      .catch((e) => setError(String((e as Error).message)))
  }

  const deleteFiles = (r: { id: string; name: string; video_dir: string }) => {
    setError('')
    if (
      !window.confirm(
        `Permanently DELETE this folder and EVERYTHING in it?\n\n${r.video_dir}\n\n` +
          `This removes the database, cache, proxies and timeline kept in that folder — and any ` +
          `other files inside it. This cannot be undone.`,
      )
    )
      return
    api
      .removeProject(r.id, true)
      .then(refresh)
      .catch((e) => setError(String((e as Error).message)))
  }

  const moveProjectTo = async (r: { id: string; name: string; video_dir: string }, dest: string) => {
    setError('')
    // Model B: only .montage-cache/ is relocated INTO dest, so dest itself
    // becomes the project's new home folder.
    const to = dest.replace(/[\\/]+$/, '')
    window.clearTimeout(doneTimer.current)
    setMoveStatus({ kind: 'moving', name: r.name, to })
    try {
      await api.moveProject(r.id, dest)
      setMoveTarget(null)
      setBrowsing(null)
      setMoveStatus({ kind: 'done', name: r.name, to })
      refresh()
      doneTimer.current = window.setTimeout(
        () => setMoveStatus((s) => (s && s.kind === 'done' ? null : s)),
        5000,
      )
    } catch (e) {
      setMoveStatus(null)
      setError(String((e as Error).message))
    }
  }

  // Move opens the native OS folder picker for the destination; fall back to the
  // in-app browser when no native dialog is available.
  const chooseMove = async (r: { id: string; name: string; video_dir: string }) => {
    setError('')
    try {
      const res = await api.pickPath('dir')
      if (!res.ok) {
        setMoveTarget(r)
        setBrowsing('move')
        return
      }
      if (res.path) await moveProjectTo(r, res.path)
    } catch (e) {
      setError(String((e as Error).message))
    }
  }

  return (
    <div className="home-page">
      <nav className="home-nav">
        <span className="brand">
          <img src="/favicon.svg" alt="" className="brand-icon" />
          ClipGroove
        </span>
        <span className="spacer" />
        <Link to="/guide">Guide</Link>
        <Link to="/settings">Settings</Link>
      </nav>

      <header className="home-hero">
        <img src="/favicon.svg" alt="ClipGroove" className="hero-logo" />
        <div className="hero-badge">Runs 100% on your machine</div>
        <h1>
          Scan, rate and cut your clips<br />
          <span className="grad">to the beat of your song</span>
        </h1>
        <p className="hero-sub">
          Scan your footage, let AI rate and describe every clip, cut them to the beat of your
          song on a real timeline, and export straight to your NLE — Premiere Pro, DaVinci Resolve
          or Final Cut Pro.
        </p>
        <div className="hero-actions">
          {!browsing && (
            <>
              <button className="primary big" onClick={() => navigate('/new')}>
                ＋ New project
              </button>
              <button className="big" onClick={chooseImport}>
                Import project
              </button>
            </>
          )}
          <Link to="/guide" className="ghost-link">
            Read the guide →
          </Link>
        </div>
        <div className="eq" aria-hidden="true">
          {Array.from({ length: 13 }, (_, i) => (
            <i key={i} />
          ))}
        </div>
      </header>

      <div className="home-body">
        {error && !browsing && (
          <div className="error-text home-error">
            {error}
            <button className="small" onClick={() => setError('')}>
              Dismiss
            </button>
          </div>
        )}

        {moveStatus && !browsing && (
          <div className={`home-status ${moveStatus.kind}`}>
            <span className={`status-dot ${moveStatus.kind === 'moving' ? 'busy' : 'ok'}`} />
            <span className="home-status-text">
              {moveStatus.kind === 'moving' ? (
                <>
                  Moving <b>“{moveStatus.name}”</b> to <span className="mono">{moveStatus.to}</span>…
                </>
              ) : (
                <>
                  Moved <b>“{moveStatus.name}”</b> to <span className="mono">{moveStatus.to}</span>.
                </>
              )}
            </span>
          </div>
        )}

        {browsing === 'import' && (
          <section className="panel">
            <div className="panel-title-row">
              <h2>Import an existing project</h2>
              <button className="small" onClick={() => setBrowsing(null)}>
                Cancel
              </button>
            </div>
            <p className="hint" style={{ marginTop: 0 }}>
              Pick the project's storage folder — the one that contains its{' '}
              <code>.montage-cache/</code> subfolder. It is re-registered here with all its clips,
              ratings and timeline intact.
            </p>
            <FileBrowser mode="dir" onPick={importDir} />
            {error && <div className="error-text" style={{ marginTop: 8 }}>{error}</div>}
          </section>
        )}

        {browsing === 'move' && moveTarget && (
          <section className="panel">
            <div className="panel-title-row">
              <h2>Move “{moveTarget.name}” to…</h2>
              <button
                className="small"
                onClick={() => {
                  setBrowsing(null)
                  setMoveTarget(null)
                }}
              >
                Cancel
              </button>
            </div>
            <p className="hint" style={{ marginTop: 0 }}>
              Pick the project's new home folder. Only its{' '}
              <code>.montage-cache/</code> (database + cache) is moved there — your song and footage
              stay where they are and keep working; only the project's location (and id) changes.
            </p>
            <FileBrowser mode="dir" onPick={(dir) => moveProjectTo(moveTarget, dir)} />
            {error && <div className="error-text" style={{ marginTop: 8 }}>{error}</div>}
          </section>
        )}

        {recent.length > 0 && (
          <section>
            <h2 className="section-title">Recent projects</h2>
            <div ref={recentRef} className="project-grid stagger">
              {recent.map((r, i) => (
                <div key={r.id} style={{ '--i': i } as CSSProperties}>
                  <ProjectCard
                    project={r}
                    onOpen={() => navigate(`/p/${r.id}/setup`)}
                    onMove={() => chooseMove(r)}
                    onRemove={() => removeFromList(r)}
                    onDelete={() => deleteFiles(r)}
                  />
                </div>
              ))}
            </div>
          </section>
        )}

        <section>
          <h2 className="section-title">How it works</h2>
          <div ref={howRef} className="steps-grid stagger">
            {STEPS.map((s, i) => (
              <div key={s.title} className="step-card" style={{ '--i': i } as CSSProperties}>
                <div className="step-head">
                  <span className="step-icon">{s.icon}</span>
                  <span className="step-num">{i + 1}</span>
                </div>
                <h3>{s.title}</h3>
                <p>{s.text}</p>
              </div>
            ))}
          </div>
        </section>

        <section>
          <h2 className="section-title">Why ClipGroove</h2>
          <div ref={featuresRef} className="feat-grid stagger">
            {FEATURES.map((f, i) => (
              <div key={f.title} className="feat-card" style={{ '--i': i } as CSSProperties}>
                <span className="feat-ic">{f.icon}</span>
                <div>
                  <h3>{f.title}</h3>
                  <p>{f.text}</p>
                </div>
              </div>
            ))}
          </div>
        </section>

        <div ref={ctaRef} className="cta-band reveal">
          <h2>Ready to cut your first montage?</h2>
          <button className="primary big" onClick={() => navigate('/new')}>
            ＋ New project
          </button>
        </div>
      </div>

      <footer className="home-footer">
        <span>
          Autosaves everything, instantly — each project lives in its own folder and travels with
          it.
        </span>
        <span className="dot">·</span>
        <Link to="/guide">User guide</Link>
        <span className="dot">·</span>
        <a href="https://github.com/dmuniesa/video-composer-editor" target="_blank" rel="noreferrer">
          GitHub
        </a>
      </footer>
    </div>
  )
}

type RecentProject = { id: string; name: string; video_dir: string }

/** A recent-project card with a "⋯" menu (move / remove / delete). The menu
 * closes on outside-click or Escape via document listeners, NOT via a fixed
 * overlay — an overlay inside the card breaks because the card's hover
 * `transform` makes it the containing block, which resized the overlay between
 * the card's box and the viewport and caused the menu to flicker. */
function ProjectCard({
  project,
  onOpen,
  onMove,
  onRemove,
  onDelete,
}: {
  project: RecentProject
  onOpen: () => void
  onMove: () => void
  onRemove: () => void
  onDelete: () => void
}) {
  const [open, setOpen] = useState(false)
  const moreRef = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const run = (fn: () => void) => () => {
    setOpen(false)
    fn()
  }

  return (
    <div
      className="project-card"
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') onOpen()
      }}
    >
      <span className="project-icon">
        <IcClapper />
      </span>
      <span className="project-meta">
        <span className="project-name">{project.name}</span>
        <span className="project-path">{project.video_dir}</span>
      </span>
      <span className="project-open">Open →</span>
      <span className="project-more" ref={moreRef}>
        <button
          className="project-more-btn"
          title="Project options"
          onClick={(e) => {
            e.stopPropagation()
            setOpen((v) => !v)
          }}
        >
          <IcMore />
        </button>
        {open && (
          <div className="project-menu" onClick={(e) => e.stopPropagation()}>
            <button className="ctx-item" onClick={run(onMove)}>
              <IcFolder />
              <span>Move to…</span>
            </button>
            <button className="ctx-item" onClick={run(onRemove)}>
              <IcClose />
              <span>Remove from list</span>
              <span className="hint">keeps files</span>
            </button>
            <button className="ctx-item danger" onClick={run(onDelete)}>
              <IcTrash />
              <span>Delete project &amp; files</span>
            </button>
          </div>
        )}
      </span>
    </div>
  )
}
