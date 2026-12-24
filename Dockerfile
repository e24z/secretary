# Secretary's box. Every survey, fill and research session runs in one: this fixed part, plus workspace/ at the version it runs, which is
# added when the box starts (convex/shared/boxes.ts). Built and published to Modal by `npm run image` (src/image.py).
FROM node:22-bookworm

# Chrome on a virtual display, recorded by ffmpeg, seen and driven by the applicant through noVNC.
RUN apt-get update && apt-get install -y --no-install-recommends xvfb x11vnc novnc websockify ffmpeg iproute2 curl wget ca-certificates fonts-liberation fonts-noto fonts-noto-color-emoji git gh jq
RUN wget -q https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb && apt-get install -y ./google-chrome-stable_current_amd64.deb && rm google-chrome-stable_current_amd64.deb
# Chrome and the researcher's code each run as a user of their own; the fixed part, which holds the secrets, as root.
RUN useradd -m chrome && useradd -m agent

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --loglevel=error
COPY convex convex
COPY src src
