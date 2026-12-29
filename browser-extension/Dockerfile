# syntax=docker/dockerfile:1.7
# Headed Firefox ESR + claudezilla-style extension + MCP HTTP front + noVNC.
# Only the MCP/HTTP endpoint (8931) is exposed; X11/VNC/websockify and the
# native-messaging Unix socket stay on container loopback.
FROM debian:trixie-slim

ENV DEBIAN_FRONTEND=noninteractive

# ca-certificates + Mozilla APT key are kept for Firefox ESR updates from the
# Debian repo (packages.mozilla.org.asc is included for parity/optional use).
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      firefox-esr \
      xvfb \
      openbox \
      x11vnc \
      websockify \
      novnc \
      nodejs \
      zip \
      fonts-dejavu-core \
      fonts-liberation \
      fonts-noto-core \
      fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

# Ensure `node` is on PATH (some distros only install /usr/bin/nodejs).
RUN if ! command -v node >/dev/null 2>&1 && command -v nodejs >/dev/null 2>&1; then \
      ln -sf "$(command -v nodejs)" /usr/local/bin/node; \
    fi \
    && node --version

RUN useradd --create-home --uid 1000 --shell /bin/bash ubuntu \
    && mkdir -p /shared \
    && chown ubuntu:ubuntu /shared

WORKDIR /opt/browser-ext

COPY --chmod=0644 packages.mozilla.org.asc /opt/browser-ext/packages.mozilla.org.asc
COPY --chmod=0644 package.json /opt/browser-ext/package.json
COPY mcp /opt/browser-ext/mcp
COPY host /opt/browser-ext/host
COPY extension /opt/browser-ext/extension
COPY --chmod=0644 firefox-user.js /opt/browser-ext/firefox-user.js
COPY --chmod=0644 firefox-policies.json /opt/browser-ext/firefox-policies.json
COPY --chmod=0644 native-host.json /opt/browser-ext/native-host.json
COPY --chmod=0755 entrypoint.sh /opt/browser-ext/entrypoint.sh

# Package the extension as a sideloadable XPI.
RUN cd /opt/browser-ext/extension \
    && zip -qr "/opt/browser-ext/claudezilla@boot.industries.xpi" . \
    && cd /opt/browser-ext \
    && chmod 0644 "/opt/browser-ext/claudezilla@boot.industries.xpi" \
    && chmod 0755 /opt/browser-ext/host/index.js /opt/browser-ext/host/cli.js

# Launch script used by CLAUDEZILLA_AUTOSTART_CMD. It starts headed Firefox
# with the dedicated profile and sets CLAUDEZILLA_ALLOW_QUIT=1 only in the
# browser process environment (inherited by the native messaging host).
RUN cat > /opt/browser-ext/start-browser.sh <<'EOF'
#!/bin/bash
set -euo pipefail
export DISPLAY="${DISPLAY:-:${DISPLAY_NUM:-99}}"
export HOME="${HOME:-/home/ubuntu}"
export CLAUDEZILLA_ALLOW_QUIT=1
STATE_DIR="/tmp/browser-ext-${DISPLAY_NUM:-99}"
PROFILE_DIR="${STATE_DIR}/profile"
if [ ! -f "${PROFILE_DIR}/user.js" ] && [ -d /opt/browser-ext/profile-template ]; then
  mkdir -p "${PROFILE_DIR}"
  cp -R /opt/browser-ext/profile-template/. "${PROFILE_DIR}/"
fi
exec /usr/bin/firefox-esr \
  --no-remote \
  --profile "${PROFILE_DIR}" \
  --width 1366 \
  --height 900
EOF
RUN chmod 0755 /opt/browser-ext/start-browser.sh

# Native messaging manifest (system-wide; readable by Firefox ESR).
RUN mkdir -p /usr/lib/mozilla/native-messaging-hosts \
    && cp /opt/browser-ext/native-host.json /usr/lib/mozilla/native-messaging-hosts/claudezilla.json \
    && chmod 0644 /usr/lib/mozilla/native-messaging-hosts/claudezilla.json

# Firefox policies (required-extension install + no update/telemetry prompts).
RUN mkdir -p /etc/firefox/policies /etc/firefox-esr/policies \
    && cp /opt/browser-ext/firefox-policies.json /etc/firefox/policies/policies.json \
    && cp /opt/browser-ext/firefox-policies.json /etc/firefox-esr/policies/policies.json \
    && chmod 0644 /etc/firefox/policies/policies.json /etc/firefox-esr/policies/policies.json

# Dedicated browser profile template (copied to /tmp/browser-ext-<display>
# by entrypoint.sh so Firefox runs cleanly on a read-only rootfs).
RUN mkdir -p /opt/browser-ext/profile-template/extensions \
    && cp /opt/browser-ext/firefox-user.js /opt/browser-ext/profile-template/user.js \
    && cp "/opt/browser-ext/claudezilla@boot.industries.xpi" \
         "/opt/browser-ext/profile-template/extensions/claudezilla@boot.industries.xpi" \
    && chmod -R a+rX /opt/browser-ext/profile-template \
    && mkdir -p /home/ubuntu/.mozilla/firefox/claudezilla/extensions \
    && cp /opt/browser-ext/firefox-user.js /home/ubuntu/.mozilla/firefox/claudezilla/user.js \
    && cp "/opt/browser-ext/claudezilla@boot.industries.xpi" \
         "/home/ubuntu/.mozilla/firefox/claudezilla/extensions/claudezilla@boot.industries.xpi" \
    && printf '[General]\nStartWithLastProfile=1\n\n[Profile0]\nName=claudezilla\nIsRelative=0\nPath=/home/ubuntu/.mozilla/firefox/claudezilla\nDefault=1\n' \
         > /home/ubuntu/.mozilla/firefox/profiles.ini \
    && chown -R ubuntu:ubuntu /home/ubuntu/.mozilla \
    && chmod 0700 /home/ubuntu/.mozilla

ENV HOME=/home/ubuntu \
    DISPLAY=:99 \
    DISPLAY_NUM=99 \
    VNC_PORT=5900 \
    WEBSOCKIFY_PORT=6080 \
    NOVNC_DIR=/usr/share/novnc \
    BROWSER_MCP_HOST=0.0.0.0 \
    BROWSER_MCP_PORT=8931 \
    CLAUDEZILLA_IPC_DIR=/tmp/browser-ext-99/ipc

EXPOSE 8931

USER ubuntu
ENTRYPOINT ["/opt/browser-ext/entrypoint.sh"]
