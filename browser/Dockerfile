# SPDX-License-Identifier: AGPL-3.0-only
# Per-agent Chromium browser container with control server (puppeteer-core only).
# Runs as non-root with read-only rootfs and Chromium's own sandbox enabled.
FROM node:24-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium \
      ca-certificates \
      fonts-liberation \
      fonts-dejavu-core \
      fonts-noto-cjk \
      fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json /app/package.json
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY ipfilter.mjs server.mjs /app/

RUN mkdir -p /data/profile /data/downloads /home/browser && \
    chmod 1777 /data/profile /data/downloads /home/browser

ENV HOME=/home/browser \
    CHROMIUM_PATH=/usr/bin/chromium \
    NODE_ENV=production

USER 1000:1000
EXPOSE 9223
CMD ["node", "/app/server.mjs"]
