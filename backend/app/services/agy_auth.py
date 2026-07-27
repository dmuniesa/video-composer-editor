"""In-app Antigravity CLI (agy) OAuth sign-in + model listing.

agy stores its Google OAuth token in the OS keyring (gnome-keyring/Keychain/
Credential Manager). On a server or container that keyring starts empty, so the
user must sign in once. In headless mode ``agy auth login`` does not open a
browser — it prints a Google authorization URL and waits for the user to paste
back a code (the device-code flow). This module drives that flow from the backend
so it can be completed from the browser (Settings → "Antigravity sign-in")
instead of an SSH session:

    start()         spawn ``agy auth login`` and capture the URL it prints
                    (kept alive, waiting for the code).
    submit_code()   write the code to the process; report success/failure.
    cancel()        kill a pending login.
    probe()         "is agy already authenticated?" via a trivial ``agy -p`` call.
    list_models()   run ``agy models`` and return the account's reachable models,
                    so the Settings page can offer them in the Model dropdown
                    instead of a hardcoded (and stale) list.

Only one login attempt lives at a time (module-level session + lock): this is a
single-user app. The exact ``agy auth login`` interaction varies a little across
agy versions, so the login command is overridable (``AGY_LOGIN_CMD``) and the
module always surfaces agy's raw output on failure — if extraction misses the URL
the user can copy it from the output shown in the UI."""
from __future__ import annotations

import logging
import os
import re
import shlex
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from shutil import which

from . import gemini

log = logging.getLogger(__name__)

# How long to wait for agy to print its authorization URL, and how long to wait
# for it to finish after the code has been pasted back.
URL_TIMEOUT_S = 30.0
COMPLETE_TIMEOUT_S = 60.0
PROBE_TIMEOUT_S = 40.0
# `agy models` just lists the account's reachable models — no agent, so it is
# quick; 30s is plenty and bounds a hang if agy decides to wait for sign-in.
MODELS_TIMEOUT_S = 30.0

_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
# A bare http(s) URL — agy prints one for the user to open. Long URLs get
# hard-wrapped in the terminal (agy issue #43), so _extract_url also joins
# continuation lines (see below) instead of trusting \S+ to the end of the line.
_URL_START_RE = re.compile(r"https?://", re.I)
_URL_CHARS = set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&'()*+,;=%")

_LOCK = threading.Lock()
_session: "AuthSession | None" = None


@dataclass
class AuthSession:
    """A live ``agy auth login`` process waiting for the user's code."""
    proc: subprocess.Popen
    started: float
    # Master fd of the pseudo-TTY (POSIX) when we spawned agy on a PTY; None when
    # using plain pipes (Windows). agy's stdout+stderr both land here.
    master_fd: int | None = None
    output: str = ""  # everything agy has printed (for the UI / debugging)
    _reader: threading.Thread | None = None

    @property
    def alive(self) -> bool:
        return self.proc.poll() is None

    def write(self, data: bytes) -> None:
        if self.master_fd is not None:
            os.write(self.master_fd, data)
        elif self.proc.stdin is not None:
            self.proc.stdin.write(data)
            self.proc.stdin.flush()

    def stop(self) -> None:
        """End the process and the reader thread, best-effort."""
        if self.alive:
            try:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
            except Exception:  # noqa: BLE001 - cleanup must not raise
                pass
        if self._reader and self._reader.is_alive():
            self._reader.join(timeout=2.0)


def _login_command() -> list[str]:
    """``agy auth login`` by default; override with ``AGY_LOGIN_CMD`` (e.g. when
    agy's subcommand changes, or to point tests at a fake)."""
    raw = os.environ.get("AGY_LOGIN_CMD") or "agy auth login"
    return shlex.split(raw)


def _agy_binary() -> str:
    """The agy binary name, honoring the AGY_CMD template like the rest of the app."""
    try:
        return gemini.agy_command()[0]
    except (ValueError, IndexError):
        return "agy"


def installed() -> bool:
    """Is the agy binary on PATH? (Cheap — used to tailor the Settings UI.)"""
    try:
        return which(_agy_binary()) is not None
    except Exception:  # noqa: BLE001
        return False


def _strip_ansi(text: str) -> str:
    return _ANSI_RE.sub("", text)


def _extract_url(text: str) -> str | None:
    """First http(s) URL in agy's output, joining hard-wrapped continuations.

    agy prints the OAuth URL but terminals hard-wrap it (issue #43), inserting a
    bare newline mid-URL. We consume from ``https://`` over URL-legal chars and,
    on a bare ``\\n`` (no surrounding space), keep going if the next line resumes
    with a URL char. A space — which a wrapped URL never has — means we've reached
    prose ("…sign in") and we stop. Strips ANSI codes first."""
    clean = _strip_ansi(text).replace("\r", "")
    m = _URL_START_RE.search(clean)
    if not m:
        return None
    i = m.start()
    out = []
    n = len(clean)
    while i < n:
        ch = clean[i]
        if ch in _URL_CHARS:
            out.append(ch)
            i += 1
            continue
        if ch == "\n" and i + 1 < n and clean[i + 1] in _URL_CHARS:
            i += 1  # hard-wrapped line continuation
            continue
        break
    return "".join(out) or None


def _append(sess: AuthSession, data: str) -> None:
    sess.output += data
    if len(sess.output) > 20000:  # cap a chatty process
        sess.output = sess.output[-20000:]


def _reader_loop_pty(sess: AuthSession, fd: int) -> None:
    while True:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break  # PTY closed (process exited)
        if not chunk:
            break
        _append(sess, chunk.decode("utf-8", "replace"))


def _reader_loop_pipe(sess: AuthSession) -> None:
    assert sess.proc.stdout is not None
    for chunk in iter(lambda: sess.proc.stdout.readline(), b""):
        _append(sess, chunk.decode("utf-8", "replace"))


def _looks_logged_in(text: str) -> bool:
    t = text.lower()
    return any(s in t for s in ("already logged in", "already authenticated", "signed in"))


def _clear_session() -> None:
    global _session
    _session = None


def status() -> dict:
    """Cheap status: is agy installed, and is a login already waiting for a code?"""
    with _LOCK:
        sess = _session
    return {
        "installed": installed(),
        "pending": bool(sess and sess.alive),
        "url": (sess.url if sess and sess.alive else None),
    }


def probe() -> dict:
    """Is agy authenticated right now? Runs a trivial ``agy -p`` call (so it
    touches the model / uses quota — call it on user action, not on every page
    load). Authenticated = exited 0 with non-empty output.

    stdin is /dev/null on purpose: an unauthenticated agy may try to start the
    OAuth flow and block reading a code from stdin — with no stdin it hits EOF
    and exits instead of hanging the request until ``PROBE_TIMEOUT_S``."""
    if not installed():
        log.info("agy probe: agy not installed")
        return {"authenticated": False, "message": "agy is not installed on the backend host."}
    cmd = gemini.agy_command() + ['Reply with ONLY this JSON: {"pong": true}']
    log.info("agy probe: running %s -p <ping> (timeout %.0fs)", _agy_binary(), PROBE_TIMEOUT_S)
    try:
        out = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            stdin=subprocess.DEVNULL,
            timeout=PROBE_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired:
        log.warning("agy probe: timed out after %.0fs (likely waiting for sign-in)", PROBE_TIMEOUT_S)
        return {"authenticated": False, "message": f"agy timed out after {PROBE_TIMEOUT_S:.0f}s — it may be waiting for sign-in."}
    except FileNotFoundError:
        log.warning("agy probe: binary not found")
        return {"authenticated": False, "message": "agy binary not found."}
    stdout, stderr = (out.stdout or ""), (out.stderr or "")
    if out.returncode == 0 and stdout.strip():
        log.info("agy probe: SIGNED IN (rc=0, %d chars out)", len(stdout))
        return {"authenticated": True, "message": "agy is signed in."}
    snippet = (stderr or stdout).strip()
    log.warning(
        "agy probe: NOT signed in (rc=%d). stdout=%r stderr=%r",
        out.returncode,
        stdout.strip()[-200:],
        stderr.strip()[-200:],
    )
    return {
        "authenticated": False,
        "message": "agy is not signed in." + (f"  ({snippet[-300:]})" if snippet else ""),
    }


def _models_command() -> list[str]:
    """``agy models`` using the configured binary. Override the whole command
    with ``AGY_MODELS_CMD`` (e.g. to point tests at a fake), mirroring
    ``AGY_LOGIN_CMD`` — otherwise the models subcommand is appended to the same
    binary the prompt command resolves to (``AGY_CMD``[0] / settings.ai.agy_cmd)."""
    raw = os.environ.get("AGY_MODELS_CMD")
    if raw:
        return shlex.split(raw)
    return [_agy_binary(), "models"]


def _parse_models(text: str) -> list[str]:
    """Parse ``agy models`` output into a list of model-name strings.

    agy prints one model id per line (e.g. ``gemini-3.5-flash-high``), with no
    header or table. We strip ANSI codes and whitespace and drop blank lines.
    Defensive against a future header line: a model id never contains spaces, so
    any line with whitespace (e.g. "Available models:") is skipped."""
    clean = _strip_ansi(text).replace("\r", "")
    out: list[str] = []
    for line in clean.splitlines():
        name = line.strip()
        if name and " " not in name:
            out.append(name)
    return out


def list_models() -> dict:
    """Run ``agy models`` and return the account's reachable models.

    Returns ``{installed, models, message}``. Never raises: a missing binary,
    a timeout or an auth failure is reported via ``message`` with an empty list,
    so the caller (the Settings UI) can always render something. Only a success
    with at least one model is worth persisting — a failure leaves any previously
    cached list intact (the endpoint decides that)."""
    if not installed():
        log.info("agy models: agy not installed")
        return {"installed": False, "models": [], "message": "agy is not installed on the backend host."}
    cmd = _models_command()
    log.info("agy models: running %s (timeout %.0fs)", shlex.join(cmd), MODELS_TIMEOUT_S)
    try:
        out = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            stdin=subprocess.DEVNULL,
            timeout=MODELS_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired:
        log.warning("agy models: timed out after %.0fs", MODELS_TIMEOUT_S)
        return {"installed": True, "models": [], "message": f"agy models timed out after {MODELS_TIMEOUT_S:.0f}s."}
    except FileNotFoundError:
        log.warning("agy models: binary not found")
        return {"installed": False, "models": [], "message": "agy binary not found."}
    stdout, stderr = (out.stdout or ""), (out.stderr or "")
    if out.returncode != 0:
        snippet = (stderr or stdout).strip()
        log.warning("agy models: exited %d. stderr=%r", out.returncode, snippet[-300:])
        msg = f"agy models exited {out.returncode}." + (f"  ({snippet[-300:]})" if snippet else "")
        return {"installed": True, "models": [], "message": msg}
    models = _parse_models(stdout)
    log.info("agy models: ok, %d model(s)", len(models))
    msg = f"Found {len(models)} model(s)." if models else "agy models returned no models."
    return {"installed": True, "models": models, "message": msg}


def start() -> str:
    """Spawn ``agy auth login`` (on a pseudo-TTY on POSIX so agy behaves as if
    interactive), wait for it to print the authorization URL, and keep the
    process alive for ``submit_code``. Returns the URL."""
    global _session
    if not installed():
        raise RuntimeError(
            "agy is not installed on the backend host. Install it (and, in a "
            "container, make sure its keyring is set up) before signing in."
        )
    with _LOCK:
        # Reuse a live pending login, or tear down a stale one.
        if _session and _session.alive:
            if _session.url:
                return _session.url
        elif _session is not None:
            _session.stop()
            _clear_session()

        cmd = _login_command()
        log.info("agy auth start: %s", shlex.join(cmd))
        use_pty = sys.platform != "win32"
        if use_pty:
            import pty
            master, slave = pty.openpty()
            proc = subprocess.Popen(
                cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True
            )
            os.close(slave)
            sess = AuthSession(proc=proc, started=time.monotonic(), master_fd=master)
            sess._reader = threading.Thread(
                target=_reader_loop_pty, args=(sess, master), daemon=True
            )
        else:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
            )
            sess = AuthSession(proc=proc, started=time.monotonic())
            sess._reader = threading.Thread(
                target=_reader_loop_pipe, args=(sess,), daemon=True
            )
        sess._reader.start()
        _session = sess

    # Wait (outside the lock) for the URL to appear in the captured output.
    deadline = time.monotonic() + URL_TIMEOUT_S
    while time.monotonic() < deadline:
        url = _extract_url(sess.output)
        if url:
            sess.url = url
            return url
        if not sess.alive:
            break  # exited before printing a URL
        time.sleep(0.2)

    raw = _strip_ansi(sess.output).strip()
    if not sess.alive and _looks_logged_in(raw):
        _session_clean()
        raise RuntimeError("agy reports it is already signed in — no sign-in needed.")
    _session_clean()
    tail = raw[-800:] if raw else "(no output)"
    raise RuntimeError(
        "agy did not print a sign-in URL. Raw output:\n" + tail
    )


def _session_clean() -> None:
    """Stop and drop the current session (process already exited or we gave up)."""
    global _session
    with _LOCK:
        sess = _session
        _session = None
    if sess is not None:
        sess.stop()


def submit_code(code: str) -> dict:
    """Paste the authorization code into the waiting ``agy auth login`` and wait
    for it to finish. Returns {ok, message, output}."""
    global _session
    with _LOCK:
        sess = _session
    if not sess or not sess.alive:
        raise RuntimeError("No pending agy sign-in. Click 'Start sign-in' first.")
    line = (code.strip() + "\n").encode("utf-8")
    try:
        sess.write(line)
    except (OSError, BrokenPipeError) as exc:
        _session_clean()
        return {"ok": False, "message": f"could not send the code to agy: {exc}"}
    try:
        sess.proc.wait(timeout=COMPLETE_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        sess.stop()
        _session_clean()
        return {"ok": False, "message": f"agy did not finish within {COMPLETE_TIMEOUT_S:.0f}s."}
    rc = sess.proc.returncode
    raw = _strip_ansi(sess.output).strip()
    _session_clean()
    ok = rc == 0 and not _looks_unauthed(raw)
    if ok:
        log.info("agy sign-in: SUCCESS (rc=0)")
    else:
        log.warning("agy sign-in: FAILED (rc=%d). output=%r", rc, raw[-400:])
    return {
        "ok": ok,
        "message": "Signed in." if ok else f"agy exited {rc}.",
        "output": raw[-1500:],
    }


def _looks_unauthed(text: str) -> bool:
    t = text.lower()
    return any(
        s in t
        for s in ("not authenticated", "sign in", "unauthorized", "invalid_grant", "authentication required")
    ) and "success" not in t and "signed in" not in t and "logged in" not in t


def cancel() -> dict:
    """Kill a pending login (user clicked Cancel or started over)."""
    _session_clean()
    return {"ok": True}
