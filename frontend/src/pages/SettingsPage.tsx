import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import { useTheme, type ThemeId } from '../lib/theme'
import type { AppSettings } from '../lib/types'

/** Global app settings: AI provider + frame extraction. Also offers a
 *  per-project "re-extract frames" action when opened inside a project. */
export default function SettingsPage({ pid }: { pid?: string }) {
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [status, setStatus] = useState('')
  const [testResult, setTestResult] = useState('')
  const [busy, setBusy] = useState(false)
  const [dirty, setDirty] = useState(false)

  // agy in-app sign-in state (mainly for the server/Docker where the keyring
  // starts empty; on a laptop agy is usually already signed in).
  const [agyAuth, setAgyAuth] = useState<'unknown' | 'checking' | 'in' | 'out'>('unknown')
  const [agyMsg, setAgyMsg] = useState('')
  const [loginUrl, setLoginUrl] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [agyBusy, setAgyBusy] = useState(false)
  const [agyRaw, setAgyRaw] = useState<string | null>(null)
  const didProbe = useRef(false)

  // agy model list (Fetch models button → `agy models` on the backend). Populates
  // the Model dropdown with the account's actually-reachable models and caches
  // them in settings.ai.agy_models so they survive a page reload.
  const [modelsBusy, setModelsBusy] = useState(false)
  const [modelsMsg, setModelsMsg] = useState('')

  // App color theme (cyan / violet / classic). Lives outside AppSettings: it's a
  // pure client-side preference, persisted in localStorage and applied instantly.
  const { themeId, setThemeId, themes } = useTheme()

  useEffect(() => {
    api.settings().then(setSettings).catch((e) => setStatus(e.message))
  }, [])

  // One auto-probe when agy is relevant & installed, so the panel reflects the
  // real sign-in state without the user clicking (single shot). MUST be before
  // the !settings early return — hooks cannot be conditional / reordered.
  useEffect(() => {
    if (didProbe.current || !settings) return
    const ai = settings.ai_status
    const showAgyNow =
      settings.ai.provider === 'auto' ||
      settings.ai.provider === 'agy' ||
      settings.composer.provider === 'agy'
    if (showAgyNow && ai?.agy_installed) {
      didProbe.current = true
      checkAgy()
    }
  }, [settings])

  if (!settings) return <div className="empty-note">{status || 'Loading…'}</div>

  const set = (patch: Partial<AppSettings>) => {
    setSettings({ ...settings, ...patch })
    setDirty(true)
  }
  const setAI = (patch: Partial<AppSettings['ai']>) => set({ ai: { ...settings.ai, ...patch } })
  const setFrames = (patch: Partial<AppSettings['frames']>) =>
    set({ frames: { ...settings.frames, ...patch } })
  const setLyrics = (patch: Partial<AppSettings['lyrics']>) =>
    set({ lyrics: { ...settings.lyrics, ...patch } })
  const setFaces = (patch: Partial<AppSettings['faces']>) =>
    set({ faces: { ...settings.faces, ...patch } })
  const setAnalysis = (patch: Partial<AppSettings['analysis']>) =>
    set({ analysis: { ...settings.analysis, ...patch } })

  const save = async () => {
    setBusy(true)
    setStatus('')
    try {
      const saved = await api.saveSettings(settings)
      setSettings(saved)
      setDirty(false)
      setStatus('✓ Saved')
    } catch (e) {
      setStatus(String((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  const testAI = async () => {
    setBusy(true)
    setTestResult('testing…')
    try {
      await api.saveSettings(settings)
      setDirty(false)
      const r = await api.testAI()
      setTestResult(r.ok ? `✓ OK — provider: ${r.provider}` : `✗ ${r.error}`)
    } catch (e) {
      setTestResult(`✗ ${String((e as Error).message)}`)
    } finally {
      setBusy(false)
    }
  }

  const checkAgy = async () => {
    setAgyBusy(true)
    setAgyMsg('')
    setAgyRaw(null)
    setAgyAuth('checking')
    try {
      const r = await api.agyAuthProbe()
      setAgyAuth(r.authenticated ? 'in' : 'out')
      setAgyMsg(r.message ?? '')
    } catch (e) {
      setAgyAuth('unknown')
      setAgyMsg(String((e as Error).message))
    } finally {
      setAgyBusy(false)
    }
  }

  const fetchModels = async () => {
    setModelsBusy(true)
    setModelsMsg('')
    try {
      const r = await api.agyModels()
      if (r.models.length) {
        setAI({ agy_models: r.models })
        setModelsMsg(`✓ ${r.models.length} model(s)`)
      } else {
        setModelsMsg(r.message ?? 'No models found.')
      }
    } catch (e) {
      setModelsMsg(String((e as Error).message))
    } finally {
      setModelsBusy(false)
    }
  }

  const startAgyLogin = async () => {
    setAgyBusy(true)
    setAgyMsg('')
    setAgyRaw(null)
    setLoginUrl(null)
    setCode('')
    try {
      const r = await api.agyAuthStart()
      setLoginUrl(r.url)
    } catch (e) {
      setAgyMsg(String((e as Error).message))
    } finally {
      setAgyBusy(false)
    }
  }

  const completeAgyLogin = async () => {
    setAgyBusy(true)
    setAgyMsg('')
    setAgyRaw(null)
    try {
      const r = await api.agyAuthComplete(code)
      if (r.ok) {
        setAgyAuth('in')
        setLoginUrl(null)
        setCode('')
        setAgyMsg(r.message ?? 'Signed in.')
      } else {
        setAgyMsg(r.message ?? 'Sign-in failed.')
        setAgyRaw(r.output ?? null)
      }
    } catch (e) {
      setAgyMsg(String((e as Error).message))
    } finally {
      setAgyBusy(false)
    }
  }

  const cancelAgyLogin = async () => {
    setAgyBusy(true)
    try {
      await api.agyAuthCancel()
    } catch {
      /* ignore */
    }
    setLoginUrl(null)
    setCode('')
    setAgyRaw(null)
    setAgyBusy(false)
  }

  const reextract = async () => {
    if (!pid) return
    setBusy(true)
    try {
      const r = await api.reextract(pid)
      setStatus(`✓ Re-extracting frames for ${r.queued} videos (see status bar)`)
    } catch (e) {
      setStatus(String((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  const clearAnalysis = async () => {
    if (!pid) return
    if (
      !window.confirm(
        'Delete the AI description, score and hashtags from EVERY video in this project?\n\nThis cannot be undone — the data is wiped and the clips go back to "extracted" (re-run analysis from the Library when you’re ready).',
      )
    )
      return
    setBusy(true)
    setStatus('')
    try {
      const r = await api.clearAnalysis(pid)
      setStatus(`✓ Cleared AI analysis from ${r.cleared} video(s)`)
    } catch (e) {
      setStatus(String((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  const num = (v: string, fallback: number) => {
    const n = Number(v)
    return Number.isFinite(n) ? n : fallback
  }

  const providerStatus = settings.ai_status
  const f = settings.frames
  const a = settings.ai
  const showAgy =
    a.provider === 'auto' || a.provider === 'agy' || settings.composer.provider === 'agy'
  const showOpenAI =
    a.provider === 'auto' || a.provider === 'openai' || settings.composer.provider === 'openai'

  return (
    <div className="setup-page">
      <div className="panel">
        <h2>Appearance</h2>
        <p className="hint">
          Color theme for the whole app — buttons, accents and the timeline waveform
          all follow it. Your choice is remembered on this device.
        </p>
        <div className="settings-grid">
          <label>Theme</label>
          <select value={themeId} onChange={(e) => setThemeId(e.target.value as ThemeId)}>
            {Object.entries(themes).map(([id, t]) => (
              <option key={id} value={id}>
                {t.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="panel">
        <div className="panel-title-row">
          <h2>AI provider</h2>
          {providerStatus?.available ? (
            <span className="chip ok">active: {providerStatus.provider}</span>
          ) : (
            <span className="chip warn">none active</span>
          )}
        </div>
        <p className="hint" style={{ marginTop: 0 }}>
          Who analyzes the video frames (description, score, hashtags) and labels song sections.
        </p>
        <div className="settings-grid">
          <label>Provider</label>
          <select value={a.provider} onChange={(e) => setAI({ provider: e.target.value })}>
            <option value="auto">Auto (agy if installed, else OpenAI endpoint)</option>
            <option value="agy">Antigravity CLI (Gemini)</option>
            <option value="openai">OpenAI-compatible endpoint</option>
            <option value="off">Disabled</option>
          </select>

          <label>Composer provider (Montage)</label>
          <select
            value={settings.composer.provider}
            onChange={(e) => set({ composer: { provider: e.target.value } })}
          >
            <option value="mcp">Claude via MCP (external, as before)</option>
            <option value="agy">Antigravity CLI (Gemini) — one-shot prompt</option>
            <option value="openai">OpenAI-compatible endpoint — one-shot prompt</option>
          </select>

          {showAgy && (
            <>
              <label>Antigravity command</label>
              <input
                value={a.agy_cmd}
                onChange={(e) => setAI({ agy_cmd: e.target.value })}
                placeholder="agy --dangerously-skip-permissions -p"
              />

              <label>Model</label>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <select value={a.agy_model} onChange={(e) => setAI({ agy_model: e.target.value })}>
                  <option value="">Default (agy's own selection)</option>
                  {a.agy_models.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                  {/* keep a custom / stale selection visible even if it isn't in the fetched list */}
                  {a.agy_model && !a.agy_models.includes(a.agy_model) && (
                    <option value={a.agy_model}>{a.agy_model}</option>
                  )}
                </select>
                <button onClick={fetchModels} disabled={modelsBusy}>
                  {modelsBusy ? 'Fetching…' : a.agy_models.length ? 'Refresh models' : 'Fetch models'}
                </button>
                {modelsMsg && <span className="hint">{modelsMsg}</span>}
              </div>

              <label>Analysis media</label>
              <select
                value={settings.analysis.agy_media}
                onChange={(e) => setAnalysis({ agy_media: e.target.value })}
              >
                <option value="video">Video — low-res clip; sees motion, enables highlights</option>
                <option value="frames">Frames — sampled JPEG stills, as before</option>
              </select>
            </>
          )}

          {showOpenAI && (
            <>
              <label>OpenAI base URL</label>
              <input
                value={a.openai_base_url}
                onChange={(e) => setAI({ openai_base_url: e.target.value })}
                placeholder="https://api.z.ai/api/coding/paas/v4"
              />

              <label>API key</label>
              <input
                type="password"
                value={a.openai_api_key}
                onChange={(e) => setAI({ openai_api_key: e.target.value })}
                placeholder="sk-…"
                autoComplete="off"
              />

              <label>Model (vision-capable)</label>
              <input
                value={a.openai_model}
                onChange={(e) => setAI({ openai_model: e.target.value })}
                placeholder="glm-4.6v-flash"
              />
            </>
          )}

          <label>Timeout (s)</label>
          <input
            type="number"
            min={10}
            max={1800}
            value={a.timeout_s}
            onChange={(e) => setAI({ timeout_s: num(e.target.value, 300) })}
          />
        </div>
        {showAgy && (
          <p className="hint" style={{ marginTop: 10 }}>
            <b>Model</b> applies to every Antigravity call (clip analysis, lyrics and — if selected
            above — the composer). Leave it on <i>Default</i> to use whatever agy is configured for.
            Click <b>Fetch models</b> to load the exact list your account can reach (it runs{' '}
            <code>agy models</code> on the backend and remembers it); the Gemini options handle both
            images and audio.
          </p>
        )}
        {showAgy && settings.analysis.agy_media === 'video' && (
          <p className="hint" style={{ marginTop: 10 }}>
            <b>Video mode</b> attaches each clip's small preview MP4 (the "preview height" below)
            so Gemini sees the actual motion and can suggest the best moments as time ranges.
            Clips longer than 3 minutes — or scanned before previews existed — automatically fall
            back to frames. OpenAI-compatible providers always use frames.
          </p>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 12, alignItems: 'center' }}>
          <button onClick={testAI} disabled={busy}>Save & test AI</button>
          <span className="hint">{testResult}</span>
        </div>
        <p className="hint" style={{ marginTop: 10 }}>
          The <b>composer provider</b> powers the Auto-compose button on the Montage page: agy and
          the OpenAI endpoint reuse the credentials above and compose through a single prompt. With{' '}
          <b>Claude via MCP</b> the button is disabled — compose by talking to Claude with the MCP
          server registered, as before (see README).
        </p>
        <h3 style={{ marginTop: 16 }}>Clip analysis aspects</h3>
        <p className="hint">
          Besides the description, score and hashtags, the AI can extract these optional aspects
          from each clip. Disable an aspect if your provider handles it poorly — it stops being
          requested, shown and used by the composer (already stored values are kept and reappear
          if you re-enable it).
        </p>
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={settings.analysis.mood}
            onChange={(e) => setAnalysis({ mood: e.target.checked })}
          />
          <span><b>Mood</b> — emotional tone words (happy, calm, epic…)</span>
        </label>
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={settings.analysis.energy}
            onChange={(e) => setAnalysis({ energy: e.target.checked })}
          />
          <span><b>Energy</b> — motion/action level (low/medium/high), matched to the music's intensity</span>
        </label>
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={settings.analysis.scene}
            onChange={(e) => setAnalysis({ scene: e.target.checked })}
          />
          <span><b>Scene & context</b> — scene label, time of day and shot type</span>
        </label>
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={settings.analysis.highlights}
            onChange={(e) => setAnalysis({ highlights: e.target.checked })}
          />
          <span><b>Highlights</b> — the clip's best moments as time ranges, suggested in the detail view and savable as ranges (video mode only)</span>
        </label>
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={settings.analysis.people_in_prompt}
            onChange={(e) => setAnalysis({ people_in_prompt: e.target.checked })}
          />
          <span><b>People names in prompt</b> — if the clip has named people (People page), the description can use their names</span>
        </label>
        {showOpenAI && (
          <p className="hint" style={{ marginTop: 10 }}>
            For <b>z.ai GLM</b>, the base URL depends on your plan: API plan →{' '}
            <code>https://api.z.ai/api/paas/v4</code> (e.g. model <code>glm-4.6v-flash</code>);{' '}
            <b>Coding Plan</b> → <code>https://api.z.ai/api/coding/paas/v4</code> (e.g. model{' '}
            <code>glm-4.7</code> or <code>glm-4.6v</code> — these accept images too). A Coding Plan
            key only works on the coding endpoint. Any endpoint speaking the OpenAI{' '}
            <code>/chat/completions</code> protocol with image input works (OpenAI, OpenRouter,
            Ollama, LM Studio…). Frames are sent to that provider — use a local endpoint if you
            prefer to keep them on your machine.
          </p>
        )}
      </div>

      {providerStatus?.agy_installed && (
        <div className="panel">
          <div className="panel-title-row">
            <h2>Antigravity (agy) sign-in</h2>
            {agyAuth === 'in' && <span className="chip ok">signed in</span>}
            {agyAuth === 'out' && <span className="chip warn">not signed in</span>}
            {agyAuth === 'checking' && <span className="chip">checking…</span>}
            {agyAuth === 'unknown' && <span className="chip">unknown</span>}
          </div>
          <p className="hint" style={{ marginTop: 0 }}>
            agy keeps its Google sign-in in the OS keyring. On your laptop it&apos;s usually
            already signed in — this panel is mainly for the <b>server / Docker</b>, where the
            keyring starts empty. The sign-in runs on the backend host (the server), not in your
            browser: you open the Google URL it prints, sign in, and paste the code back here.
            {(a.provider === 'openai' || a.provider === 'off') && (
              <> It&apos;s shown because agy is installed — switch the provider above to <b>Auto</b> or <b>agy</b> to use it.</>
            )}
          </p>
          {!loginUrl ? (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <button onClick={checkAgy} disabled={agyBusy}>
                Check sign-in
              </button>
              <button onClick={startAgyLogin} disabled={agyBusy || agyAuth === 'in'}>
                {agyAuth === 'out' ? 'Sign in' : 'Start sign-in'}
              </button>
              {agyMsg && <span className="hint">{agyMsg}</span>}
            </div>
          ) : (
            <div className="settings-grid">
              <label>1. Open this URL and sign in with Google</label>
              <div>
                <a
                  href={loginUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="hint"
                  style={{ wordBreak: 'break-all' }}
                >
                  {loginUrl}
                </a>
              </div>

              <label>2. Paste the code it gives you</label>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  placeholder="paste code"
                  autoComplete="off"
                />
                <button onClick={completeAgyLogin} disabled={agyBusy || !code.trim()}>
                  Complete
                </button>
                <button onClick={cancelAgyLogin} disabled={agyBusy}>
                  Cancel
                </button>
              </div>
            </div>
          )}
          {agyRaw && (
            <pre
              className="hint"
              style={{ whiteSpace: 'pre-wrap', maxHeight: 180, overflow: 'auto', marginTop: 10 }}
            >
              {agyRaw}
            </pre>
          )}
        </div>
      )}

      <div className="panel">
        <h2>Frame extraction</h2>
        <p className="hint">
          How many frames are sampled from each video for the AI, and their size. More/larger
          frames = better analysis but slower and more tokens.
        </p>
        <div className="settings-grid">
          <label>Minimum frames per video</label>
          <input type="number" min={1} max={50} value={f.min_count}
            onChange={(e) => setFrames({ min_count: num(e.target.value, 3) })} />

          <label>Maximum frames per video</label>
          <input type="number" min={1} max={50} value={f.max_count}
            onChange={(e) => setFrames({ max_count: num(e.target.value, 10) })} />

          <label>+1 frame every N seconds</label>
          <input type="number" min={0.5} max={120} step={0.5} value={f.seconds_per_frame}
            onChange={(e) => setFrames({ seconds_per_frame: num(e.target.value, 5) })} />

          <label>Frame width (px)</label>
          <input type="number" min={160} max={1920} step={20} value={f.width}
            onChange={(e) => setFrames({ width: num(e.target.value, 640) })} />

          <label>JPEG quality (1 best – 10 worst)</label>
          <input type="number" min={1} max={10} value={f.jpeg_quality}
            onChange={(e) => setFrames({ jpeg_quality: num(e.target.value, 3) })} />

          <label>Filmstrip tiles (trim bar)</label>
          <input type="number" min={5} max={60} value={f.filmstrip_tiles}
            onChange={(e) => setFrames({ filmstrip_tiles: num(e.target.value, 20) })} />

          <label>Proxy height (px)</label>
          <input type="number" min={240} max={1080} step={120} value={f.proxy_height}
            onChange={(e) => setFrames({ proxy_height: num(e.target.value, 720) })} />

          <label>Preview height (px, montage SD mode + AI video mode)</label>
          <input type="number" min={144} max={720} step={1} value={f.preview_height}
            onChange={(e) => setFrames({ preview_height: num(e.target.value, 480) })} />

          <label>Clip audio bitrate (kbps)</label>
          <input type="number" min={32} max={320} step={32} value={f.preview_audio_bitrate}
            disabled={!f.preview_audio}
            onChange={(e) => setFrames({ preview_audio_bitrate: num(e.target.value, 128) })} />
        </div>
        <label className="toggle-row" style={{ marginTop: 10 }}>
          <input
            type="checkbox"
            checked={f.preview_audio}
            onChange={(e) => setFrames({ preview_audio: e.target.checked })}
          />
          <span>
            <b>Extract clip audio (separate file)</b>
            <br />
            <span className="hint">
              The preview video the AI analyzes is always mute; each clip&apos;s audio is extracted to a
              separate <code>preview.mp3</code> so the montage preview can sound it (alongside the song)
              without affecting the AI&apos;s input. Turn off for silent previews and faster scans.
            </span>
          </span>
        </label>
        <p className="hint" style={{ marginTop: 10 }}>
          Example: min 3, max 10, +1 every 5 s → a 20 s clip gets 7 frames. The preview is also
          the video the AI watches when the analysis media is set to <b>Video</b>. Changes apply
          to videos scanned from now on{pid ? ' — or re-extract this project below (previews are regenerated too)' : ''}.
        </p>
      </div>

      <div className="panel">
        <h2>Music analysis — lyrics & vocals</h2>
        <p className="hint">
          Transcribes the song's lyrics and detects where the vocals are. The Music page then
          shows the timestamped lyrics and the melody-only (instrumental) passages, and the AI
          composer/labeler uses them to match footage to the song.
        </p>
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={settings.lyrics.enabled}
            onChange={(e) => setLyrics({ enabled: e.target.checked })}
          />
          <span>
            <b>Transcribe lyrics when analyzing the song</b>
            <br />
            <span className="hint">
              You can also run it on demand from the Music page.
            </span>
          </span>
        </label>
        <div className="settings-grid" style={{ marginTop: 10 }}>
          <label>Engine</label>
          <select
            value={settings.lyrics.provider}
            onChange={(e) => setLyrics({ provider: e.target.value })}
          >
            <option value="auto">Auto — local Whisper if installed, else agy</option>
            <option value="whisper">Whisper (local) — private, precise timestamps</option>
            <option value="agy">Antigravity CLI (Gemini) — no local model needed</option>
          </select>

          <label>Whisper model</label>
          <select
            value={settings.lyrics.whisper_model}
            disabled={settings.lyrics.provider === 'agy'}
            onChange={(e) => setLyrics({ whisper_model: e.target.value })}
          >
            <option value="tiny">tiny — fastest, rough</option>
            <option value="base">base</option>
            <option value="small">small — good default</option>
            <option value="medium">medium</option>
            <option value="large-v3">large-v3 — best, slow</option>
          </select>

          <label>Language (ISO code, empty = auto)</label>
          <input
            value={settings.lyrics.language}
            onChange={(e) => setLyrics({ language: e.target.value })}
            placeholder="auto (or es, en, fr…)"
          />

          <label>Min. instrumental gap (s)</label>
          <input
            type="number"
            min={2}
            max={60}
            value={settings.lyrics.min_instrumental_gap}
            onChange={(e) => setLyrics({ min_instrumental_gap: num(e.target.value, 5) })}
          />
        </div>
        <p className="hint" style={{ marginTop: 10 }}>
          A stretch without vocals at least this long is marked as an instrumental
          (melody-only) part — useful spots for scenic footage.
        </p>
        <p className="hint">
          Whisper runs fully on this machine (requires <code>pip install faster-whisper</code>;
          the first run downloads the model). The Antigravity CLI engine uploads the song's
          audio to Google and returns approximate (~1s) timestamps, but needs no local model.
        </p>
      </div>

      <div className="panel">
        <h2>People detection (faces)</h2>
        <p className="hint">
          Finds the people appearing in each clip (People page). Runs fully on this machine;
          requires <code>pip install insightface onnxruntime opencv-python-headless</code> in the
          backend environment. The first detection downloads the face model.
        </p>
        <div className="settings-grid">
          <label>Model pack</label>
          <select
            value={settings.faces.model_pack}
            onChange={(e) => setFaces({ model_pack: e.target.value })}
          >
            <option value="buffalo_l">buffalo_l — most accurate (~280 MB)</option>
            <option value="buffalo_s">buffalo_s — faster on weak CPUs (~30 MB)</option>
          </select>

          <label>Sample one frame every N seconds</label>
          <input type="number" min={0.5} max={30} step={0.5} value={settings.faces.frame_interval_s}
            onChange={(e) => setFaces({ frame_interval_s: num(e.target.value, 2) })} />

          <label>Max frames per video</label>
          <input type="number" min={5} max={200} value={settings.faces.max_frames}
            onChange={(e) => setFaces({ max_frames: num(e.target.value, 40) })} />
        </div>
        <p className="hint" style={{ marginTop: 10 }}>
          Denser sampling (lower interval, more frames) catches people who appear briefly, at the
          cost of slower detection. Changes apply to detections run from now on.
        </p>
      </div>

      <div className="panel">
        <h2>Logging</h2>
        <p className="hint">
          Controls how much the backend records in the <b>Logs</b> tab.
        </p>
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={settings.debug_logging}
            onChange={(e) => set({ debug_logging: e.target.checked })}
          />
          <span>
            <b>Verbose (debug) logging</b>
            <br />
            <span className="hint">
              Also captures the full AI prompts and raw model responses — useful to debug why a
              clip's analysis failed. Applies as soon as you save (no restart needed). The{' '}
              <code>MONTAGE_LOG_LEVEL</code> env var, if set, overrides this.
            </span>
          </span>
        </label>
      </div>

      {pid && (
        <div className="panel">
          <h2>This project</h2>
          <p className="hint">
            Maintenance actions that only affect the project you have open — global settings above
            are not touched.
          </p>
          <div className="project-actions">
            <div className="project-action">
              <div>
                <b>Re-extract frames</b>
                <p className="hint">
                  Regenerates frames, thumbnails and filmstrips with the extraction settings above.
                  Runs in the background; originals are untouched.
                </p>
              </div>
              <button onClick={reextract} disabled={busy}>Re-extract</button>
            </div>
            <div className="project-action danger-zone">
              <div>
                <b>Clear AI analysis</b>
                <p className="hint">
                  Wipes the AI description, score and hashtags from every clip (frames are kept;
                  clips go back to "extracted"). Cannot be undone.
                </p>
              </div>
              <button className="danger" onClick={clearAnalysis} disabled={busy}>Clear…</button>
            </div>
          </div>
        </div>
      )}

      <div className="save-bar">
        <button className="primary" onClick={save} disabled={busy}>Save settings</button>
        {dirty && <span className="chip warn">unsaved changes</span>}
        <span className="hint">{status}</span>
      </div>
    </div>
  )
}
