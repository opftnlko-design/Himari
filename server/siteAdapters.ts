import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";
import { chromium, type Browser } from "playwright-core";
import { fetchPublicBuffer, PublicFetchError } from "./safeFetch";

/**
 * Site-specific chapter adapters.
 *
 * Plain HTML scraping works for traditional readers, but a growing number of
 * sites are single-page apps or APIs. MangaDex exposes a clean public API, and
 * MangaFire signs/encrypts its API calls. Handling those here keeps the generic
 * extractor in server.ts simple and prevents a normal fetch from being sent to
 * a Cloudflare challenge page.
 */

export interface ExtractedChapter {
  title: string;
  images: string[];
  pageUrl: string;
  source: string;
  /**
   * Source language of the chapter's text (ISO 639-1) when the site knows it.
   * The reader forwards this to OCR so a chapter that is already in English
   * does not run multilingual language detection on every page.
   */
  language?: string;
}

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MANGADEX_API = "https://api.mangadex.org";
// MangaDex asks API clients to identify themselves. A browser UA is rejected by
// the API edge, while a plain "curl" UA is allowed, so use a descriptive one.
const MANGADEX_UA = "Himari/1.0 (manga reader and translator)";
const MANGAFIRE_BASE = "https://mangafire.to";
const MAX_CHAPTER_PAGES = 500;
// Chapter page URLs are stable for much longer than a reader session. A longer
// TTL keeps popular chapters from re-hitting MangaDex's small public API quota
// or MangaFire's signed API on every reader.
const CHAPTER_CACHE_MS = 30 * 60 * 1000;
const CHAPTER_CACHE_ENTRIES = 200;

interface CacheEntry {
  value: ExtractedChapter;
  expiresAt: number;
}
const chapterCache = new Map<string, CacheEntry>();
const chapterInFlight = new Map<string, Promise<ExtractedChapter>>();

function cacheChapter(key: string, value: ExtractedChapter): ExtractedChapter {
  chapterCache.set(key, { value, expiresAt: Date.now() + CHAPTER_CACHE_MS });
  while (chapterCache.size > CHAPTER_CACHE_ENTRIES) {
    const oldest = chapterCache.keys().next().value;
    if (oldest === undefined) break;
    chapterCache.delete(oldest);
  }
  return value;
}

async function cachedChapter(
  key: string,
  load: () => Promise<ExtractedChapter>
): Promise<ExtractedChapter> {
  const cached = chapterCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const existing = chapterInFlight.get(key);
  if (existing) return existing;
  const task = load()
    .then((value) => {
      cacheChapter(key, value);
      return value;
    })
    .finally(() => {
      if (chapterInFlight.get(key) === task) chapterInFlight.delete(key);
    });
  chapterInFlight.set(key, task);
  return task;
}

/** Tesseract/translation source codes the OCR pipeline understands directly. */
const OCR_SOURCE_LANGUAGES = new Set(["ja", "ko", "zh", "en"]);

function supportedSourceLanguage(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const base = raw.trim().toLowerCase().split("-")[0];
  return OCR_SOURCE_LANGUAGES.has(base) ? base : undefined;
}

function uniqueHttpUrls(values: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || !value.trim()) continue;
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    const normalized = parsed.toString();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= MAX_CHAPTER_PAGES) break;
  }
  return out;
}

function parseJsonObject(buffer: Buffer, label: string): any {
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new PublicFetchError(`${label} returned an invalid JSON response.`, 502);
  }
}

/* -------------------------------------------------------------------------- */
/* MangaDex                                                                    */
/* -------------------------------------------------------------------------- */

const MANGADEX_CHAPTER_RE =
  /\/chapter\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[\/?#]|$)/i;

function isMangaDexHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "mangadex.org" || host.endsWith(".mangadex.org");
}

function mangadexChapterId(url: URL): string | null {
  const match = url.pathname.match(MANGADEX_CHAPTER_RE);
  return match ? match[1].toLowerCase() : null;
}

async function mangadexJson(path: string): Promise<any> {
  const response = await fetchPublicBuffer(`${MANGADEX_API}${path}`, {
    headers: {
      "User-Agent": MANGADEX_UA,
      Accept: "application/json",
      "Accept-Language": "en-US,en;q=0.9",
    },
    timeoutMs: 25_000,
    maxBytes: 4 * 1024 * 1024,
  });
  return parseJsonObject(response.buffer, "MangaDex");
}

async function extractMangaDexChapter(url: URL, chapterId: string): Promise<ExtractedChapter> {
  const atHome = await mangadexJson(`/at-home/server/${chapterId}`);
  if (!atHome || atHome.result !== "ok" || !atHome.baseUrl || !atHome.chapter?.hash) {
    throw new PublicFetchError(
      "MangaDex did not return readable pages for this chapter. It may be region-locked or unavailable.",
      422
    );
  }

  const baseUrl = String(atHome.baseUrl).replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new PublicFetchError("MangaDex returned an invalid image server.", 502);
  }

  let metadata: any = null;
  try {
    metadata = await mangadexJson(`/chapter/${chapterId}?includes[]=manga`);
  } catch {
    // Page extraction can still succeed without the display title. A metadata
    // rate-limit or transient error must not discard otherwise valid pages.
  }

  const attributes = metadata?.data?.attributes;
  const externalUrl =
    typeof attributes?.externalUrl === "string" ? attributes.externalUrl.trim() : "";
  const dataFiles: string[] = Array.isArray(atHome.chapter?.data)
    ? atHome.chapter.data.filter((file: unknown): file is string => typeof file === "string")
    : [];
  const saverFiles: string[] = Array.isArray(atHome.chapter?.dataSaver)
    ? atHome.chapter.dataSaver.filter((file: unknown): file is string => typeof file === "string")
    : [];

  let images: string[] = [];
  if (dataFiles.length > 0) {
    images = dataFiles.map(
      (file) => `${baseUrl}/data/${encodeURIComponent(atHome.chapter.hash)}/${encodeURIComponent(file)}`
    );
  } else if (saverFiles.length > 0) {
    images = saverFiles.map(
      (file) =>
        `${baseUrl}/data-saver/${encodeURIComponent(atHome.chapter.hash)}/${encodeURIComponent(file)}`
    );
  }
  images = uniqueHttpUrls(images);

  if (images.length === 0) {
    if (externalUrl) {
      throw new PublicFetchError(
        `MangaDex hosts this chapter on an external reader (${externalUrl}), so its pages cannot be fetched directly.`,
        422
      );
    }
    throw new PublicFetchError(
      "MangaDex returned no readable pages for this chapter. It may be premium, region-locked, or removed.",
      422
    );
  }

  const mangaRelationship = Array.isArray(metadata?.data?.relationships)
    ? metadata.data.relationships.find((relation: any) => relation?.type === "manga")
    : null;
  const mangaTitles = mangaRelationship?.attributes?.title;
  const mangaTitle =
    (typeof mangaTitles?.en === "string" && mangaTitles.en.trim()) ||
    (mangaTitles && typeof mangaTitles === "object"
      ? Object.values(mangaTitles).find(
          (value): value is string => typeof value === "string" && value.trim().length > 0
        )
      : "") ||
    "MangaDex";
  const chapterNumber =
    typeof attributes?.chapter === "string" && attributes.chapter.trim()
      ? attributes.chapter.trim()
      : "?";

  return {
    title: `${mangaTitle} — Chapter ${chapterNumber}`,
    images,
    pageUrl: `https://mangadex.org/chapter/${chapterId}`,
    source: "MangaDex",
    language: supportedSourceLanguage(attributes?.translatedLanguage),
  };
}

/* -------------------------------------------------------------------------- */
/* MangaFire                                                                   */
/* -------------------------------------------------------------------------- */

const MANGAFIRE_READER_RE =
  /^\/title\/([^/?#]+)\/(chapter|volume)\/([a-zA-Z0-9_-]+)(?:[\/?#]|$)/;

interface MangaFireKeys {
  hmac: Buffer;
  aes: Buffer;
  prefix: string;
}

interface MangaFireReader {
  titleKey: string;
  kind: "chapter" | "volume";
  id: string;
}

let browserPromise: Promise<Browser> | null = null;
let browserInstance: Browser | null = null;
let browserIdleTimer: NodeJS.Timeout | null = null;
let keysCache: { keys: MangaFireKeys; at: number } | null = null;
let keysHarvest: Promise<MangaFireKeys> | null = null;

const MANGAFIRE_KEY_TTL_MS = 30 * 60 * 1000;
const MANGAFIRE_BROWSER_IDLE_MS = 5 * 60 * 1000;

function closeBrowserNow(): void {
  if (browserIdleTimer) {
    clearTimeout(browserIdleTimer);
    browserIdleTimer = null;
  }
  const browser = browserInstance;
  browserInstance = null;
  if (browser?.isConnected()) {
    void browser.close().catch(() => undefined);
  }
}

function scheduleBrowserIdleClose(): void {
  // On memory-constrained hosts (for example a 512 MB free instance) Chromium
  // must not stay resident while Tesseract workers load for translation. The
  // signing keys are cached for 30 minutes, so closing it after each harvest
  // costs almost nothing. Opt into a warm browser with HIMARI_KEEP_BROWSER=1.
  if (process.env.HIMARI_KEEP_BROWSER !== "1") {
    closeBrowserNow();
    return;
  }
  if (browserIdleTimer) clearTimeout(browserIdleTimer);
  browserIdleTimer = setTimeout(() => {
    browserIdleTimer = null;
    const browser = browserInstance;
    browserInstance = null;
    if (browser?.isConnected()) {
      void browser.close().catch(() => undefined);
    }
  }, MANGAFIRE_BROWSER_IDLE_MS);
  browserIdleTimer.unref();
}

function mangafireReader(url: URL): MangaFireReader | null {
  const match = url.pathname.match(MANGAFIRE_READER_RE);
  if (!match) return null;
  return {
    titleKey: match[1],
    kind: match[2].toLowerCase() === "volume" ? "volume" : "chapter",
    id: match[3],
  };
}

function browserExecutable(): string | null {
  const configured =
    process.env.MANGAFIRE_BROWSER || process.env.BROWSER_EXECUTABLE_PATH || "";
  if (configured === "0" || configured.toLowerCase() === "false") return null;
  if (configured && fs.existsSync(configured)) return configured;

  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        ]
      : [
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/snap/bin/chromium",
        ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

async function getBrowser(): Promise<Browser> {
  // A harvest that starts just as the idle timer fires must not have its
  // browser closed underneath it.
  if (browserIdleTimer) {
    clearTimeout(browserIdleTimer);
    browserIdleTimer = null;
  }
  if (browserInstance?.isConnected()) return browserInstance;
  if (browserPromise) return browserPromise;

  const executablePath = browserExecutable();
  if (!executablePath) {
    throw new PublicFetchError(
      "MangaFire needs a Chromium-based browser for its signed API. Install Chromium/Edge, or set MANGAFIRE_BROWSER to its executable.",
      503
    );
  }

  browserPromise = chromium
    .launch({
      executablePath,
      headless: process.env.MANGAFIRE_HEADLESS !== "0",
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
      ],
    })
    .then((browser) => {
      browserInstance = browser;
      browser.on("disconnected", () => {
        if (browserInstance === browser) browserInstance = null;
        if (browserIdleTimer) {
          clearTimeout(browserIdleTimer);
          browserIdleTimer = null;
        }
      });
      return browser;
    })
    .catch((error) => {
      browserInstance = null;
      throw new PublicFetchError(
        `MangaFire could not start its browser helper: ${
          error instanceof Error ? error.message : "unknown launch error"
        }`,
        503
      );
    })
    .finally(() => {
      browserPromise = null;
    });

  return browserPromise;
}

const MANGAFIRE_HOOK_JS = `(function(){
  if (!window.crypto || !crypto.subtle) return;
  var root = function(){ return document.documentElement; };
  var hex = function(b){
    try {
      var u = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
      var s = '';
      for (var i = 0; i < u.length; i++) s += ('0' + u[i].toString(16)).slice(-2);
      return s;
    } catch (e) { return ''; }
  };
  var imp = crypto.subtle.importKey.bind(crypto.subtle);
  crypto.subtle.importKey = function(fmt, data, alg){
    try {
      if (fmt === 'raw' && alg) {
        var n = (alg.name || alg).toString();
        if (n === 'HMAC') root().dataset.mfHmac = hex(data);
        if (n === 'AES-GCM') root().dataset.mfAes = hex(data);
      }
    } catch (e) {}
    return imp.apply(null, arguments);
  };
  var open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(m, u){
    try {
      var v = new URL(u, location.href).searchParams.get('vrf');
      if (v && !root().dataset.mfVrf) root().dataset.mfVrf = v;
    } catch (e) {}
    return open.apply(this, arguments);
  };
  var originalFetch = window.fetch;
  if (originalFetch) {
    window.fetch = function(input, init){
      try {
        var u = typeof input === 'string' ? input : input && input.url;
        if (u) {
          var v = new URL(u, location.href).searchParams.get('vrf');
          if (v && !root().dataset.mfVrf) root().dataset.mfVrf = v;
        }
      } catch (e) {}
      return originalFetch.apply(this, arguments);
    };
  }
})();`;

function parseMangaFireKeys(
  data: { hmac?: string; aes?: string; vrf?: string }
): MangaFireKeys {
  const hmac = Buffer.from(data.hmac || "", "hex");
  const aes = Buffer.from(data.aes || "", "hex");
  const prefix = (data.vrf || "").split(".")[0];
  if (hmac.length !== 32 || aes.length !== 32 || !prefix) {
    throw new PublicFetchError(
      "MangaFire changed how it loads its reader. The site's API keys could not be read.",
      502
    );
  }
  return { hmac, aes, prefix };
}

async function harvestMangaFireKeys(titleKey: string): Promise<MangaFireKeys> {
  if (keysCache && Date.now() - keysCache.at < MANGAFIRE_KEY_TTL_MS) {
    return keysCache.keys;
  }
  if (keysHarvest) return keysHarvest;

  keysHarvest = (async () => {
    const browser = await getBrowser();
    const context = await browser.newContext({
      userAgent: BROWSER_UA,
      viewport: { width: 1365, height: 900 },
      locale: "en-US",
      timezoneId: "UTC",
    });
    const page = await context.newPage();
    let observedVrf = "";
    page.on("request", (request) => {
      try {
        const url = new URL(request.url());
        if (
          (url.hostname === "mangafire.to" || url.hostname.endsWith(".mangafire.to")) &&
          url.pathname.startsWith("/api/v2/")
        ) {
          const vrf = url.searchParams.get("vrf");
          if (vrf) observedVrf = vrf;
        }
      } catch {
        // ignore malformed URLs
      }
    });

    try {
      await page.addInitScript(MANGAFIRE_HOOK_JS);
      await page.goto(`${MANGAFIRE_BASE}/title/${encodeURIComponent(titleKey)}`, {
        waitUntil: "domcontentloaded",
        timeout: 25_000,
      });

      const deadline = Date.now() + 20_000;
      let captured: { hmac?: string; aes?: string; vrf?: string } = {};
      while (Date.now() < deadline) {
        captured = await page.evaluate(() => ({
          hmac: document.documentElement.dataset.mfHmac,
          aes: document.documentElement.dataset.mfAes,
          vrf: document.documentElement.dataset.mfVrf,
        }));
        if (captured.hmac && captured.aes && (captured.vrf || observedVrf)) break;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }

      const keys = parseMangaFireKeys({
        hmac: captured.hmac,
        aes: captured.aes,
        vrf: captured.vrf || observedVrf,
      });
      keysCache = { keys, at: Date.now() };
      return keys;
    } catch (error) {
      if (error instanceof PublicFetchError) throw error;
      throw new PublicFetchError(
        `MangaFire's page could not be opened in the browser helper: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
        502
      );
    } finally {
      await context.close().catch(() => undefined);
      scheduleBrowserIdleClose();
    }
  })().finally(() => {
    keysHarvest = null;
  });

  return keysHarvest;
}

function base36(value: number): string {
  return Math.floor(value).toString(36);
}

function mangaFireVrf(keys: MangaFireKeys, pathQuery: string): string {
  const step = base36(Date.now() / 1000 / 600);
  const mac = crypto
    .createHmac("sha256", keys.hmac)
    .update(`${step}\n${pathQuery}`)
    .digest()
    .subarray(0, 12);
  return `${keys.prefix}.${step}.${mac.toString("base64url")}`;
}

function signedMangaFirePath(pathQuery: string, vrf: string): string {
  return `${pathQuery}${pathQuery.includes("?") ? "&" : "?"}vrf=${vrf}`;
}

function decryptMangaFireBody(body: Buffer, keys: MangaFireKeys): Buffer {
  if (body.length < 28) {
    throw new PublicFetchError("MangaFire returned a truncated encrypted response.", 502);
  }
  const iv = body.subarray(0, 12);
  const tag = body.subarray(body.length - 16);
  const encrypted = body.subarray(12, body.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", keys.aes, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  if (isJsonBuffer(plain)) return plain;
  try {
    return zlib.inflateRawSync(plain);
  } catch {
    try {
      return zlib.inflateSync(plain);
    } catch {
      return plain;
    }
  }
}

function isJsonBuffer(value: Buffer): boolean {
  try {
    JSON.parse(value.toString("utf8"));
    return true;
  } catch {
    return false;
  }
}

async function mangaFireGet(pathQuery: string, titleKey: string): Promise<any> {
  let keys = await harvestMangaFireKeys(titleKey);

  for (let attempt = 0; attempt < 2; attempt++) {
    const url = `${MANGAFIRE_BASE}${signedMangaFirePath(
      pathQuery,
      mangaFireVrf(keys, pathQuery)
    )}`;
    try {
      const response = await fetchPublicBuffer(url, {
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "application/json",
          Referer: `${MANGAFIRE_BASE}/`,
          "Accept-Language": "en-US,en;q=0.9",
        },
        timeoutMs: 25_000,
        maxBytes: 8 * 1024 * 1024,
      });
      let body = response.buffer;
      if ((response.headers.get("x-enc") || "") === "1") {
        body = decryptMangaFireBody(body, keys);
      }
      return parseJsonObject(body, "MangaFire");
    } catch (error) {
      const staleKeys = keys;
      if (error instanceof PublicFetchError && error.status === 403 && attempt === 0) {
        if (keysCache?.keys === staleKeys) keysCache = null;
        keys = await harvestMangaFireKeys(titleKey);
        continue;
      }
      throw error;
    }
  }

  throw new PublicFetchError("MangaFire refused the signed reader request.", 502);
}

async function extractMangaFireChapter(
  url: URL,
  reader: MangaFireReader
): Promise<ExtractedChapter> {
  const collection = reader.kind === "volume" ? "volumes" : "chapters";
  const data = await mangaFireGet(
    `/api/v2/${collection}/${encodeURIComponent(reader.id)}`,
    reader.titleKey
  );
  const chapter = data?.data;
  const rawPages = chapter?.pages;
  const pageItems: unknown[] = Array.isArray(rawPages?.items)
    ? rawPages.items
    : Array.isArray(rawPages)
      ? rawPages
      : [];
  const images = uniqueHttpUrls(
    pageItems.map((item: any) => (typeof item === "string" ? item : item?.url))
  );

  if (images.length === 0) {
    throw new PublicFetchError(
      "MangaFire returned no readable pages for this chapter. It may be premium or region-locked.",
      422
    );
  }

  const seriesTitle =
    typeof chapter?.title?.title === "string" && chapter.title.title.trim()
      ? chapter.title.title.trim()
      : reader.titleKey;
  const number =
    chapter?.number !== undefined && chapter?.number !== null
      ? String(chapter.number)
      : "?";
  const label = reader.kind === "volume" ? `Volume ${number}` : `Chapter ${number}`;

  return {
    title: `${seriesTitle} — ${label}`,
    images,
    pageUrl: `${MANGAFIRE_BASE}/title/${encodeURIComponent(reader.titleKey)}/${reader.kind}/${encodeURIComponent(reader.id)}`,
    source: "MangaFire",
    // MangaFire's reader and API are English-first; other language paths fall
    // through to the generic extractor instead of this adapter.
    language: "en",
  };
}

/* -------------------------------------------------------------------------- */
/* Dispatcher                                                                  */
/* -------------------------------------------------------------------------- */

export async function extractSiteChapter(rawUrl: string): Promise<ExtractedChapter | null> {
  const url = new URL(rawUrl);
  const hostname = url.hostname.toLowerCase();

  if (isMangaDexHost(hostname)) {
    const chapterId = mangadexChapterId(url);
    if (!chapterId) {
      throw new PublicFetchError(
        "Paste a MangaDex chapter link, for example https://mangadex.org/chapter/<uuid>. Title pages do not identify a single chapter.",
        400
      );
    }
    return cachedChapter(`mangadex:${chapterId}`, () =>
      extractMangaDexChapter(url, chapterId)
    );
  }

  if (hostname === "mangafire.to" || hostname.endsWith(".mangafire.to")) {
    const reader = mangafireReader(url);
    if (!reader) {
      throw new PublicFetchError(
        "Paste a MangaFire chapter link, for example https://mangafire.to/title/<series>/chapter/<id>. Old /read/ links must be opened on MangaFire first and copied from the address bar.",
        400
      );
    }
    return cachedChapter(`mangafire:${reader.kind}:${reader.id}`, () =>
      extractMangaFireChapter(url, reader)
    );
  }

  return null;
}

export async function shutdownSiteAdapters(): Promise<void> {
  keysCache = null;
  if (browserIdleTimer) {
    clearTimeout(browserIdleTimer);
    browserIdleTimer = null;
  }
  const browser = browserInstance;
  browserInstance = null;
  if (browser?.isConnected()) {
    await browser.close().catch(() => undefined);
  }
}
