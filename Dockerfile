# syntax=docker/dockerfile:1
#
# Single image that serves the built React frontend + the FastAPI backend
# (the backend itself serves the SPA in production — see backend/app/main.py).
#
# Build:  docker compose build      Run:  docker compose up -d
# Full guide: docs/DEPLOY.md

# ---------- Stage 1: build the React frontend ----------
FROM node:20-bookworm-slim AS frontend
WORKDIR /build
# Install deps first for better layer caching.
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
# Build (package.json: "tsc -b && vite build" -> /build/dist).
COPY frontend/ ./
RUN npm run build

# ---------- Stage 2: runtime (Python + ffmpeg + agy + insightface) ----------
FROM python:3.12-slim AS runtime

# ffmpeg (frames/proxies/loudnorm); the agy headless-keyring stack
# (gnome-keyring + D-Bus + libsecret — agy stores its OAuth token in the OS
# keyring, which a container lacks by default); insightface/opencv native deps.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg \
      ca-certificates curl \
      gnome-keyring libsecret-1-0 libsecret-tools dbus dbus-x11 \
      build-essential libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

# Antigravity CLI (agy): the backend shells out to it for Gemini analysis
# (services/gemini.py). The installer drops the binary in ~/.local/bin.
RUN curl -fsSL https://antigravity.google/cli/install.sh | bash
ENV PATH="/root/.local/bin:${PATH}"

WORKDIR /app

# Backend (editable install with dev + faces extras from backend/pyproject.toml).
COPY backend/ /app/backend/
RUN pip install --no-cache-dir -e "/app/backend[dev,faces]"

# Built frontend, at the path main.py expects to find it:
#   backend/app/main.py -> parents[2] = /app -> /app/frontend/dist
COPY --from=frontend /build/dist /app/frontend/dist

# Entrypoint: starts a D-Bus session bus and unlocks the gnome-keyring so the
# agy subprocess (child of uvicorn) can read its OAuth token non-interactively.
COPY entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh

ENV PYTHONUNBUFFERED=1

EXPOSE 8765
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8765"]
