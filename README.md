# Himari

Himari is a free manga, manhwa, and webtoon translator. Paste a chapter link or
drop page images, and every speech bubble is detected, OCR'd, translated, and
typeset back into the artwork at the original lettering size.

## Features

- Automatic bubble and narration-box detection, including paired/double bubbles
- OCR for Japanese, Korean, Chinese, and English pages
- Multi-provider translation with automatic failover (no API key required)
- In-bubble typesetting that honors the original font size, line height, weight,
  bubble color, and writing direction
- Page 1 is dispatched first, then more pages translate concurrently
  (`VITE_PAGE_CONCURRENCY`, default 4); chapter order is preserved and all pages
  benefit from the parallel pipeline
- Live per-page and whole-chapter time estimates, derived from the reader's own
  completion times and queue position; the estimate area updates without
  re-rendering the reading canvas
- Fair per-reader scheduling: one large chapter cannot starve other readers, and
  overload is handled with a bounded queue plus `503`/`Retry-After` backpressure
- Page-result cache and in-flight coalescing, so identical pages requested by
  many readers share one OCR run instead of duplicating CPU work
- Configurable OCR pools (`HIMARI_OCR_WORKERS`, `HIMARI_MAX_OCR_LANGS`) with a
  warm second worker on 4+ core machines, plus a low-memory preset for 512 MB
  hosts
- Chapter language hints from MangaDex, MangaFire, and HTML pages skip
  multilingual OCR probing; if the chapter is already in the target language,
  the original pages are shown instantly without OCR or translation
- Free-form bubble editor (text, position, erase padding, font family, size)
- PNG export that matches the on-screen reader
- Chapter URL extraction, lazy-image handling, site-specific adapters, and
  hotlink-safe image proxying
- MangaDex support through its public API and MangaFire support through its
  signed/encrypted reader API, including chapters that a plain HTML fetch cannot
  see
- Per-page retry, automatic retry/backoff on transient overload, and clear
  warnings for any bubble that could not be translated

## Supported chapters

- **Traditional HTML readers** such as AsuraScans work through the generic
  extractor, including lazy-loaded images and embedded page JSON.
- **MangaDex** chapter links use the public MangaDex API. Title links are rejected
  because they do not identify one chapter.
- **MangaFire** chapter and volume links use the site's signed `/api/v2` API. A
  Chromium-based browser (Edge or Chrome) is launched only when the API keys need
  to be harvested; afterward the keys are cached and chapter/page traffic stays in
  Node. Set `MANGAFIRE_BROWSER=0` to disable this adapter.
- Sites that render pages into a canvas, require a CAPTCHA/login, or enforce DRM
  cannot be read by an HTTP extractor. Those must be uploaded as images instead.

## Requirements

- Node.js 20 or newer
- Internet access on first run so Tesseract can download its OCR language data
- MangaFire support needs Edge/Chromium installed. The Docker image installs
  Chromium automatically. On Windows, Edge is detected automatically.

## Run locally

```bash
npm install
npm run dev
```

Open http://localhost:3000.

No `.env` file or API key is required. The translation pipeline uses public,
keyless translation endpoints with validation and automatic fallback.

## Production build

```bash
npm run build
npm start
```

The production server serves the built site from `dist/` on port `3000`.

A container build is also included:

```bash
docker build -t himari .
docker run --rm -p 3000:3000 \
  --shm-size=512m \
  -v himari-tessdata:/data/tessdata \
  -e TRUST_PROXY=1 \
  himari
```

Set `TRUST_PROXY` to the number of proxy hops (usually `1`) when running behind
nginx, Caddy, Cloudflare, or a cloud load balancer so per-reader fairness and
logs see the real client address.

The container includes Chromium for MangaFire. Give the container enough shared
memory (for example `--shm-size=512m`) when translating many pages concurrently.

## Deploying the frontend on Vercel

Vercel is a good host for the **static frontend**, but it cannot run this
Express/OCR server as-is. The API needs a long-running container because it
uses Tesseract workers, a fair in-memory queue, Chromium for MangaFire, long
page jobs, and request bodies up to 40 MB. Vercel Functions have much smaller
request limits, short execution limits, and no persistent Chromium process.
Deploy the frontend to Vercel and the API to a container host such as Fly.io,
Render, Railway, or Koyeb.

### 1. Deploy the API first

Deploy the repository as a Docker web service using the included `Dockerfile`.
Use at least 1 GB of RAM (2 GB if MangaFire and multiple OCR workers are active),
and expose port `3000` with health check `/api/health`.

Set these backend environment variables:

```bash
TRUST_PROXY=1
HIMARI_PREWARM=1
CORS_ORIGINS=https://your-app.vercel.app
TESS_CACHE_DIR=/data/tessdata
```

Mount a persistent volume at `/data` so Tesseract language packs are not
downloaded again after every restart. `MANGAFIRE_BROWSER=/usr/bin/chromium` is
already set by the Docker image.

#### Free-tier / 512 MB preset

A single 0.1 CPU, 512 MB web service works, but OCR and translation are slow
(roughly 30–60 seconds per page once warm). Use this preset to stay inside the
memory cap and avoid queue-wait timeouts:

```bash
TRUST_PROXY=1
HIMARI_PREWARM=0
HIMARI_OCR_WORKERS=1
HIMARI_MAX_OCR_LANGS=1
MAX_TRANSLATE_CONCURRENCY=1
CORS_ORIGINS=https://your-app.vercel.app
TESS_CACHE_DIR=/data/tessdata
```

On the frontend, set `VITE_PAGE_CONCURRENCY=1`. One page in flight matches the
single server worker; sending more only makes pages wait in the queue. Chapters
whose language already matches the target render instantly, so the slow path is
only used when translation is actually needed.

Free services usually cannot mount a persistent disk. Tesseract language data
is then re-downloaded after a cold start, which is one reason the first page is
slower. A paid 0.5–1 CPU instance with 1 GB of RAM removes most of this limit;
raise `MAX_TRANSLATE_CONCURRENCY` and `VITE_PAGE_CONCURRENCY` together when you
do. The free tier may also sleep after 15 minutes idle; the boot screen below
wakes it automatically. You can use an uptime monitor to GET `/api/health`
every 5–10 minutes to keep one instance warm. Do not use `/api/ready` for the
platform's liveness check; it intentionally returns `503` while OCR workers are
warming up.

### 2. Import the repository into Vercel

Use the Vercel dashboard:

- **Framework preset:** Vite
- **Root directory:** repository root
- **Build command:** `npm run build:web`
- **Output directory:** `dist`
- **Install command:** `npm ci`

The included `vercel.json` already sets these values. Add these Vercel
environment variables before deploying:

```bash
VITE_API_BASE_URL=https://your-api.example.com
VITE_SERVER_WAKE_ESTIMATE_SECONDS=45
VITE_SERVER_WARMUP_ESTIMATE_SECONDS=18
VITE_PAGE_CONCURRENCY=1
```

- `VITE_API_BASE_URL` must be the HTTPS backend origin, with **no trailing
  slash**. Leave it empty only when the API and frontend share one origin.
- The estimate values are defaults for the boot screen. Set them to your host's
  typical numbers. The browser learns its own recent boot times after the first
  successful start, and you can tune the defaults later.
- `VITE_PAGE_CONCURRENCY` is the number of pages this browser requests at once.
  Keep it at or below the backend's `MAX_TRANSLATE_CONCURRENCY`. Use `1` on a
  single free-tier instance and raise it for a larger server.
- Vite embeds these values at build time, so redeploy after changing them.
- On the backend, `CORS_ORIGINS` must include the exact Vercel production
  domain. Add `https://*.vercel.app` if you also need preview deployments.
  Keep the production-only allowlist if you do not use preview URLs.

With Vercel CLI:

```bash
npm i -g vercel
vercel link
vercel env add VITE_API_BASE_URL production
vercel --prod
```

### 3. What the user sees while the API boots

The frontend opens immediately from Vercel's CDN. At the same time it sends the
first `/api/ready` request, which also wakes a sleeping free-tier backend. If
the API is not ready yet:

- A themed **"Waking the translation server"** card appears above the reader.
- It shows the current stage (`CONNECTING`, `WAKING SERVER`, `PREPARING OCR`),
  an estimated wait, and a progress bar.
- The chapter-link Load button and file drop zone stay disabled until the API
  is ready, so users cannot start a request that will fail.
- Polling continues automatically (with a **Try now** button), then the card
  disappears and the normal reader becomes available.
- If the frontend was built without `VITE_API_BASE_URL`, the card eventually
  shows a setup hint instead of polling forever.

If the API is reachable but still warming OCR, the page is allowed only after
`warmingUp` becomes `false`. If the queue is temporarily full, the reader is
allowed and the normal retry/backoff behavior handles it.

### 4. Verify the split deployment

From any terminal, check that CORS is configured:

```bash
curl -i -H "Origin: https://your-app.vercel.app" \
  https://your-api.example.com/api/ready
```

The response must include `Access-Control-Allow-Origin` for that origin. Then
open the Vercel URL, confirm the boot card disappears, load a chapter, and check
that translated page images render (the PNG exporter also needs the CORS header
on `/api/proxy-image`).

## Scaling to many readers

A single process deliberately bounds concurrent OCR work so it stays healthy
instead of thrashing. To handle thousands of readers, run several instances
behind a load balancer:

- Use `/api/ready` for readiness checks. It returns `503` while OCR workers are
  warming up and when the bounded translation queue is full, so the load
  balancer can route to another replica.
- Use `/api/health` for liveness checks. It reports `warmingUp` during startup
  and always keeps the process alive for the load balancer.
- Use `/api/metrics` for queue depth, active pages, cache hit rate, OCR worker
  state, provider concurrency, and memory. Set `METRICS_TOKEN` to require
  `Authorization: Bearer <token>`.
- Sticky sessions are not required. The API is stateless; each replica has its
  own in-memory page cache.
- Size each replica for 2–4 pages of concurrency and roughly 0.7–1.2 GB of RSS
  once the OCR language workers are warm. OCR is CPU-bound; add replicas before
  raising concurrency past 4 on one process.
- Every replica performs at most `MAX_ACTIVE_PROVIDER_REQUESTS` outbound
  translation calls. Public keyless endpoints rate-limit by IP; for very large
  deployments, point the provider layer at a paid/self-hosted translation API
  or spread egress across multiple hosts.
- Keep Tesseract data on a shared or persistent volume (`TESS_CACHE_DIR`) to
  avoid re-downloading language data on every restart.

An nginx-style upstream only needs normal round-robin routing and a long enough
read timeout for a queued page:

```nginx
upstream himari {
    server 10.0.0.11:3000;
    server 10.0.0.12:3000;
    server 10.0.0.13:3000;
}

location / {
    proxy_pass http://himari;
    proxy_http_version 1.1;
    proxy_read_timeout 240s;
}
```

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `MAX_REQUEST_BODY` | `40mb` | JSON request body limit |
| `MAX_TRANSLATE_CONCURRENCY` | CPU-derived, 2–4 | Simultaneous page pipelines per server process; set `1` on a 0.1 CPU free instance |
| `MAX_TRANSLATE_QUEUE` | `200` | Bounded page queue per process; excess requests get `503` + `Retry-After` |
| `MAX_QUEUE_PER_CLIENT` | `16` | Maximum queued pages for one browser tab |
| `TRANSLATE_QUEUE_WAIT_MS` | `45000` | How long a page may wait in the queue before a retryable `503` |
| `TRANSLATE_JOB_TIMEOUT_MS` | `150000` | Hard limit for one page pipeline |
| `MAX_INFLIGHT_TRANSLATE_REQUESTS` | queue + 8× concurrency | Cap on buffered translation request bodies |
| `MAX_ACTIVE_PROVIDER_REQUESTS` | `24` | Outbound translation calls allowed at once |
| `PAGE_CACHE_ENTRIES` | `1500` | Successfully translated pages cached per process |
| `PAGE_CACHE_TTL_MS` | `21600000` (6 h) | Page cache lifetime |
| `TRUST_PROXY` | unset | Proxy hop count or Express trust-proxy value when behind a load balancer |
| `CORS_ORIGINS` | unset | Comma-separated frontend origins allowed to call a separately hosted API; supports `*` wildcards |
| `METRICS_TOKEN` | unset | Bearer token protecting `/api/metrics` |
| `TESS_CACHE_DIR` | OS temp dir | Where Tesseract stores trained language data |
| `HIMARI_OCR_WORKERS` | `2` on 4+ cores | OCR workers per language (1–2); use `1` on 512 MB |
| `HIMARI_MAX_OCR_LANGS` | CPU-derived, up to 4 | Maximum resident OCR language models; use `1` on 512 MB |
| `HIMARI_PREWARM` | on | Set to `0` to skip background OCR worker warm-up at startup |
| `HIMARI_KEEP_BROWSER` | unset | Set to `1` to keep the MangaFire Chromium helper warm for about five idle minutes; by default it closes right after key harvesting |
| `MANGAFIRE_BROWSER` | auto-detected | Edge/Chromium executable for the MangaFire adapter; `0` disables MangaFire |
| `MANGAFIRE_HEADLESS` | `1` | Set to `0` to run the MangaFire helper with a visible browser window |
| `HIMARI_DEBUG` | unset | Set to `1` for page timings and OCR geometry logs; dialogue text is not logged |
| `HIMARI_TRANSLATE_DEBUG` | unset | Set to `1` for translation-provider status logs; dialogue text is not logged |
| `VITE_PAGE_CONCURRENCY` | `4` | Build-time frontend page workers per chapter; use `1` with one free backend |
| `HIMARI_ALLOW_PRIVATE_NETWORK` | unset | Set to `1` only for local development to allow private-network image URLs |

## Notes

- Remote chapter/image URLs are validated to block SSRF against private networks.
- MangaDex API requests identify the app with a descriptive user agent and are
  cached briefly per chapter. MangaFire's browser helper now closes immediately
  after harvesting its keys, keeping Chromium out of the RSS budget on small
  hosts. Set `HIMARI_KEEP_BROWSER=1` to keep it warm for about five idle minutes
  instead, then relaunch it only when its keys need refreshing.
- Browser uploads are compressed once before OCR, which keeps large pages under
  the request-body limit while the full-resolution image stays in the reader.
- If a page cannot be translated, the original artwork is kept visible and a
  Retry action is shown instead of leaving an erased bubble.
- Only pages where every bubble translated successfully enter the page cache;
  a retry can recover from a temporary provider cooldown.
- A page that is already being processed is shared by identical concurrent
  requests, so popular pages do not trigger duplicate OCR jobs.
