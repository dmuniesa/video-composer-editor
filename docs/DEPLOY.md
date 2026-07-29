# Deploy on a server with Docker

This guide deploys the app on your own server from a single Docker image that
serves **both** the FastAPI backend and the built React frontend (the backend
serves the SPA itself — see `backend/app/main.py`). No Node.js or Python install
is needed on the host, only Docker.

> For local development (live reload, Vite dev server), use the instructions in the
> main [README](../README.md) instead. This guide is for a server you reach over
> the network.

---

## 1. Requirements

- **Docker** + **Docker Compose** (v2) on the server.
- Your **video footage reachable from the server's filesystem** — a local disk or a
  NAS/SSHFS/CIFS mount on the server. The container reads these files, so they must
  exist on (or be mounted into) the host the container runs on.
- *(optional)* A domain + reverse proxy if you want HTTPS. This guide exposes the
  app on a plain port over the LAN; see [Reverse proxy (optional)](#reverse-proxy-optional)
  at the end.

## 2. Quick start

On the server:

```bash
git clone https://github.com/dmuniesa/video-composer-editor.git
cd video-composer-editor
```

Open [`docker-compose.yml`](../docker-compose.yml) and point the media volumes at
**your** host folders. The two you must change:

```yaml
volumes:
  # Your footage (read-only) — mount one line per source folder:
  - /srv/videos:/media/videos:ro
  # Where projects are stored (montage.db + .montage-cache/):
  - /srv/clipgroove-projects:/data/projects
```

Then build and start:

```bash
docker compose up -d --build
```

Open **`http://<server-ip>:8765`**. Done.

On the **Setup** page, the folder picker browses the **container's** filesystem, so
you'll see the mounted paths (e.g. `/media/videos`, `/data/projects`) — pick those.
See [Media paths](#5-media-paths) below for the details.

## 3. Sign in to `agy` (once, from the browser)

`agy` (the Antigravity CLI / Gemini) is preinstalled inside the image. Its Google
OAuth token lives in the **OS keyring**, which on a headless container starts
empty — so you must sign in **once**. The `entrypoint.sh` script starts a D-Bus
session and unlocks the keyring on every start (with `KEYRING_PASSWORD`), so after
that one sign-in the backend can call `agy` non-interactively, exactly like on your
laptop.

**Step 1 — set a keyring password** in a `.env` file next to `docker-compose.yml`
(git-ignored; never commit it). The container uses it to unlock the keyring where
agy stores its token:

```bash
# .env
KEYRING_PASSWORD=choose-a-password
```

**Step 2 — sign in from the app.** Start the container and open
`http://<server-ip>:8765`:

```bash
docker compose up -d --build
```

Go to **Settings → "Antigravity (agy) sign-in"** (shown when the provider involves
agy). The panel auto-checks the sign-in state; on the server it will say
**not signed in**. Click **Sign in** → it runs `agy auth login` on the server and
shows the Google authorization URL. Open that URL in a browser where you're signed
in to Google, approve, and **paste the code it gives you back** into the box →
**Complete**. The chip flips to **signed in** and the token is stored in the
`clipgroove-agy` volume (it survives restarts).

Then **Settings → Save & test AI** should report `ok`.

**If the in-app flow doesn't work** (e.g. agy prints an unexpected prompt), there's
a CLI fallback — run the login interactively in the container:

```bash
docker compose exec clipgroove bash
# inside:
eval "$(dbus-launch --sh-syntax)"
export DBUS_SESSION_BUS_ADDRESS
agy auth login      # prints a Google URL → open it → paste the code back
exit
```

> Heads-up: agy's headless keyring is a known finicky area
> ([issue #57](https://github.com/google-antigravity/antigravity-cli/issues/57),
> [#53](https://github.com/google-antigravity/antigravity-cli/issues/53)). The
> sign-in panel surfaces agy's raw output if something goes wrong, so you can see
> exactly what it printed. If it fights you persistently, the
> [OpenAI-compatible endpoint](#4-ai-provider-on-the-server) is the zero-maintenance
> alternative (same analysis features).
>
> ⚠️ The OAuth URL can get hard-wrapped in a terminal
> ([issue #43](https://github.com/google-antigravity/antigravity-cli/issues/43)) —
> the in-app panel joins the wrapped pieces for you, which is one reason to prefer
> it over the CLI fallback.

## 4. AI provider on the server

The app supports two AI providers (selectable on the **Settings** page):

- **`agy`** — set up above. Reuses your Google account; nothing else to configure.
- **OpenAI-compatible endpoint** (z.ai GLM, OpenAI, OpenRouter, Ollama…) — nothing
  to install, works out of the box in the container: go to **Settings**, pick
  provider `openai`, and fill in base URL + model + API key. This is the **robust,
  zero-maintenance** option for a server and the recommended fallback if agy's
  keyring gives you trouble. Settings persist in `./config/settings.json`.

### Why can't the browser use my laptop's `agy`?

It can't. The browser only talks to the **backend**; the backend runs `agy` as a
**local subprocess** (`backend/app/services/gemini.py`), so it can only call the
`agy` installed on the **same machine as the backend** — i.e. the server, not your
laptop. To make the server call your laptop's agy you'd need a custom network bridge
(an HTTP/SSH relay your backend delegates to), which is fragile and out of scope.
If you want agy on the server, install/login **there** (section 3). If that's too
much hassle, use the OpenAI endpoint (same analysis quality, just an API key).

## 5. Media paths

Two things to keep in mind when running in a container:

- **Pick container paths, not host paths.** The in-app folder browser
  (`GET /api/fs/list`) lists the **container's** filesystem. After mounting
  `/srv/videos` → `/media/videos`, you select `/media/videos` in the UI. The
  `/api/fs/pick` "native desktop dialog" endpoint is a no-op on a headless server
  (no display) and the UI already falls back to the in-app browser, so it just
  works.
- **The exported XML references your originals.** The app never renders video and
  never modifies your footage (it only reads it). The Premiere/Resolve/FCPXML
  exports point at the **original files** — so the paths baked into the XML are the
  *container* paths (`/media/videos/...`). If you later open the project in an
  editor on a different machine, use the editor's relink, or the app's **Repoint**
  action if a source folder moved.

## 6. Where the data lives (and how to back it up)

| Volume | Host path | Contents |
|---|---|---|
| `./config` (bind) | `<repo>/config/` | `settings.json`, `projects.json` (the project registry) |
| your storage | `/srv/clipgroove-projects` (example) | Per-project `.montage-cache/` + `montage.db` (SQLite) |
| `clipgroove-agy` (named) | Docker volume | agy OAuth keyring (the login) |
| `clipgroove-gemini` (named) | Docker volume | agy scratch/config |
| `clipgroove-cache` (named) | Docker volume | Whisper + insightface model caches |

**Backup:** copy `./config/` and your project storage folder. Each project's
database is a single SQLite file
(`<storage>/.montage-cache/montage.db`) — you can also **Import project** on the
home screen to move a project between machines.

## 7. Updating

```bash
git pull
docker compose up -d --build
```

Rebuilds the image and restarts the container. Your settings, projects, agy login
and model caches are on volumes, so nothing is lost.

## 8. Reverse proxy (optional)

This setup exposes port `8765` directly on the LAN. If you later want a domain +
HTTPS, put a reverse proxy in front. With [Caddy](https://caddyserver.com):

```caddyfile
montage.example.com {
    reverse_proxy clipgroove:8765
}
```

Add a `caddy` service to `docker-compose.yml` on the same network, map ports
`80,443`, and point it at `clipgroove:8765`. Caddy issues and renews the Let's Encrypt
certificate automatically. (Not included by default — the chosen deployment is
LAN/port-based.)

## 9. Troubleshooting

- **agy keeps asking to log in / "Authentication required"** — the keyring isn't
  unlocking. Check that `KEYRING_PASSWORD` in `.env` matches the password you set
  during [the one-time login](#3-one-time-agy-login-on-the-server), and that
  `dbus-launch` + `gnome-keyring-daemon` ran (see container logs). As a fallback,
  switch the AI provider to `openai` in Settings.
- **`media file missing` / clips won't scan** — the host path isn't mounted, or is
  mounted read-only where the app needs to write. Footage should be `:ro` (fine);
  the **storage folder** (`/data/projects`) must be writable.
- **Folder picker shows no drives / wrong paths** — you're browsing the container
  filesystem, not the host's. Mount the host folder (section 2) and pick the
  `/media/...` container path.
- **Port 8765 already in use** — change the host side in `docker-compose.yml`
  (`"8766:8765"`) and open the new port.
- **Build fails on `insightface`** — it compiles a native extension and needs
  `build-essential` (already in the image). On a very weak server you can drop the
  `[faces]` extra: edit the `pip install` line in the `Dockerfile` to
  `-e "/app/backend[dev]"` (the People page then shows its install hint).
