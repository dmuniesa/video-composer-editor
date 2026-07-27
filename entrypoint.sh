#!/usr/bin/env bash
# Container entrypoint: bring up the credential store agy needs before uvicorn.
#
# agy stores its Google OAuth token in the OS keyring via the FreeDesktop Secret
# Service (gnome-keyring). On a headless container there is no session bus and no
# unlocked keyring by default, so every agy call would re-prompt for auth (the
# headless keyring problem — agy issues #57 / #53). This script starts a D-Bus
# session bus and unlocks the login keyring so the agy subprocess the backend
# spawns (services/gemini.py) can read the stored token non-interactively.
#
# KEYRING_PASSWORD must match the password set during the one-time `agy` login
# (see docs/DEPLOY.md). When it is unset or empty the keyring stays locked, agy
# will re-prompt, and the app falls back to the OpenAI provider if configured.
set -e

# 1) Session bus. agy/libsecret reach the keyring over D-Bus.
if [ -z "$DBUS_SESSION_BUS_ADDRESS" ]; then
  eval "$(dbus-launch --sh-syntax)"
fi
export DBUS_SESSION_BUS_ADDRESS DBUS_SESSION_BUS_PID DBUS_SESSION_BUS_WINDOW_ID 2>/dev/null || true

# 2) Start the secrets component and unlock the login keyring.
if [ -n "$KEYRING_PASSWORD" ]; then
  gnome-keyring-daemon --start --components=secrets >/dev/null 2>&1 || true
  printf '%s' "$KEYRING_PASSWORD" | gnome-keyring-daemon --unlock >/dev/null 2>&1 || true
fi

# 3) Hand off to the image CMD (uvicorn ...).
exec "$@"
