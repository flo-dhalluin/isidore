#!/bin/bash
# Container entrypoint for the extension-based browser:
# Xvfb -> openbox -> X11 VNC (loopback-only, view-only) -> websockify/noVNC
# -> MCP HTTP front. Firefox itself is started on demand by the MCP server via
# CLAUDEZILLA_AUTOSTART_CMD, so listing tools never launches a browser.
set -euo pipefail

DISPLAY_NUM="${DISPLAY_NUM:-99}"
VNC_PORT="${VNC_PORT:-5900}"
WEBSOCKIFY_PORT="${WEBSOCKIFY_PORT:-6080}"

STATE_DIR="/tmp/browser-ext-${DISPLAY_NUM:-99}"
PROFILE_DIR="${STATE_DIR}/profile"

export DISPLAY=":${DISPLAY_NUM}"
export HOME="${HOME:-/home/ubuntu}"
export CLAUDEZILLA_IPC_DIR="${CLAUDEZILLA_IPC_DIR:-/tmp/browser-ext-${DISPLAY_NUM:-99}/ipc}"
export NOVNC_DIR="${NOVNC_DIR:-/usr/share/novnc}"
export BROWSER_MCP_HOST="${BROWSER_MCP_HOST:-0.0.0.0}"
export BROWSER_MCP_PORT="${BROWSER_MCP_PORT:-8931}"

if [ -z "${CLAUDEZILLA_AUTOSTART_CMD:-}" ]; then
  export CLAUDEZILLA_AUTOSTART_CMD='["/opt/browser-ext/start-browser.sh"]'
fi
if [ -z "${BROWSER_CONTROL_SECRET:-}" ] && [ -n "${BROWSER_CONTROL_SECRET_FILE:-}" ]; then
  if [ -s "${BROWSER_CONTROL_SECRET_FILE}" ]; then
    BROWSER_CONTROL_SECRET="$(tr -d '\r\n' < "${BROWSER_CONTROL_SECRET_FILE}")"
  fi
  if [ -z "${BROWSER_CONTROL_SECRET:-}" ]; then
    mkdir -p "$(dirname "${BROWSER_CONTROL_SECRET_FILE}")"
    # Avoid a downstream `head` in a pipefail pipeline: it can SIGPIPE early.
    BROWSER_CONTROL_SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    (umask 0077; printf '%s\n' "${BROWSER_CONTROL_SECRET}" > "${BROWSER_CONTROL_SECRET_FILE}")
    chmod 0600 "${BROWSER_CONTROL_SECRET_FILE}"
  fi
  export BROWSER_CONTROL_SECRET
fi
if [ -z "${BROWSER_CONTROL_SECRET:-}" ]; then
  # Local/development fallback; compose shares the secret via a volume/file.
  # (Avoid a downstream `head` in a pipefail pipeline: it can SIGPIPE early.)
  export BROWSER_CONTROL_SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
fi

# Per-display writable state so the image can run with a read-only rootfs.
mkdir -p "${STATE_DIR}" "${CLAUDEZILLA_IPC_DIR}"
chmod 700 "${STATE_DIR}" "${CLAUDEZILLA_IPC_DIR}" || true

if [ -d /opt/browser-ext/profile-template ]; then
  mkdir -p "${PROFILE_DIR}"
  cp -R /opt/browser-ext/profile-template/. "${PROFILE_DIR}/"
  chmod -R u+rwX "${PROFILE_DIR}" || true
fi

echo "[entrypoint] starting Xvfb :${DISPLAY_NUM}"
Xvfb ":${DISPLAY_NUM}" -screen 0 1366x900x24 -nolisten tcp &
XVFB_PID=$!

# Wait briefly for the X socket before starting clients.
for _ in $(seq 1 100); do
  if [ -S "/tmp/.X11-unix/X${DISPLAY_NUM}" ]; then break; fi
  if ! kill -0 "${XVFB_PID}" 2>/dev/null; then
    echo "[entrypoint] Xvfb exited early" >&2
    exit 1
  fi
  sleep 0.1
done

openbox &
OPENBOX_PID=$!

# x11vnc is loopback-only and view-only; human interactivity is toggled via
# `x11vnc -R viewonly:0`. Remote access is gated by websockify behind the MCP
# server's BROWSER_CONTROL_SECRET-authenticated /vnc/ws tunnel.
echo "[entrypoint] starting x11vnc on 127.0.0.1:${VNC_PORT} (view-only)"
x11vnc \
  -display ":${DISPLAY_NUM}" \
  -localhost \
  -rfbport "${VNC_PORT}" \
  -nopw \
  -nofilexfer \
  -nosel \
  -viewonly \
  -forever \
  -shared &
X11VNC_PID=$!

echo "[entrypoint] starting websockify/noVNC on 127.0.0.1:${WEBSOCKIFY_PORT}"
websockify \
  --web "${NOVNC_DIR}" \
  "127.0.0.1:${WEBSOCKIFY_PORT}" \
  "127.0.0.1:${VNC_PORT}" &
WEBSOCKIFY_PID=$!

MCP_PID=""
CLEANED_UP=0

cleanup() {
  if [ "${CLEANED_UP}" = "1" ]; then return; fi
  CLEANED_UP=1
  echo "[entrypoint] shutting down"
  # Ask the extension to close Firefox cleanly (SIGTERM corrupts the session
  # store), then wait up to 5s for its process to disappear before tearing
  # down Xvfb/x11vnc.
  timeout 10 node /opt/browser-ext/host/cli.js quitBrowser >/tmp/quit-browser.log 2>&1 || true
  for _ in $(seq 1 50); do
    if ! pgrep -f '(^|/)firefox-esr([[:space:]]|$)' >/dev/null 2>&1; then
      break
    fi
    sleep 0.1
  done
  if [ -n "${MCP_PID}" ]; then kill "${MCP_PID}" 2>/dev/null || true; fi
  kill "${WEBSOCKIFY_PID}" 2>/dev/null || true
  kill "${X11VNC_PID}" 2>/dev/null || true
  kill "${OPENBOX_PID}" 2>/dev/null || true
  kill "${XVFB_PID}" 2>/dev/null || true
  wait 2>/dev/null || true
}

trap 'cleanup; exit 0' SIGTERM SIGINT

echo "[entrypoint] starting browser MCP server on ${BROWSER_MCP_HOST}:${BROWSER_MCP_PORT}"
node /opt/browser-ext/mcp/server.js &
MCP_PID=$!

# Wait for the MCP front-end; if it dies, tear the container down cleanly.
wait "${MCP_PID}" || true
cleanup
