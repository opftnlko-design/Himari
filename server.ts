import express, { NextFunction, Request, Response } from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createServer as createViteServer } from "vite";
import dotenv from "dotenv";
import {
  translateMangaPageFree,
  shutdownTranslator,
  prewarmTranslator,
  getTranslatorStats,
  type TranslationPipelineResult,
} from "./server/mangaTranslator";
import {
  FairQueue,
  QueueAbortedError,
  QueueBusyError,
  QueueTimeoutError,
} from "./server/fairQueue";
import { LruTtlCache } from "./server/lruCache";
import {
  assertPublicHttpUrl,
  fetchPublicBuffer,
  PublicFetchError,
} from "./server/safeFetch";
import {
  extractSiteChapter,
  shutdownSiteAdapters,
} from "./server/siteAdapters";

dotenv.config();

const app = express();
const PORT = Number.parseInt(process.env.PORT || "3000", 10) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
// `npm start` executes the bundled dist/server.cjs, so treat that as the
// production runtime even when NODE_ENV was not exported by the shell.
const IS_PRODUCTION =
  process.env.NODE_ENV === "production" ||
  /(?:^|[\\/])server\.cjs$/i.test(process.argv[1] || "");
// 40 MB is plenty for compressed manga pages (the client targets <2 MB) while
// preventing a burst of queued uploads from exhausting memory.
const BODY_LIMIT = process.env.MAX_REQUEST_BODY || "40mb";
const MAX_IMAGE_BYTES = 28 * 1024 * 1024;
const MAX_HTML_BYTES = 8 * 1024 * 1024;
const MAX_EXTRACTED_PAGES = 500;
const CPU_COUNT = os.availableParallelism?.() ?? os.cpus().length;
const DEFAULT_TRANSLATE_CONCURRENCY = Math.max(
  2,
  Math.min(4, Math.floor(CPU_COUNT / 2))
);
const MAX_TRANSLATE_CONCURRENCY = Math.max(
  1,
  Number.parseInt(
    process.env.MAX_TRANSLATE_CONCURRENCY || String(DEFAULT_TRANSLATE_CONCURRENCY),
    10
  ) || DEFAULT_TRANSLATE_CONCURRENCY
);
const MAX_TRANSLATE_QUEUE = Math.max(
  MAX_TRANSLATE_CONCURRENCY,
  Number.parseInt(process.env.MAX_TRANSLATE_QUEUE || "200", 10) || 200
);
const MAX_QUEUE_PER_CLIENT = Math.max(
  MAX_TRANSLATE_CONCURRENCY,
  Number.parseInt(process.env.MAX_QUEUE_PER_CLIENT || "16", 10) || 16
);
const TRANSLATE_QUEUE_WAIT_MS = Math.max(
  5000,
  Number.parseInt(process.env.TRANSLATE_QUEUE_WAIT_MS || "45000", 10) || 45000
);
const TRANSLATE_JOB_TIMEOUT_MS = Math.max(
  30000,
  Number.parseInt(process.env.TRANSLATE_JOB_TIMEOUT_MS || "150000", 10) || 150000
);
const PAGE_CACHE_ENTRIES = Math.max(
  0,
  Number.parseInt(process.env.PAGE_CACHE_ENTRIES || "1500", 10) || 1500
);
const PAGE_CACHE_TTL_MS = Math.max(
  60_000,
  Number.parseInt(process.env.PAGE_CACHE_TTL_MS || String(6 * 60 * 60 * 1000), 10) ||
    6 * 60 * 60 * 1000
);
const METRICS_TOKEN = process.env.METRICS_TOKEN || "";

const translationQueue = new FairQueue({
  concurrency: MAX_TRANSLATE_CONCURRENCY,
  maxQueue: MAX_TRANSLATE_QUEUE,
  maxPerClient: MAX_QUEUE_PER_CLIENT,
  queueWaitTimeoutMs: TRANSLATE_QUEUE_WAIT_MS,
  jobTimeoutMs: TRANSLATE_JOB_TIMEOUT_MS,
});
const pageCache = new LruTtlCache<TranslationPipelineResult>(
  PAGE_CACHE_ENTRIES,
  PAGE_CACHE_TTL_MS
);
const pageInFlight = new Map<string, Promise<TranslationPipelineResult>>();

app.disable("x-powered-by");
const TRUST_PROXY = process.env.TRUST_PROXY;
if (TRUST_PROXY) {
  if (/^\d+$/.test(TRUST_PROXY)) app.set("trust proxy", Number(TRUST_PROXY));
  else if (/^(?:true|yes)$/i.test(TRUST_PROXY)) app.set("trust proxy", true);
  else app.set("trust proxy", TRUST_PROXY);
}

// The static frontend can live on Vercel while the API runs on a container
// host. Keep that split deployment workable without opening the API to every
// website: CORS_ORIGINS is a comma-separated allowlist, and `*` wildcards are
// supported for Vercel preview domains (for example https://*.vercel.app).
const CORS_ORIGINS = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

function corsOriginAllowed(origin: string): boolean {
  return CORS_ORIGINS.some((allowed) => {
    if (allowed === "*") return true;
    if (!allowed.includes("*")) return allowed === origin;
    const pattern = allowed.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${pattern}$`).test(origin);
  });
}

app.use((req, res, next) => {
  const origin = req.get("origin");
  const allowed = Boolean(origin && CORS_ORIGINS.length > 0 && corsOriginAllowed(origin));
  if (allowed && origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.vary("Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      req.get("access-control-request-headers") ||
        "Content-Type, X-Himari-Client, X-Himari-Priority"
    );
    res.setHeader(
      "Access-Control-Expose-Headers",
      "Retry-After, X-Himari-Cache"
    );
    res.setHeader("Access-Control-Max-Age", "86400");
  }

  if (req.method === "OPTIONS" && origin) {
    return allowed ? res.status(204).end() : res.status(403).end();
  }
  next();
});

// Basic hardening for every response.
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});

// Cap the number of large translation bodies buffered at once. The route-level
// fair queue still decides execution order; this only protects memory before
// Express has parsed the JSON body (cache hits clear their slot immediately).
let activeTranslateRequests = 0;
const configuredInflightRequests = Number.parseInt(
  process.env.MAX_INFLIGHT_TRANSLATE_REQUESTS || "",
  10
);
const MAX_INFLIGHT_TRANSLATE_REQUESTS =
  Number.isFinite(configuredInflightRequests) && configuredInflightRequests > 0
    ? configuredInflightRequests
    : MAX_TRANSLATE_QUEUE + MAX_TRANSLATE_CONCURRENCY * 8;
let rejectedTranslateRequests = 0;
// Readiness stays false until the background OCR warm-up has finished, so a
// load balancer does not send the first cold chapter to a newly started pod.
let warmupComplete = process.env.HIMARI_PREWARM === "0";
app.use("/api/translate", (req, res, next) => {
  if (req.method !== "POST") return next();
  if (activeTranslateRequests >= MAX_INFLIGHT_TRANSLATE_REQUESTS) {
    rejectedTranslateRequests++;
    res.setHeader("Retry-After", "2");
    return res.status(503).json({
      error: "The translation service is at capacity. Please retry in a few seconds.",
      retryAfterMs: 2000,
      queue: translationQueue.snapshot(),
    });
  }

  activeTranslateRequests++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeTranslateRequests = Math.max(0, activeTranslateRequests - 1);
  };
  res.once("finish", release);
  res.once("close", release);
  next();
});

// JSON limit is intentionally generous for compressed manga pages.
app.use(express.json({ limit: BODY_LIMIT }));
app.use(express.urlencoded({ limit: BODY_LIMIT, extended: true }));

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function sendApiError(res: Response, error: unknown, fallback: string) {
  if (res.writableEnded || res.destroyed || res.headersSent) return;

  if (error instanceof QueueTimeoutError || error instanceof QueueBusyError) {
    const retryAfterMs = error.retryAfterMs;
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    res.status(503).json({
      error: error.message,
      retryAfterMs,
      queue: translationQueue.snapshot(),
    });
    return;
  }
  if (error instanceof QueueAbortedError || (error instanceof Error && error.name === "AbortError")) {
    res.status(499).json({ error: "Translation cancelled." });
    return;
  }
  if (error instanceof PublicFetchError) {
    const status = error.status && error.status >= 400 && error.status < 600 ? error.status : 502;
    res.status(status).json({ error: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : fallback;
  const status = /too large|entity too large|payload/i.test(message) ? 413 : 500;
  res.status(status).json({ error: message || fallback });
}

function makePageCacheKey(
  imageSource: string,
  sourceLanguage: string,
  targetLanguage: string
): string {
  const digest = createHash("sha256").update(imageSource).digest("hex");
  return `${digest}:${sourceLanguage.trim().toLowerCase()}:${targetLanguage
    .trim()
    .toLowerCase()}`;
}

function requestClientId(req: Request): string {
  const supplied = req.get("x-himari-client");
  if (supplied) return supplied.slice(0, 120);
  return `ip:${req.ip || "unknown"}`;
}

function requestPriority(req: Request): number {
  const supplied = req.get("x-himari-priority");
  const value = supplied ? Number.parseInt(supplied, 10) : 0;
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(value, 1_000_000);
}

/** Stops waiting for a shared page result when this particular client leaves. */
function waitForWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new QueueAbortedError());
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(new QueueAbortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/\\u002f/gi, "/")
    .replace(/\\u0026/gi, "&")
    .replace(/\\\//g, "/")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      try {
        return String.fromCodePoint(Number.parseInt(hex, 16));
      } catch {
        return "";
      }
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      try {
        return String.fromCodePoint(Number.parseInt(dec, 10));
      } catch {
        return "";
      }
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&");
}

function stripTags(input: string): string {
  return decodeHtmlEntities(input.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
}

function isBadAsset(url: string): boolean {
  const lower = url.toLowerCase();
  if (!/^https?:/i.test(lower)) return true;
  if (
    /(?:^|[\/_.-])(logo|favicon|avatar|sprite|spacer|pixel|loading|loader|spinner|advert|adserver|analytics|tracking|ads?|banner|icon|button|emoji)(?:[\/_.-]|$)/i.test(
      lower
    )
  ) {
    return true;
  }
  return /(?:google-analytics|googletagmanager|facebook\.com|twitter\.com|instagram\.com|discord\.(?:gg|com)|gravatar|doubleclick|adservice|scorecardresearch|hotjar|segment\.io|cdn-cgi\/images)/i.test(
    lower
  );
}

function normalizeCandidateImage(
  raw: string | null | undefined,
  baseUrl: string,
  allowData = false
): string | null {
  if (typeof raw !== "string") return null;
  const value = decodeHtmlEntities(raw).trim().replace(/^['"]|['"]$/g, "");
  if (!value) return null;
  if (allowData && value.startsWith("data:image/")) return value;
  if (value.startsWith("data:")) return null;
  try {
    const resolved = new URL(value, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

function parseSrcset(value: string, baseUrl: string): string | null {
  const decoded = decodeHtmlEntities(value);
  let best: { url: string; score: number } | null = null;
  for (const part of decoded.split(",")) {
    const bits = part.trim().split(/\s+/);
    const raw = bits[0];
    if (!raw) continue;
    const resolved = normalizeCandidateImage(raw, baseUrl);
    if (!resolved) continue;
    let score = 1;
    const descriptor = bits[1] || "";
    const widthMatch = descriptor.match(/^(\d+)w$/);
    const densityMatch = descriptor.match(/^([\d.]+)x$/);
    if (widthMatch) score = Number.parseInt(widthMatch[1], 10);
    else if (densityMatch) score = Number.parseFloat(densityMatch[1]) * 1000;
    else score = 100;
    if (!best || score > best.score) best = { url: resolved, score };
  }
  return best?.url ?? null;
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(tag)) !== null) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? "";
  }
  return attrs;
}

function extractImageUrlsFromHtml(html: string, baseUrl: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  const push = (raw: string | null | undefined) => {
    if (!raw) return;
    const normalized = normalizeCandidateImage(raw, baseUrl);
    if (!normalized || isBadAsset(normalized)) return;
    if (seen.has(normalized)) return;
    seen.add(normalized);
    out.push(normalized);
  };

  // Collect both image tags and CSS background images, then restore document
  // order. Reader pages often mix both, and appending backgrounds afterwards
  // would scramble the reading order.
  const items: Array<{ index: number; tag?: string; background?: string }> = [];

  const tagRegex = /<(?:img|source)\b[^>]*>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRegex.exec(html)) !== null) {
    items.push({ index: tagMatch.index, tag: tagMatch[0] });
  }

  const bgRegex = /background(?:-image)?\s*:\s*url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  let bgMatch: RegExpExecArray | null;
  while ((bgMatch = bgRegex.exec(html)) !== null) {
    items.push({ index: bgMatch.index, background: bgMatch[2] });
  }

  items.sort((a, b) => a.index - b.index);

  for (const item of items) {
    if (item.background !== undefined) {
      push(item.background);
      continue;
    }
    if (!item.tag) continue;

    const attrs = parseAttributes(item.tag);

    const srcset = attrs["data-srcset"] || attrs["data-lazy-srcset"] || attrs["srcset"];
    const dataCandidates = [
      attrs["data-original"],
      attrs["data-src"],
      attrs["data-lazy-src"],
      attrs["data-url"],
      attrs["data-image"],
      attrs["data-image-url"],
      attrs["data-cfsrc"],
      attrs["data-lazy"],
      attrs["data-echo"],
    ];

    let chosen: string | null = null;
    for (const candidate of dataCandidates) {
      const normalized = normalizeCandidateImage(candidate, baseUrl);
      if (normalized && !/^data:/i.test(candidate)) {
        chosen = normalized;
        break;
      }
    }

    if (!chosen && srcset) chosen = parseSrcset(srcset, baseUrl);

    if (!chosen && attrs["src"]) {
      const normalized = normalizeCandidateImage(attrs["src"], baseUrl);
      if (normalized) {
        // Skip common lazy-loading placeholder images.
        if (!/(?:spacer|blank|placeholder|transparent|1x1|loading)[^/]*\.(?:gif|png|svg)/i.test(normalized)) {
          chosen = normalized;
        }
      }
    }

    push(chosen);
  }

  return out;
}

function extractJsonUrlList(slice: string, baseUrl: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const cleaned = decodeHtmlEntities(raw)
      .replace(/\\"/g, '"')
      .trim()
      .replace(/^['"]|['"]$/g, "");
    if (!cleaned || cleaned.startsWith("data:")) return;
    if (!/(?:\.(?:webp|jpg|jpeg|png|avif|gif)(?:[?#]|$)|image|page|chapter|cdn|uploads)/i.test(cleaned)) {
      return;
    }
    // Resolve relative paths against the chapter URL; many sites store
    // `/uploads/001.jpg` style paths in their embedded page JSON.
    const normalized = normalizeCandidateImage(cleaned, baseUrl);
    if (!normalized || isBadAsset(normalized)) return;
    if (seen.has(normalized)) return;
    seen.add(normalized);
    urls.push(normalized);
  };

  // Embedded chapter data is usually valid JSON with plain relative strings
  // ("pages": ["/uploads/001.jpg", ...]). Walk those arrays directly so the
  // relative entries are not lost.
  let parsedArray = false;
  try {
    const parsed = JSON.parse(slice);
    if (Array.isArray(parsed)) {
      parsedArray = true;
      for (const item of parsed) {
        if (typeof item === "string") {
          push(item);
        } else if (item && typeof item === "object") {
          for (const key of [
            "url",
            "src",
            "image",
            "imageUrl",
            "image_url",
            "path",
            "file",
            "pageImage",
            "page_image",
          ]) {
            const value = (item as Record<string, unknown>)[key];
            if (typeof value === "string") push(value);
          }
        }
      }
    }
  } catch {
    // Not valid JSON (single quotes, trailing commas, JS literals); the
    // regex fallbacks below still recover absolute, keyed, and quoted URLs.
  }

  // Valid JSON already gave us the exact page fields. Returning here avoids
  // also collecting thumbnails from the same objects via the loose fallbacks.
  if (parsedArray && urls.length > 0) return urls;

  const absoluteRegex =
    /(?:https?:)?\/\/[^"'\\\s<>]+?\.(?:webp|jpg|jpeg|png|avif|gif)(?:\?[^"'\\\s<>]*)?/gi;
  let match: RegExpExecArray | null;
  while ((match = absoluteRegex.exec(slice)) !== null) {
    push(match[0]);
  }

  const keyedRegex =
    /"(?:url|src|image|imageUrl|image_url|path|file|pageImage|page_image)"\s*:\s*"([^"]+)"/gi;
  while ((match = keyedRegex.exec(slice)) !== null) {
    push(match[1]);
  }

  // JS-style literals often use single quotes or unkeyed plain strings.
  const quotedRegex =
    /(['"])([^'"\\\r\n]*?\.(?:webp|jpg|jpeg|png|avif|gif)(?:[?#][^'"\\\r\n]*)?)\1/gi;
  while ((match = quotedRegex.exec(slice)) !== null) {
    push(match[2]);
  }

  return urls;
}

/**
 * Finds the best `pages/images/chapterImages` JSON array in an HTML document.
 * Returns URLs in their original reading order (never ranked/re-sorted).
 */
function extractStructuredChapterImages(html: string, baseUrl: string): string[] {
  const keyRegex =
    /["']?(pages|images|chapterImages|chapter_images|pageImages|page_images)["']?\s*:\s*\[/g;
  const candidates: Array<{ key: string; urls: string[]; score: number }> = [];
  let keyMatch: RegExpExecArray | null;

  while ((keyMatch = keyRegex.exec(html)) !== null) {
    const startBracket = html.indexOf("[", keyMatch.index);
    if (startBracket === -1) continue;

    let depth = 0;
    let quoteChar: string | null = null;
    let escaped = false;
    let endBracket = -1;
    const scanLimit = Math.min(html.length, startBracket + 500_000);

    for (let i = startBracket; i < scanLimit; i++) {
      const ch = html[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (quoteChar) {
        if (ch === quoteChar) quoteChar = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quoteChar = ch;
        continue;
      }
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) {
          endBracket = i;
          break;
        }
      }
    }

    if (endBracket <= startBracket) continue;
    const urls = extractJsonUrlList(html.slice(startBracket, endBracket + 1), baseUrl);
    if (urls.length === 0) continue;

    const key = keyMatch[1].toLowerCase();
    const chapterBonus = /chapter|page/.test(key) ? 12 : 0;
    const score = urls.length * 3 + chapterBonus;
    candidates.push({ key, urls, score });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.urls ?? [];
}

function normalizeProxyImageRequest(value: string, requestOrigin: string): {
  imageUrl: string;
  referer?: string;
} {
  const raw = value.trim();
  try {
    const parsed = new URL(raw, requestOrigin);
    if (parsed.pathname === "/api/proxy-image") {
      const imageUrl = parsed.searchParams.get("url");
      if (!imageUrl) throw new Error("Proxy URL is missing the image URL");
      return {
        imageUrl,
        referer: parsed.searchParams.get("referer") || undefined,
      };
    }
  } catch {
    // Not a proxy URL; fall through to direct URL handling.
  }
  return { imageUrl: raw };
}

// Health check endpoint (liveness). Always returns 200 while the process is up.
app.get("/api/health", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const queue = translationQueue.snapshot();
  res.json({
    status: queue.queued >= queue.maxQueue ? "degraded" : "ok",
    time: new Date().toISOString(),
    uptime: Math.round(process.uptime()),
    version: process.env.npm_package_version || "1.0.0",
    node: process.version,
    warmingUp: !warmupComplete,
    queue,
  });
});

// Readiness check for load balancers: stop routing new work here when the
// bounded queue is full instead of letting requests pile up in memory.
app.get("/api/ready", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const ready = warmupComplete && translationQueue.isAccepting();
  res.status(ready ? 200 : 503).json({
    ready,
    warmingUp: !warmupComplete,
    queue: translationQueue.snapshot(),
    activeHttpRequests: activeTranslateRequests,
  });
});

// Operational metrics. Set METRICS_TOKEN to keep this private in production.
app.get("/api/metrics", (req, res) => {
  if (METRICS_TOKEN) {
    const auth = req.get("authorization") || "";
    if (auth !== `Bearer ${METRICS_TOKEN}`) {
      return res.status(401).json({ error: "Unauthorized" });
    }
  }
  res.setHeader("Cache-Control", "no-store");
  const memory = process.memoryUsage();
  return res.json({
    time: new Date().toISOString(),
    pid: process.pid,
    node: process.version,
    uptimeSeconds: Math.round(process.uptime()),
    cpuCount: CPU_COUNT,
    warmingUp: !warmupComplete,
    queue: translationQueue.snapshot(),
    activeHttpRequests: activeTranslateRequests,
    httpRejected: rejectedTranslateRequests,
    pageCache: pageCache.snapshot(),
    inFlightPages: pageInFlight.size,
    translator: getTranslatorStats(),
    memory: {
      rssMb: Math.round(memory.rss / 1024 / 1024),
      heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
      externalMb: Math.round(memory.external / 1024 / 1024),
    },
  });
});

// Image Proxy Endpoint - adds browser headers/referer so hotlink-protected
// manga CDNs serve their pages, with SSRF and response-size protection.
app.get("/api/proxy-image", async (req, res) => {
  const imageUrl = typeof req.query.url === "string" ? req.query.url : "";
  if (!imageUrl) {
    return res.status(400).json({ error: "Missing url parameter" });
  }

  try {
    const validated = await assertPublicHttpUrl(imageUrl);
    const refererQuery = typeof req.query.referer === "string" ? req.query.referer : "";
    let referer = validated.origin + "/";
    if (refererQuery) {
      try {
        // Cross-origin image requests from a real browser send the origin, not
        // the full reader path, under the default strict-origin-when-cross-origin
        // policy. Match that so the same CDN rules apply.
        referer = new URL(refererQuery).origin + "/";
      } catch {
        // Keep the image origin as a safe default.
      }
    }

    const result = await fetchPublicBuffer(validated.toString(), {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Referer: referer,
        Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      timeoutMs: 25_000,
      maxBytes: MAX_IMAGE_BYTES,
    });

    const contentType = result.contentType || "application/octet-stream";
    if (!contentType.startsWith("image/") && !contentType.includes("octet-stream")) {
      return res.status(415).json({ error: "The URL did not return an image." });
    }

    res.setHeader("Content-Type", contentType.startsWith("image/") ? contentType : "image/jpeg");
    res.setHeader("Cache-Control", "public, max-age=86400, immutable");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    return res.send(result.buffer);
  } catch (error) {
    console.error("Proxy error:", error);
    return sendApiError(res, error, "Failed to proxy image");
  }
});

// Image Extractor Endpoint - extracts manga images from an external manga site chapter URL
app.post("/api/extract-images", async (req, res) => {
  const rawUrl = typeof req.body?.url === "string" ? req.body.url.trim() : "";
  if (!rawUrl) {
    return res.status(400).json({ error: "Missing url parameter" });
  }
  if (rawUrl.length > 4096) {
    return res.status(400).json({ error: "The URL is too long." });
  }

  try {
    const cleanUrl = rawUrl.split("#")[0];
    const validated = await assertPublicHttpUrl(cleanUrl);

    // Direct image link
    if (/\.(jpg|jpeg|png|gif|webp|avif|bmp)($|\?)/i.test(validated.pathname + validated.search)) {
      return res.json({
        title: "Direct Image Link",
        images: [validated.toString()],
        pageUrl: validated.toString(),
      });
    }

    // Sites with a dedicated API are handled before the HTML scraper. This is
    // what makes MangaDex and MangaFire work instead of receiving a Cloudflare
    // challenge or an empty JavaScript shell.
    const siteChapter = await extractSiteChapter(validated.toString());
    if (siteChapter) {
      if (siteChapter.images.length === 0) {
        return res.status(422).json({
          error: "No readable pages were found for this chapter.",
        });
      }
      return res.json(siteChapter);
    }

    const fetched = await fetchPublicBuffer(validated.toString(), {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        Referer: validated.origin + "/",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
        "Sec-Fetch-User": "?1",
        "Upgrade-Insecure-Requests": "1",
      },
      timeoutMs: 30_000,
      maxBytes: MAX_HTML_BYTES,
    });

    // Some chapter links transparently point at an image.
    if (fetched.contentType.startsWith("image/")) {
      return res.json({
        title: "Direct Image Link",
        images: [validated.toString()],
        pageUrl: validated.toString(),
      });
    }

    const rawHtml = fetched.buffer.toString("utf8");
    const decodedHtml = decodeHtmlEntities(rawHtml);

    const titleMatch = rawHtml.match(/<title[^>]*>([^<]+)<\/title>/i);
    const title = titleMatch ? stripTags(titleMatch[1]) : "Extracted Pages";

    const structuredImages = extractStructuredChapterImages(decodedHtml, validated.toString());
    const htmlImages = extractImageUrlsFromHtml(decodedHtml, validated.toString());

    let images: string[];
    if (structuredImages.length >= 2) {
      images = structuredImages;
      // Some sites keep only the first N pages in JSON and the rest in DOM.
      if (htmlImages.length > structuredImages.length * 1.35) {
        const seen = new Set(structuredImages);
        for (const image of htmlImages) {
          if (!seen.has(image)) {
            seen.add(image);
            structuredImages.push(image);
          }
        }
        images = structuredImages;
      }
    } else if (htmlImages.length > 0) {
      images = htmlImages;
    } else {
      images = structuredImages;
    }

    // Preserve document order, de-duplicate, and cap the result.
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const image of images) {
      const normalized = normalizeCandidateImage(image, validated.toString());
      if (!normalized || seen.has(normalized) || isBadAsset(normalized)) continue;
      seen.add(normalized);
      unique.push(normalized);
      if (unique.length >= MAX_EXTRACTED_PAGES) break;
    }

    if (unique.length === 0) {
      return res.status(422).json({
        error:
          "No readable image tags were found on this page. The site may load images with JavaScript. Try uploading the page images directly.",
      });
    }

    // Prefer the document's declared language so the reader can skip
    // multilingual OCR detection. AsuraScans-style readers are English-only.
    const htmlLangMatch = rawHtml.match(/<html[^>]*\blang=["']([a-z-]{2,10})["']/i);
    const declaredLanguage = htmlLangMatch
      ? htmlLangMatch[1].toLowerCase().split("-")[0]
      : "";
    const asuraHost = /(^|\.)asura(scan|comic|\.gg)/i.test(validated.hostname);
    const language = ["ja", "ko", "zh", "en"].includes(declaredLanguage)
      ? declaredLanguage
      : asuraHost
        ? "en"
        : undefined;

    return res.json({
      title,
      images: unique,
      pageUrl: validated.toString(),
      language,
    });
  } catch (error) {
    console.error("Extract API error:", error);
    return sendApiError(res, error, "Failed to extract images from page");
  }
});

async function imageSourceToBuffer(
  imageBase64: string,
  requestOrigin: string
): Promise<Buffer> {
  if (imageBase64.startsWith("data:image/")) {
    const match = imageBase64.match(/^data:([^;]+);base64,([\s\S]+)$/);
    if (!match) throw new Error("Invalid data URI format");
    const base64 = match[2].replace(/\s+/g, "");
    if (base64.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 1024) {
      throw new Error("The uploaded page image is too large. Please resize it and try again.");
    }
    const buffer = Buffer.from(base64, "base64");
    if (buffer.length === 0) throw new Error("The uploaded image is empty.");
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new Error("The uploaded page image is too large. Please resize it and try again.");
    }
    return buffer;
  }

  if (imageBase64.startsWith("http") || imageBase64.startsWith("/")) {
    const { imageUrl, referer } = normalizeProxyImageRequest(imageBase64, requestOrigin);
    const validated = await assertPublicHttpUrl(imageUrl);
    let refererOrigin = validated.origin + "/";
    if (referer) {
      try {
        refererOrigin = new URL(referer).origin + "/";
      } catch {
        // ignore
      }
    }

    const fetched = await fetchPublicBuffer(validated.toString(), {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Referer: refererOrigin,
        Accept: "image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
      },
      timeoutMs: 30_000,
      maxBytes: MAX_IMAGE_BYTES,
    });

    if (!fetched.contentType.startsWith("image/") && !fetched.contentType.includes("octet-stream")) {
      throw new Error("The page URL did not return an image.");
    }
    return fetched.buffer;
  }

  // Raw base64 without data URI header.
  const base64 = imageBase64.replace(/\s+/g, "");
  if (base64.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 1024) {
    throw new Error("The uploaded page image is too large. Please resize it and try again.");
  }
  const buffer = Buffer.from(base64, "base64");
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new Error("The uploaded page image is too large. Please resize it and try again.");
  }
  return buffer;
}

// Free unlimited manga bubble segmentation, OCR & translation endpoint
app.post("/api/translate", async (req, res) => {
  const { imageBase64, targetLanguage, sourceLanguage } = req.body || {};
  if (typeof imageBase64 !== "string" || !imageBase64) {
    return res.status(400).json({ error: "Missing imageBase64 parameter" });
  }
  if (typeof targetLanguage !== "string" || !targetLanguage.trim()) {
    return res.status(400).json({ error: "Missing targetLanguage parameter" });
  }

  const effectiveSource =
    typeof sourceLanguage === "string" && sourceLanguage.trim()
      ? sourceLanguage.trim()
      : "auto";
  const effectiveTarget = targetLanguage.trim();
  const cacheKey = makePageCacheKey(imageBase64, effectiveSource, effectiveTarget);

  const cached = pageCache.get(cacheKey);
  if (cached) {
    res.setHeader("X-Himari-Cache", "hit");
    res.setHeader("Cache-Control", "private, max-age=300");
    return res.json(cached);
  }

  const abortController = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abortController.abort(new QueueAbortedError());
  };
  res.once("close", onClose);

  try {
    // Identical pages requested by many readers should share one OCR run.
    const existing = pageInFlight.get(cacheKey);
    if (existing) {
      res.setHeader("X-Himari-Cache", "shared");
      const result = await waitForWithAbort(existing, abortController.signal);
      if (!res.writableEnded && !res.destroyed) res.json(result);
      return;
    }

    if (!translationQueue.isAccepting()) {
      res.setHeader("Retry-After", "3");
      return res.status(503).json({
        error: "The translation service is at capacity. Please retry in a few seconds.",
        retryAfterMs: 3000,
        queue: translationQueue.snapshot(),
      });
    }

    const requestOrigin = `${req.protocol}://${req.get("host") || `127.0.0.1:${PORT}`}`;
    const task = translationQueue.enqueue(
      requestClientId(req),
      requestPriority(req),
      async (signal) => {
        const imgBuffer = await imageSourceToBuffer(imageBase64, requestOrigin);
        const result = await translateMangaPageFree(
          imgBuffer,
          effectiveTarget,
          effectiveSource,
          signal
        );
        // Do not poison the cache with a page whose bubbles failed to translate;
        // a retry may succeed once provider cooldowns expire.
        if (!result.failedCount) pageCache.set(cacheKey, result);
        return result;
      },
      abortController.signal
    );

    pageInFlight.set(cacheKey, task);
    res.setHeader("X-Himari-Cache", "miss");
    try {
      const result = await task;
      if (!res.writableEnded && !res.destroyed) res.json(result);
    } finally {
      if (pageInFlight.get(cacheKey) === task) pageInFlight.delete(cacheKey);
    }
  } catch (error: unknown) {
    if (res.writableEnded || res.destroyed) return;
    if (error instanceof QueueAbortedError || (error instanceof Error && error.name === "AbortError")) {
      if (abortController.signal.aborted) return;
      // The leader for this shared page was cancelled, but this follower is
      // still connected. Tell it to retry instead of leaving it hanging.
      return sendApiError(
        res,
        new QueueBusyError("The shared translation was cancelled. Please retry.", 1000),
        "Failed to process translation"
      );
    }
    if (!(error instanceof QueueBusyError) && !(error instanceof PublicFetchError)) {
      console.error("Translation pipeline error:", error);
    }
    return sendApiError(res, error, "Failed to process translation");
  } finally {
    res.off("close", onClose);
  }
});

// Configure Vite middleware or static serving
async function startServer() {
  if (!IS_PRODUCTION) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distCandidates = [
      path.join(process.cwd(), "dist"),
      ...(process.argv[1] ? [path.dirname(path.resolve(process.argv[1]))] : []),
    ];
    const distPath =
      distCandidates.find((candidate) =>
        fs.existsSync(path.join(candidate, "index.html"))
      ) || distCandidates[0];
    // Never expose server bundles or source maps as static files.
    app.use((req, res, next) => {
      if (/^\/(?:server\.cjs(?:\.map)?|assets\/.*\.map)$/i.test(req.path)) {
        return res.status(404).end();
      }
      next();
    });
    app.use(
      express.static(distPath, {
        maxAge: "1h",
        immutable: false,
        index: false,
      })
    );
    app.get("*", (req, res) => {
      // Missing hashed assets must fail loudly instead of returning the SPA
      // HTML with a 200, which browsers would refuse to execute anyway.
      if (req.path.startsWith("/assets/") || path.extname(req.path)) {
        return res.status(404).type("text/plain").send("Not found");
      }
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // JSON error responses (including body-parser 413s) for API clients.
  app.use((err: any, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err?.type === "entity.too.large" || err?.status === 413) {
      return res.status(413).json({
        error:
          "The request is too large. This usually means a manga page image is extremely large — try a smaller image or split long webtoon pages.",
      });
    }
    if (err instanceof SyntaxError && "body" in err) {
      return res.status(400).json({ error: "Invalid JSON request body." });
    }
    console.error("Unhandled request error:", err);
    return res.status(500).json({ error: "Unexpected server error." });
  });

  const server = app.listen(PORT, HOST, () => {
    console.log(`Himari server running on http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`);
    if (process.env.HIMARI_PREWARM !== "0") {
      // Start warming the auto-detect OCR workers immediately. /api/ready
      // stays 503 until one worker per language is available, while the second
      // worker slot continues warming in the background.
      void prewarmTranslator()
        .catch((error) => {
          console.warn("OCR worker warm-up skipped:", error);
        })
        .finally(() => {
          warmupComplete = true;
        });
    }
  });

  // Guard against slowloris and make sure a request can survive the bounded
  // queue wait plus a full page pipeline, but not much longer.
  server.requestTimeout = Math.max(
    180_000,
    TRANSLATE_QUEUE_WAIT_MS + TRANSLATE_JOB_TIMEOUT_MS + 30_000
  );
  server.headersTimeout = 20_000;
  server.keepAliveTimeout = 65_000;

  const shutdown = async (signal: string) => {
    console.log(`\n${signal} received — shutting down gracefully...`);
    translationQueue.close();
    server.close();
    server.closeIdleConnections?.();

    const forceExit = setTimeout(() => {
      console.error("Graceful shutdown timed out; exiting.");
      process.exit(1);
    }, 25_000);
    forceExit.unref();

    const drained = await translationQueue.waitForIdle(15_000);
    if (!drained) {
      console.warn("Some translation jobs were still running at shutdown.");
    }
    try {
      await shutdownTranslator();
    } catch {
      // ignore worker teardown errors
    }
    try {
      await shutdownSiteAdapters();
    } catch {
      // ignore browser teardown errors
    }
    clearTimeout(forceExit);
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});

startServer().catch((error) => {
  console.error("Failed to start Himari server:", error);
  process.exit(1);
});
