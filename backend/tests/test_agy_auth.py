"""Tests for the in-app agy OAuth sign-in driver (services/agy_auth.py).

Substitutes both agy commands with fakes:
  AGY_LOGIN_CMD -> tests/fake_agy_login.py  (the device-code login flow)
  AGY_CMD       -> tests/fake_agy.py        (answers `-p` prompts; makes
                                              installed() True and probe() work)

On Linux these run under a pseudo-TTY (the production/container path); on
Windows there is no `pty` module so they run over plain pipes — the same logic,
minus the TTY wrapper. The URL-extraction cases below are pure-function tests
that run identically everywhere."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

TESTS_DIR = Path(__file__).resolve().parent


@pytest.fixture
def agy(monkeypatch):
    # Paths as POSIX: agy_command()/_login_command() parse the env with
    # shlex.split (POSIX mode), which eats backslashes (see agy-cli-quirks note).
    py = Path(sys.executable).as_posix()
    login = (TESTS_DIR / "fake_agy_login.py").as_posix()
    prompt = (TESTS_DIR / "fake_agy.py").as_posix()
    monkeypatch.setenv("AGY_LOGIN_CMD", f"{py} {login}")
    monkeypatch.setenv("AGY_CMD", f"{py} {prompt} -p")
    from app.services import agy_auth

    agy_auth.cancel()  # clean slate
    yield agy_auth
    agy_auth.cancel()


def test_extract_url_plain(agy):
    assert agy._extract_url("Open https://example.com/auth to continue.") == "https://example.com/auth"


def test_extract_url_wrapped(agy):
    # agy hard-wraps long URLs (issue #43): a bare newline mid-URL must be joined.
    out = "Visit https://oauth.example.device/usercode?code=AB\nCDEF1234 here."
    assert agy._extract_url(out) == "https://oauth.example.device/usercode?code=ABCDEF1234"


def test_extract_url_stops_at_prose(agy):
    # A space before the next word means prose, not a wrap — must NOT consume it.
    out = "Go to https://oauth.example.device/auth to sign in."
    assert agy._extract_url(out) == "https://oauth.example.device/auth"


def test_extract_url_strips_ansi(agy):
    out = "\x1b[1mVisit \x1b[0mhttps://example.com/x"
    assert agy._extract_url(out) == "https://example.com/x"


def test_extract_url_none(agy):
    assert agy._extract_url("no link here") is None


def test_installed_with_fake(agy):
    assert agy.installed() is True


def test_start_returns_url(agy):
    try:
        url = agy.start()
        assert url == "https://oauth.example.device/usercode?code=ABC123"
    finally:
        agy.cancel()


def test_complete_success(agy):
    try:
        agy.start()
        res = agy.submit_code("GOODCODE")
        assert res["ok"] is True
    finally:
        agy.cancel()


def test_complete_wrong_code(agy):
    try:
        agy.start()
        res = agy.submit_code("NOPE")
        assert res["ok"] is False
    finally:
        agy.cancel()


def test_complete_without_start(agy):
    with pytest.raises(RuntimeError, match="No pending"):
        agy.submit_code("GOODCODE")


def test_probe_authenticated(agy):
    # AGY_CMD -> fake_agy.py, which always answers a prompt -> authenticated.
    res = agy.probe()
    assert res["authenticated"] is True


def test_status_pending(agy):
    assert agy.status()["pending"] is False
    try:
        agy.start()
        assert agy.status()["pending"] is True
        assert agy.status()["url"] == "https://oauth.example.device/usercode?code=ABC123"
    finally:
        agy.cancel()
    assert agy.status()["pending"] is False
