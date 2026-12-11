# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist

# MangaFire's reader API is signed and encrypted. A real Chromium is used only
# to harvest its rotating API keys; chapter/page requests stay in plain Node.
RUN apt-get update \
  && apt-get install -y --no-install-recommends chromium ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ENV MANGAFIRE_BROWSER=/usr/bin/chromium
ENV MANGAFIRE_HEADLESS=1

# Tesseract downloads traineddata at runtime. Keep it on a writable path so it
# can be cached across restarts with a volume.
RUN mkdir -p /data/tessdata && chown -R node:node /data
ENV TESS_CACHE_DIR=/data/tessdata

USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/server.cjs"]
