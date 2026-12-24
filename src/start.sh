#!/bin/bash
# Entry point of every sandbox: a virtual display, Chrome on it, the live view if asked for, then its program:
# the runner (a survey or a fill) or a research session.
set -e
export DISPLAY=:99 WORK=/work CDP_URL=http://127.0.0.1:9222 AGENT_USER=agent
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp -ac &
mkdir -p /work && chown agent /work
sleep 1
runuser -u chrome -- google-chrome --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 \
  --user-data-dir=/tmp/chrome --no-first-run --no-default-browser-check --disable-dev-shm-usage \
  --window-position=0,0 --window-size=1280,800 about:blank >/dev/null 2>&1 &
if [ -n "$VNC_PASSWORD" ]; then
  x11vnc -display :99 -forever -shared -rfbport 5900 -passwd "$VNC_PASSWORD" -quiet -bg
  websockify --web /usr/share/novnc 6080 localhost:5900 >/dev/null 2>&1 &
fi
until curl -sf $CDP_URL/json/version >/dev/null; do sleep 0.3; done
cd /app && exec node --import tsx "src/$PROGRAM.ts"
