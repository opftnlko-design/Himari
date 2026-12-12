import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { createWorker, Worker, PSM } from "tesseract.js";

export interface DetectedTextBlock {
  boundingBox: [number, number, number, number]; // Safe inscribed box inside bubble [ymin, xmin, ymax, xmax] (0-1000)
  eraserBox: [number, number, number, number]; // Tight box over original text inside bubble [ymin, xmin, ymax, xmax] (0-1000)
  originalText: string;
  translatedText: string;
  textType: "speech" | "narration";
  backgroundColor: "white" | "black" | "colored" | "transparent";
  backgroundColorHex: string;
  textColor: "black" | "white";
  orientation: "vertical" | "horizontal";
  /** Original text em-size expressed in per-mille of the page height (0-1000). */
  fontSize: number;
  /** Measured line-height multiplier of the original lettering. */
  lineHeight: number;
  /** Estimated lettering weight (500-800). */
  fontWeight: number;
  /** "failed" blocks keep the original artwork untouched on the client. */
  translationStatus: "ok" | "same" | "failed";
}

export interface TranslationPipelineResult {
  detectedLanguage: string;
  textBlocks: DetectedTextBlock[];
  failedCount?: number;
}

interface RawCandidate {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  area: number;
  isDark: boolean;
  isColored: boolean;
  isTextWhite: boolean;
  bgHex: string;
  bgLuminance: number;
  // Tight text bounds in working coordinates
  textMinX: number;
  textMinY: number;
  textMaxX: number;
  textMaxY: number;
  // Safe inscribed rectangle inside bubble body (working coordinates)
  safeMinX: number;
  safeMinY: number;
  safeMaxX: number;
  safeMaxY: number;
  // Safe clamped eraser rectangle (working coordinates)
  eraseMinX: number;
  eraseMinY: number;
  eraseMaxX: number;
  eraseMaxY: number;
  shape: "ellipse" | "rectangle";
  orientation: "vertical" | "horizontal";
  textPixelCount: number;
  /** Estimated original em-size in per-mille of the page height (0-1000). */
  fontSize: number;
  /** Estimated original line-height multiplier. */
  lineHeight: number;
  /** Estimated original lettering weight. */
  fontWeight: number;
  /** Median ink height (horizontal) or column width (vertical) in working px. */
  inkHeight: number;
  // Cropped binary mask of bubble interior (relative to minX, minY)
  cropW: number;
  cropH: number;
  filledMask: Uint8Array;
  /** Optional OCR crop override (working coords) for overlapping conjoined bubbles. */
  ocrMinX?: number;
  ocrMinY?: number;
  ocrMaxX?: number;
  ocrMaxY?: number;
  /** When true OCR uses the raw grayscale crop instead of whitening outside filledMask. */
  useRawCrop?: boolean;
}

// Persistent reusable Tesseract workers by language code. On machines with
// enough cores two workers per language let bubbles and pages OCR in parallel;
// each individual worker still has its own serialized queue.
const configuredOcrWorkers = Number.parseInt(
  process.env.HIMARI_OCR_WORKERS || "",
  10
);
const OCR_WORKER_POOL_SIZE =
  Number.isFinite(configuredOcrWorkers) && configuredOcrWorkers > 0
    ? Math.min(2, configuredOcrWorkers)
    : os.cpus().length >= 4
      ? 2
      : 1;

// Every loaded Tesseract language costs tens of megabytes of RSS. Small hosts
// (for example a 512 MB free instance) must cap how many language models stay
// resident at once; the least recently used idle pool is released when a new
// language is needed. Defaults to 5 so larger self-hosted machines keep every
// language warm.
const configuredMaxOcrLangs = Number.parseInt(
  process.env.HIMARI_MAX_OCR_LANGS || "",
  10
);
const MAX_OCR_LANG_POOLS =
  Number.isFinite(configuredMaxOcrLangs) && configuredMaxOcrLangs > 0
    ? configuredMaxOcrLangs
    : 5;

interface TessWorkerPool {
  workers: Array<Promise<Worker> | undefined>;
  queues: Array<Promise<unknown>>;
  pending: number[];
  ready: boolean[];
  lastUsed: number;
}

const workerPools = new Map<string, TessWorkerPool>();
const TESS_CACHE_DIR =
  process.env.TESS_CACHE_DIR || path.join(os.tmpdir(), "himari-tessdata");

function getWorkerPool(lang: string): TessWorkerPool {
  let pool = workerPools.get(lang);
  if (!pool) {
    // runWithWorker() resolves the pool before it calls getTessWorker(), so
    // the budget must be enforced here or the cap is bypassed for every OCR
    // task and every probed language stays resident.
    if (workerPools.size >= MAX_OCR_LANG_POOLS) {
      evictIdlePoolsBeforeCreate(lang);
    }
    pool = {
      workers: new Array(OCR_WORKER_POOL_SIZE),
      queues: Array.from({ length: OCR_WORKER_POOL_SIZE }, () => Promise.resolve()),
      pending: new Array(OCR_WORKER_POOL_SIZE).fill(0),
      ready: new Array(OCR_WORKER_POOL_SIZE).fill(false),
      lastUsed: Date.now(),
    };
    workerPools.set(lang, pool);
  }
  return pool;
}

async function terminateWorkerPool(pool: TessWorkerPool): Promise<void> {
  await Promise.allSettled(
    pool.workers.map(async (workerPromise) => {
      if (!workerPromise) return;
      try {
        const worker = await workerPromise;
        await worker.terminate();
      } catch {
        // Worker never started or was already terminated.
      }
    })
  );
}

/**
 * Frees the least recently used idle language pool so a new language can be
 * loaded without exceeding the configured resident-model budget.
 */
function evictIdlePoolsBeforeCreate(keepLang: string): void {
  while (workerPools.size >= MAX_OCR_LANG_POOLS) {
    const victim = [...workerPools.entries()]
      .filter(
        ([lang, pool]) =>
          lang !== keepLang && pool.pending.every((count) => count === 0)
      )
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
    if (!victim) return; // Every pool is busy; allow a temporary overshoot.
    workerPools.delete(victim[0]);
    void terminateWorkerPool(victim[1]);
  }
}

/** Trims finished pages back down to the resident-language budget. */
function enforceOcrPoolBudget(): void {
  while (workerPools.size > MAX_OCR_LANG_POOLS) {
    const victim = [...workerPools.entries()]
      .filter(([, pool]) => pool.pending.every((count) => count === 0))
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
    if (!victim) return;
    workerPools.delete(victim[0]);
    void terminateWorkerPool(victim[1]);
  }
}

function getTessWorker(lang: string, slot = 0): Promise<Worker> {
  const pool = getWorkerPool(lang);
  pool.lastUsed = Date.now();
  let existing = pool.workers[slot];
  if (!existing) {
    const created = createWorker(lang, 1, {
      cachePath: TESS_CACHE_DIR,
      logger: () => {},
    });
    created.then(
      () => {
        pool.ready[slot] = true;
      },
      () => {
        if (pool.workers[slot] === created) pool.workers[slot] = undefined;
      }
    );
    pool.workers[slot] = created;
    existing = created;
  }
  return existing;
}

function isWorkerReady(lang: string, slot = 0): boolean {
  return getWorkerPool(lang).ready[slot] === true;
}

/**
 * Starts loading a second worker in the background. The current page keeps
 * using the already-warm worker, so this never adds startup latency to it;
 * the extra worker is picked up by later bubbles/pages once ready.
 */
function warmWorker(lang: string, slot = 1): void {
  if (slot >= OCR_WORKER_POOL_SIZE) return;
  void getTessWorker(lang, slot).catch(() => {});
}

/**
 * Initializes the OCR workers used by automatic language detection in the
 * background. This removes the one-time worker startup cost from the first
 * translated page while keeping every worker reusable for later pages.
 */
export async function prewarmTranslator(): Promise<void> {
  const languages = ["eng", "jpn", "jpn_vert", "kor", "chi_sim"];
  // One ready worker per language is enough to accept the first chapter. Do
  // not make /api/ready wait for every second slot too: that extra warm-up
  // runs in the background and cuts cold-start readiness substantially.
  await Promise.allSettled(languages.map((lang) => getTessWorker(lang)));
  if (OCR_WORKER_POOL_SIZE > 1) {
    for (const lang of languages) {
      warmWorker(lang, 1);
    }
  }
}

/**
 * Runs a task on the least-busy worker for a language. Each worker's queue is
 * serialized so `setParameters()` and `recognize()` never race, while two
 * workers can process different bubbles/pages at the same time.
 */
function runWithWorker<T>(lang: string, task: (worker: Worker) => Promise<T>): Promise<T> {
  const pool = getWorkerPool(lang);
  let slot = -1;
  for (let i = 0; i < pool.pending.length; i++) {
    if (!pool.ready[i]) continue;
    if (slot === -1 || pool.pending[i] < pool.pending[slot]) slot = i;
  }
  // Before any worker is warm, or if no ready worker exists, fall back to the
  // least-busy slot so the very first request can create its worker normally.
  if (slot === -1) {
    slot = 0;
    for (let i = 1; i < pool.pending.length; i++) {
      if (pool.pending[i] < pool.pending[slot]) slot = i;
    }
  }
  pool.pending[slot]++;

  const prev = pool.queues[slot] || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const worker = await getTessWorker(lang, slot);
      return task(worker);
    });
  pool.queues[slot] = next;

  const release = () => {
    pool.pending[slot] = Math.max(0, pool.pending[slot] - 1);
  };
  next.then(release, release);
  return next;
}

// Bounded in-memory translation cache to make re-runs instant without leaking memory.
const MAX_TRANSLATION_CACHE_ENTRIES = 4000;
const translationCache = new Map<string, { text: string; detectedLang?: string }>();

function cacheTranslation(key: string, value: { text: string; detectedLang?: string }) {
  if (translationCache.size >= MAX_TRANSLATION_CACHE_ENTRIES) {
    const oldestKey = translationCache.keys().next().value;
    if (oldestKey !== undefined) translationCache.delete(oldestKey);
  }
  translationCache.set(key, value);
}

export async function shutdownTranslator(): Promise<void> {
  const workers = Array.from(workerPools.values()).flatMap((pool) =>
    pool.workers.filter((worker): worker is Promise<Worker> => Boolean(worker))
  );
  workerPools.clear();
  await Promise.allSettled(
    workers.map(async (workerPromise) => {
      try {
        const worker = await workerPromise;
        await worker.terminate();
      } catch {
        // Worker never started or was already terminated.
      }
    })
  );
}

const LANG_NAME_MAP: Record<string, string> = {
  ja: "Japanese",
  ko: "Korean",
  zh: "Chinese",
  "zh-cn": "Chinese",
  "zh-tw": "Chinese",
  en: "English",
  bn: "Bengali",
  hi: "Hindi",
  ur: "Urdu",
  ta: "Tamil",
  te: "Telugu",
  mr: "Marathi",
  ar: "Arabic",
  fa: "Persian",
  es: "Spanish",
  pt: "Portuguese",
  fr: "French",
  de: "German",
  it: "Italian",
  ru: "Russian",
  uk: "Ukrainian",
  tr: "Turkish",
  id: "Indonesian",
  ms: "Malay",
  vi: "Vietnamese",
  th: "Thai",
  tl: "Filipino",
  pl: "Polish",
  nl: "Dutch",
};

const TARGET_NAME_TO_CODE: Record<string, string> = {
  english: "en",
  "bengali (bangla)": "bn",
  "bangla (bengali)": "bn",
  bengali: "bn",
  bangla: "bn",
  hindi: "hi",
  urdu: "ur",
  tamil: "ta",
  telugu: "te",
  marathi: "mr",
  arabic: "ar",
  persian: "fa",
  farsi: "fa",
  spanish: "es",
  portuguese: "pt",
  french: "fr",
  german: "de",
  italian: "it",
  russian: "ru",
  ukrainian: "uk",
  turkish: "tr",
  indonesian: "id",
  malay: "ms",
  vietnamese: "vi",
  thai: "th",
  "filipino (tagalog)": "tl",
  filipino: "tl",
  tagalog: "tl",
  japanese: "ja",
  korean: "ko",
  chinese: "zh-CN",
  polish: "pl",
  dutch: "nl",
};

function resolveTargetCode(targetLanguage: string): string {
  const lower = targetLanguage.trim().toLowerCase();
  if (TARGET_NAME_TO_CODE[lower]) return TARGET_NAME_TO_CODE[lower];
  if (lower.length <= 5) return lower;
  return "en";
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return (
    "#" +
    [clamp(r), clamp(g), clamp(b)]
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("")
  );
}

/**
 * Computes largest axis-aligned rectangle inside a binary mask (0 or 1) of size w x h
 * using the O(w * h) histogram largest rectangle algorithm.
 */
function findLargestInscribedRect(
  mask: Uint8Array,
  w: number,
  h: number
): { x1: number; y1: number; x2: number; y2: number; area: number } {
  const heights = new Int32Array(w);
  let best = { x1: 0, y1: 0, x2: w - 1, y2: h - 1, area: 0 };

  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      heights[x] = mask[rowOff + x] ? heights[x] + 1 : 0;
    }

    const stack: number[] = [];
    for (let x = 0; x <= w; x++) {
      const curH = x === w ? 0 : heights[x];
      while (stack.length > 0 && heights[stack[stack.length - 1]] > curH) {
        const topIdx = stack.pop()!;
        const rectH = heights[topIdx];
        const leftIdx = stack.length > 0 ? stack[stack.length - 1] + 1 : 0;
        const rightIdx = x - 1;
        const rectW = rightIdx - leftIdx + 1;
        const rectArea = rectW * rectH;
        const aspectPenalty =
          rectW / Math.max(1, rectH) > 6 || rectH / Math.max(1, rectW) > 6 ? 0.5 : 1;
        if (rectArea * aspectPenalty > best.area) {
          best = {
            x1: leftIdx,
            y1: y - rectH + 1,
            x2: rightIdx,
            y2: y,
            area: rectArea * aspectPenalty,
          };
        }
      }
      stack.push(x);
    }
  }

  return best;
}

/**
 * Erodes a binary mask by `iterations` pixels (4-neighborhood).
 */
function erodeMask(src: Uint8Array, w: number, h: number, iterations: number): Uint8Array {
  let curr = new Uint8Array(src);
  let next = new Uint8Array(w * h);

  for (let iter = 0; iter < iterations; iter++) {
    next.fill(0);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x;
        if (
          curr[idx] &&
          curr[idx - 1] &&
          curr[idx + 1] &&
          curr[idx - w] &&
          curr[idx + w]
        ) {
          next[idx] = 1;
        }
      }
    }
    const tmp = curr;
    curr = next;
    next = tmp;
  }
  return curr;
}

/**
 * Separable rectangular dilation of a binary mask with horizontal radius `rx` and vertical radius `ry`.
 */
function dilateRect(
  src: Uint8Array,
  w: number,
  h: number,
  rx: number,
  ry: number
): Uint8Array {
  const horiz = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      if (src[rowOff + x]) {
        const xStart = Math.max(0, x - rx);
        const xEnd = Math.min(w - 1, x + rx);
        for (let nx = xStart; nx <= xEnd; nx++) {
          horiz[rowOff + nx] = 1;
        }
      }
    }
  }

  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      if (horiz[y * w + x]) {
        const yStart = Math.max(0, y - ry);
        const yEnd = Math.min(h - 1, y + ry);
        for (let ny = yStart; ny <= yEnd; ny++) {
          out[ny * w + x] = 1;
        }
      }
    }
  }
  return out;
}

/**
 * Counts contiguous runs of non-zero values in a 1-D projection.
 */
function countProjectionRuns(counts: Int32Array, start: number, end: number): number {
  let runs = 0;
  let inRun = false;
  const from = Math.max(0, start);
  const to = Math.min(counts.length - 1, end);
  for (let i = from; i <= to; i++) {
    if (counts[i] > 0) {
      if (!inRun) {
        runs++;
        inRun = true;
      }
    } else {
      inRun = false;
    }
  }
  return runs;
}

/**
 * Lengths of contiguous non-empty runs in a 1-D projection, trimmed of sparse
 * fringe rows/columns (comma tails, dakuten tips, anti-aliasing) so the
 * measured body height reflects the glyph em instead of punctuation extremes.
 */
function projectionRunLengths(counts: Int32Array, start: number, end: number): number[] {
  const lengths: number[] = [];
  let runStart = -1;
  const from = Math.max(0, start);
  const to = Math.min(counts.length - 1, end);
  const pushRun = (a: number, b: number) => {
    let max = 0;
    for (let i = a; i <= b; i++) {
      if (counts[i] > max) max = counts[i];
    }
    const threshold = Math.max(2, Math.round(max * 0.12));
    let core = 0;
    for (let i = a; i <= b; i++) {
      if (counts[i] >= threshold) core++;
    }
    if (core > 0) lengths.push(core);
  };
  for (let i = from; i <= to; i++) {
    if (counts[i] > 0) {
      if (runStart < 0) runStart = i;
    } else if (runStart >= 0) {
      pushRun(runStart, i - 1);
      runStart = -1;
    }
  }
  if (runStart >= 0) pushRun(runStart, to);
  return lengths;
}

/**
 * Estimates the original lettering size and weight from a text bounding box.
 * `span` is the glyph span perpendicular to the reading direction (text height
 * for horizontal text, column width for vertical text).
 */
function estimateLetteringMetrics(
  span: number,
  runs: number,
  textPixelCount: number,
  textArea: number,
  workH: number
): { fontSize: number; lineHeight: number; fontWeight: number } {
  const safeRuns = Math.max(1, runs);
  // (n-1) line gaps at 1.2em + one glyph body at ~0.78em.
  const emPx = Math.max(1, span / (1.2 * safeRuns - 0.42));
  const fontSize = Math.max(3, Math.min(160, Math.round((emPx / Math.max(1, workH)) * 1000)));
  const density = textPixelCount / Math.max(1, textArea);
  const fontWeight = density >= 0.30 ? 700 : density >= 0.16 ? 600 : 500;
  return { fontSize, lineHeight: 1.22, fontWeight };
}

interface TextCluster {
  tMinX: number;
  tMinY: number;
  tMaxX: number;
  tMaxY: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
  pixelCount: number;
}

/**
 * Splits a single connected bubble mask (`filledFull`) into multiple sub-masks
 * when it contains two or more paired/conjoined speech bubbles (figure-8, side-by-side, diagonal, stacked),
 * while keeping wrapped lines inside a single bubble merged together.
 */
function buildSubBubblesFromMask(
  filledFull: Uint8Array,
  textMask: Uint8Array,
  bw: number,
  bh: number,
  workW: number,
  rowBubbleWidths: Int32Array,
  colBubbleHeights: Int32Array
): Array<{
  subFilled: Uint8Array;
  tMinX: number;
  tMinY: number;
  tMaxX: number;
  tMaxY: number;
  textPixelCount: number;
  subTextMask: Uint8Array;
}> {
  const rx = Math.max(4, Math.round(workW * 0.0055));
  const ry = Math.max(4, Math.round(workW * 0.0055));
  const dilated = dilateRect(textMask, bw, bh, rx, ry);

  // Overall text layout decides which dimension represents inter-word/
  // inter-column spacing when merging same-bubble fragments.
  let overallMinX = bw;
  let overallMinY = bh;
  let overallMaxX = -1;
  let overallMaxY = -1;
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      if (!textMask[y * bw + x]) continue;
      if (x < overallMinX) overallMinX = x;
      if (x > overallMaxX) overallMaxX = x;
      if (y < overallMinY) overallMinY = y;
      if (y > overallMaxY) overallMaxY = y;
    }
  }
  const overallW = Math.max(1, overallMaxX - overallMinX + 1);
  const overallH = Math.max(1, overallMaxY - overallMinY + 1);
  const verticalLayout = overallH > overallW * 1.15;

  const visited = new Uint8Array(bw * bh);
  const queue = new Int32Array(bw * bh);
  const clusters: TextCluster[] = [];

  for (let start = 0; start < bw * bh; start++) {
    if (!dilated[start] || visited[start]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;

    let tMinX = bw;
    let tMinY = bh;
    let tMaxX = -1;
    let tMaxY = -1;
    let pxCount = 0;

    while (head < tail) {
      const idx = queue[head++];
      const y = Math.floor(idx / bw);
      const x = idx - y * bw;

      if (textMask[idx]) {
        pxCount++;
        if (x < tMinX) tMinX = x;
        if (x > tMaxX) tMaxX = x;
        if (y < tMinY) tMinY = y;
        if (y > tMaxY) tMaxY = y;
      }

      if (x > 0 && dilated[idx - 1] && !visited[idx - 1]) {
        visited[idx - 1] = 1;
        queue[tail++] = idx - 1;
      }
      if (x < bw - 1 && dilated[idx + 1] && !visited[idx + 1]) {
        visited[idx + 1] = 1;
        queue[tail++] = idx + 1;
      }
      if (y > 0 && dilated[idx - bw] && !visited[idx - bw]) {
        visited[idx - bw] = 1;
        queue[tail++] = idx - bw;
      }
      if (y < bh - 1 && dilated[idx + bw] && !visited[idx + bw]) {
        visited[idx + bw] = 1;
        queue[tail++] = idx + bw;
      }
    }

    if (pxCount >= 8 && tMaxX >= tMinX && tMaxY >= tMinY) {
      clusters.push({
        tMinX,
        tMinY,
        tMaxX,
        tMaxY,
        w: tMaxX - tMinX + 1,
        h: tMaxY - tMinY + 1,
        cx: (tMinX + tMaxX) / 2,
        cy: (tMinY + tMaxY) / 2,
        pixelCount: pxCount,
      });
    }
  }

  if (clusters.length <= 1) {
    let tMinX = bw;
    let tMinY = bh;
    let tMaxX = -1;
    let tMaxY = -1;
    let pxCount = 0;
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        if (textMask[y * bw + x]) {
          pxCount++;
          if (x < tMinX) tMinX = x;
          if (x > tMaxX) tMaxX = x;
          if (y < tMinY) tMinY = y;
          if (y > tMaxY) tMaxY = y;
        }
      }
    }
    return [
      {
        subFilled: filledFull,
        tMinX,
        tMinY,
        tMaxX,
        tMaxY,
        textPixelCount: pxCount,
        subTextMask: textMask,
      },
    ];
  }

  // Detect whether there is a neck/waist constriction in `filledFull` between two clusters
  const hasSilhouettePinch = (a: TextCluster, b: TextCluster): boolean => {
    const dx = Math.abs(a.cx - b.cx);
    const dy = Math.abs(a.cy - b.cy);

    // 1. Check direct line between cluster centers (if it leaves `filledFull`, there is a concave cleft / border)
    const steps = Math.max(8, Math.ceil(Math.hypot(dx, dy)));
    for (let s = 1; s < steps; s++) {
      const t = s / steps;
      const sx = Math.min(bw - 1, Math.max(0, Math.round(a.cx + (b.cx - a.cx) * t)));
      const sy = Math.min(bh - 1, Math.max(0, Math.round(a.cy + (b.cy - a.cy) * t)));
      if (!filledFull[sy * bw + sx]) return true;
    }

    // 2. Check silhouette thickness waist/neck along primary separation axis
    if (dx >= dy) {
      const x1 = Math.max(0, Math.min(bw - 1, Math.round(Math.min(a.cx, b.cx))));
      const x2 = Math.max(0, Math.min(bw - 1, Math.round(Math.max(a.cx, b.cx))));
      if (x2 - x1 < 8) return false;
      const endH = Math.min(colBubbleHeights[x1], colBubbleHeights[x2]);
      if (endH <= 0) return false;
      let minMid = endH;
      for (let x = x1; x <= x2; x++) {
        if (colBubbleHeights[x] < minMid) minMid = colBubbleHeights[x];
      }
      return minMid < endH * 0.80;
    } else {
      const y1 = Math.max(0, Math.min(bh - 1, Math.round(Math.min(a.cy, b.cy))));
      const y2 = Math.max(0, Math.min(bh - 1, Math.round(Math.max(a.cy, b.cy))));
      if (y2 - y1 < 8) return false;
      // Measure bubble width only within the local X band enclosing both clusters so adjacent paired lobes don't skew width
      const bandX1 = Math.max(0, Math.min(a.tMinX, b.tMinX) - 14);
      const bandX2 = Math.min(bw - 1, Math.max(a.tMaxX, b.tMaxX) + 14);
      const bandWidthAt = (y: number) => {
        let count = 0;
        const rowOff = y * bw;
        for (let x = bandX1; x <= bandX2; x++) {
          if (filledFull[rowOff + x]) count++;
        }
        return count;
      };
      const endW = Math.min(bandWidthAt(y1), bandWidthAt(y2));
      if (endW <= 0) return false;
      let minMid = endW;
      for (let y = y1; y <= y2; y++) {
        const wAt = bandWidthAt(y);
        if (wAt < minMid) minMid = wAt;
      }
      return minMid < endW * 0.80;
    }
  };

  // Union-Find to merge text clusters that belong to the SAME single bubble paragraph
  const parent = clusters.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < clusters.length; i++) {
    for (let j = i + 1; j < clusters.length; j++) {
      const a = clusters[i];
      const b = clusters[j];

      const xOverlap = Math.min(a.tMaxX, b.tMaxX) - Math.max(a.tMinX, b.tMinX);
      const yOverlap = Math.min(a.tMaxY, b.tMaxY) - Math.max(a.tMinY, b.tMinY);
      const xGap = Math.max(0, Math.max(a.tMinX, b.tMinX) - Math.min(a.tMaxX, b.tMaxX));
      const yGap = Math.max(0, Math.max(a.tMinY, b.tMinY) - Math.min(a.tMaxY, b.tMaxY));

      const pinched = hasSilhouettePinch(a, b);
      if (pinched) continue;

      // Case 1: Stacked horizontal paragraph lines inside a single bubble (natural line spacing up to ~1.35x line height)
      const stackedSameParagraph =
        xOverlap >= Math.min(a.w, b.w) * 0.22 &&
        yGap <= Math.max(18, Math.min(a.h, b.h) * 1.35);

      // Case 2: Words on the same horizontal line OR vertical CJK columns in a single bubble
      const gapUnit = verticalLayout ? Math.min(a.w, b.w) : Math.min(a.h, b.h);
      const sideBySideSameBubble =
        yOverlap >= Math.min(a.h, b.h) * 0.30 &&
        xGap <= Math.max(14, gapUnit * 1.05);

      if (stackedSameParagraph || sideBySideSameBubble) {
        union(i, j);
      }
    }
  }

  // Collect final merged groups
  const groupMap = new Map<number, TextCluster>();
  for (let i = 0; i < clusters.length; i++) {
    const root = find(i);
    const c = clusters[i];
    const existing = groupMap.get(root);
    if (!existing) {
      groupMap.set(root, { ...c });
    } else {
      existing.tMinX = Math.min(existing.tMinX, c.tMinX);
      existing.tMinY = Math.min(existing.tMinY, c.tMinY);
      existing.tMaxX = Math.max(existing.tMaxX, c.tMaxX);
      existing.tMaxY = Math.max(existing.tMaxY, c.tMaxY);
      existing.w = existing.tMaxX - existing.tMinX + 1;
      existing.h = existing.tMaxY - existing.tMinY + 1;
      existing.cx = (existing.tMinX + existing.tMaxX) / 2;
      existing.cy = (existing.tMinY + existing.tMaxY) / 2;
      existing.pixelCount += c.pixelCount;
    }
  }

  const groups = Array.from(groupMap.values()).filter((g) => g.pixelCount >= 16);
  if (groups.length <= 1) {
    const g = groups[0] || {
      tMinX: 0,
      tMinY: 0,
      tMaxX: bw - 1,
      tMaxY: bh - 1,
      pixelCount: 0,
    };
    return [
      {
        subFilled: filledFull,
        tMinX: g.tMinX,
        tMinY: g.tMinY,
        tMaxX: g.tMaxX,
        tMaxY: g.tMaxY,
        textPixelCount: g.pixelCount,
        subTextMask: textMask,
      },
    ];
  }

  // Partition `filledFull` into separate lobe sub-masks by Voronoi distance to each group's bounding rect
  const subBubbles = groups.map((g) => ({
    g,
    subFilled: new Uint8Array(bw * bh),
    subTextMask: new Uint8Array(bw * bh),
    textPixelCount: 0,
  }));

  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const idx = y * bw + x;
      if (!filledFull[idx]) continue;

      let bestIdx = 0;
      let bestDist = Infinity;
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi];
        const dx = x < g.tMinX ? g.tMinX - x : x > g.tMaxX ? x - g.tMaxX : 0;
        const dy = y < g.tMinY ? g.tMinY - y : y > g.tMaxY ? y - g.tMaxY : 0;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestDist) {
          bestDist = d2;
          bestIdx = gi;
        }
      }

      subBubbles[bestIdx].subFilled[idx] = 1;
      if (textMask[idx]) {
        subBubbles[bestIdx].subTextMask[idx] = 1;
        subBubbles[bestIdx].textPixelCount++;
      }
    }
  }

  return subBubbles
    .filter((sb) => sb.textPixelCount >= 16)
    .map((sb) => ({
      subFilled: sb.subFilled,
      tMinX: sb.g.tMinX,
      tMinY: sb.g.tMinY,
      tMaxX: sb.g.tMaxX,
      tMaxY: sb.g.tMaxY,
      textPixelCount: sb.textPixelCount,
      subTextMask: sb.subTextMask,
    }));
}

/**
 * Recovers text for overlapping light speech bubbles whose outlines cross each
 * other. Each lobe is its own white component, so the graph cut runs through the
 * glyphs of one bubble. We find the natural whitespace gutter between the two
 * text bodies and give each candidate its own raw OCR crop, then tighten the
 * text/eraser bounds to the recovered ink.
 */
function refineOverlappingBubbleCrops(
  candidates: RawCandidate[],
  gray: Uint8Array,
  workW: number,
  workH: number
): void {
  const isInk = (idx: number, cand: RawCandidate): boolean => {
    const lum = gray[idx];
    return cand.isTextWhite
      ? lum >= cand.bgLuminance + 48
      : lum <= cand.bgLuminance - 48;
  };

  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i];
      const b = candidates[j];

      // Only plain dark-on-white bubbles need this recovery. Dark/colored
      // bubbles are already split by their own component masks.
      if (a.isDark || b.isDark || a.isColored || b.isColored) continue;
      if (a.isTextWhite || b.isTextWhite) continue;
      if (a.orientation !== "horizontal" || b.orientation !== "horizontal") continue;

      // Sub-bubbles of the same component already have disjoint text zones.
      if (
        a.minX === b.minX &&
        a.minY === b.minY &&
        a.maxX === b.maxX &&
        a.maxY === b.maxY
      ) {
        continue;
      }

      const overlapX = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
      const overlapY = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
      const minWidth = Math.min(a.maxX - a.minX + 1, b.maxX - b.minX + 1);
      const minHeight = Math.min(a.maxY - a.minY + 1, b.maxY - b.minY + 1);
      if (overlapX < Math.max(24, Math.round(minWidth * 0.1))) continue;
      if (overlapY < Math.round(minHeight * 0.25)) continue;

      const aCenterX = (a.textMinX + a.textMaxX) / 2;
      const bCenterX = (b.textMinX + b.textMaxX) / 2;
      if (Math.abs(aCenterX - bCenterX) < 24) continue;
      const [leftCand, rightCand] = aCenterX < bCenterX ? [a, b] : [b, a];

      const rowTop = Math.max(0, Math.min(leftCand.textMinY, rightCand.textMinY) - 3);
      const rowBottom = Math.min(
        workH - 1,
        Math.max(leftCand.textMaxY, rightCand.textMaxY) + 3
      );
      const searchStart = Math.max(
        0,
        Math.ceil((leftCand.textMinX + leftCand.textMaxX) / 2)
      );
      const searchEnd = Math.min(
        workW - 1,
        Math.floor((rightCand.textMinX + rightCand.textMaxX) / 2)
      );
      if (searchEnd - searchStart < 8) continue;

      const counts = new Int32Array(searchEnd - searchStart + 1);
      for (let y = rowTop; y <= rowBottom; y++) {
        const row = y * workW;
        for (let x = searchStart; x <= searchEnd; x++) {
          if (isInk(row + x, leftCand)) counts[x - searchStart]++;
        }
      }

      // Find the widest blank gutter between the two text bodies.
      let bestStart = -1;
      let bestLen = 0;
      let runStart = -1;
      for (let k = 0; k < counts.length; k++) {
        if (counts[k] === 0) {
          if (runStart < 0) runStart = k;
        } else if (runStart >= 0) {
          const len = k - runStart;
          if (len > bestLen) {
            bestLen = len;
            bestStart = runStart;
          }
          runStart = -1;
        }
      }
      if (runStart >= 0) {
        const len = counts.length - runStart;
        if (len > bestLen) {
          bestLen = len;
          bestStart = runStart;
        }
      }

      const countTextRows = (cand: RawCandidate): number => {
        let runs = 0;
        let inRun = false;
        for (let y = cand.textMinY; y <= cand.textMaxY; y++) {
          const row = y * workW;
          let hasInk = false;
          for (let x = cand.textMinX; x <= cand.textMaxX; x++) {
            if (isInk(row + x, cand)) {
              hasInk = true;
              break;
            }
          }
          if (hasInk && !inRun) {
            runs++;
            inRun = true;
          } else if (!hasInk) {
            inRun = false;
          }
        }
        return Math.max(1, runs);
      };

      const lineH = Math.max(
        10,
        Math.min(
          (leftCand.textMaxY - leftCand.textMinY) / countTextRows(leftCand),
          (rightCand.textMaxY - rightCand.textMinY) / countTextRows(rightCand)
        )
      );
      if (bestStart < 0 || bestLen < Math.max(5, Math.round(lineH * 0.28))) continue;
      const split = searchStart + bestStart + Math.floor(bestLen / 2);

      leftCand.ocrMinX = Math.max(0, leftCand.textMinX - 5);
      leftCand.ocrMaxX = Math.min(workW, split - 1);
      rightCand.ocrMinX = Math.max(0, split + 1);
      rightCand.ocrMaxX = Math.min(workW, rightCand.textMaxX + 5);
      const ocrTop = Math.max(0, Math.min(leftCand.textMinY, rightCand.textMinY) - 5);
      const ocrBottom = Math.min(
        workH - 1,
        Math.max(leftCand.textMaxY, rightCand.textMaxY) + 5
      );
      leftCand.ocrMinY = ocrTop;
      leftCand.ocrMaxY = ocrBottom;
      rightCand.ocrMinY = ocrTop;
      rightCand.ocrMaxY = ocrBottom;
      leftCand.useRawCrop = true;
      rightCand.useRawCrop = true;

      const tighten = (cand: RawCandidate, x1: number, x2: number) => {
        let inkMinX = x2;
        let inkMaxX = x1;
        let inkMinY = rowBottom;
        let inkMaxY = rowTop;
        for (let y = rowTop; y <= rowBottom; y++) {
          const row = y * workW;
          for (let x = x1; x <= x2; x++) {
            if (!isInk(row + x, cand)) continue;
            if (x < inkMinX) inkMinX = x;
            if (x > inkMaxX) inkMaxX = x;
            if (y < inkMinY) inkMinY = y;
            if (y > inkMaxY) inkMaxY = y;
          }
        }
        if (inkMaxX < inkMinX || inkMaxY < inkMinY) return;
        // Ignore a thin outline stroke that is the only thing left of/right of
        // the text body (the gutter already removed the neighbouring bubble).
        cand.textMinX = Math.max(0, inkMinX);
        cand.textMaxX = Math.min(workW - 1, inkMaxX);
        cand.textMinY = Math.max(0, inkMinY);
        cand.textMaxY = Math.min(workH - 1, inkMaxY);
        cand.eraseMinX = Math.max(0, Math.min(cand.eraseMinX, cand.textMinX - 3));
        cand.eraseMaxX = Math.min(
          workW - 1,
          Math.max(cand.eraseMaxX, cand.textMaxX + 3)
        );
        cand.eraseMinY = Math.max(0, Math.min(cand.eraseMinY, cand.textMinY - 3));
        cand.eraseMaxY = Math.min(
          workH - 1,
          Math.max(cand.eraseMaxY, cand.textMaxY + 3)
        );
      };

      tighten(leftCand, leftCand.ocrMinX, leftCand.ocrMaxX);
      tighten(rightCand, rightCand.ocrMinX, rightCand.ocrMaxX);
    }
  }
}

/**
 * Detects speech bubbles & narration boxes in a manga/webtoon page (including split double/paired bubbles
 * and dark/colored/light narration boxes with dark or white text).
 */
async function detectDialogueBubbles(
  imgBuffer: Buffer
): Promise<{
  candidates: RawCandidate[];
  origW: number;
  origH: number;
  workW: number;
  workH: number;
  rgb: Buffer;
  gray: Uint8Array;
}> {
  const baseSharp = sharp(imgBuffer).rotate();
  const meta = await baseSharp.metadata();
  const origW = meta.width || 800;
  const origH = meta.height || 1100;

  // Scale to working width <= 960px preserving exact aspect ratio
  const scale = origW > 960 ? 960 / origW : 1;
  const workW = Math.max(1, Math.round(origW * scale));
  const workH = Math.max(1, Math.round(origH * scale));

  const { data: rgb } = await baseSharp
    .resize(workW, workH, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const totalPixels = workW * workH;
  const gray = new Uint8Array(totalPixels);
  const chroma = new Uint8Array(totalPixels);

  for (let i = 0; i < totalPixels; i++) {
    const r = rgb[i * 3];
    const g = rgb[i * 3 + 1];
    const b = rgb[i * 3 + 2];
    gray[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    chroma[i] = Math.max(r, g, b) - Math.min(r, g, b);
  }

  // Local edge/gradient map for uniform colored narration/system boxes
  const grad = new Uint8Array(totalPixels);
  for (let y = 1; y < workH - 1; y++) {
    const row = y * workW;
    for (let x = 1; x < workW - 1; x++) {
      const idx = row + x;
      const gx = Math.abs(gray[idx + 1] - gray[idx - 1]);
      const gy = Math.abs(gray[idx + workW] - gray[idx - workW]);
      grad[idx] = Math.min(255, gx + gy);
    }
  }

  const claimed = new Uint8Array(totalPixels);
  const candidates: RawCandidate[] = [];

  const finalizeSubBubble = (
    compMinX: number,
    compMinY: number,
    bw: number,
    bh: number,
    subFilled: Uint8Array,
    subTextMask: Uint8Array,
    tMinX: number,
    tMinY: number,
    tMaxX: number,
    tMaxY: number,
    textPixelCount: number,
    passName: "light" | "dark" | "colored",
    isTextWhite: boolean,
    bgHex: string,
    bgLum: number
  ) => {
    const textSpanW = tMaxX - tMinX + 1;
    const textSpanH = tMaxY - tMinY + 1;
    if (passName === "light") {
      if (textSpanW < 12 || textSpanH < 11) return;
    } else {
      if (textSpanW < 18 || textSpanH < 14) return;
    }
    if (textSpanW > workW * 0.80 && textSpanH > workW * 0.45) return;

    const rowBubbleWidths = new Int32Array(bh);
    const colBubbleHeights = new Int32Array(bw);
    const rowTextCounts = new Int32Array(bh);
    const colTextCounts = new Int32Array(bw);
    let subFilledArea = 0;

    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        const idx = y * bw + x;
        if (subFilled[idx]) {
          subFilledArea++;
          rowBubbleWidths[y]++;
          colBubbleHeights[x]++;
          if (subTextMask[idx]) {
            rowTextCounts[y]++;
            colTextCounts[x]++;
          }
        }
      }
    }

    if (subFilledArea < 240) return;

    // Tail Trimming & Safe Inscribed Rectangle Computation
    const nonZeroRowW = Array.from(rowBubbleWidths).filter((v) => v > 0).sort((a, b) => a - b);
    const nonZeroColH = Array.from(colBubbleHeights).filter((v) => v > 0).sort((a, b) => a - b);
    const medianW = nonZeroRowW[Math.floor(nonZeroRowW.length * 0.6)] || bw;
    const medianH = nonZeroColH[Math.floor(nonZeroColH.length * 0.6)] || bh;

    let bodyMinY = 0;
    while (
      bodyMinY < tMinY &&
      rowBubbleWidths[bodyMinY] < medianW * 0.34 &&
      rowTextCounts[bodyMinY] === 0
    ) {
      bodyMinY++;
    }
    let bodyMaxY = bh - 1;
    while (
      bodyMaxY > tMaxY &&
      rowBubbleWidths[bodyMaxY] < medianW * 0.34 &&
      rowTextCounts[bodyMaxY] === 0
    ) {
      bodyMaxY--;
    }
    let bodyMinX = 0;
    while (
      bodyMinX < tMinX &&
      colBubbleHeights[bodyMinX] < medianH * 0.34 &&
      colTextCounts[bodyMinX] === 0
    ) {
      bodyMinX++;
    }
    let bodyMaxX = bw - 1;
    while (
      bodyMaxX > tMaxX &&
      colBubbleHeights[bodyMaxX] < medianH * 0.34 &&
      colTextCounts[bodyMaxX] === 0
    ) {
      bodyMaxX--;
    }

    const safeMask = erodeMask(subFilled, bw, bh, 2);
    const inscribed = findLargestInscribedRect(safeMask, bw, bh);

    const safeLocalX1 = inscribed.area > 80 ? inscribed.x1 : Math.max(bodyMinX + 2, tMinX);
    const safeLocalY1 = inscribed.area > 80 ? inscribed.y1 : Math.max(bodyMinY + 2, tMinY);
    const safeLocalX2 = inscribed.area > 80 ? inscribed.x2 : Math.min(bodyMaxX - 2, tMaxX);
    const safeLocalY2 = inscribed.area > 80 ? inscribed.y2 : Math.min(bodyMaxY - 2, tMaxY);

    if (safeLocalX2 - safeLocalX1 < 10 || safeLocalY2 - safeLocalY1 < 10) return;

    const ePad = 3;
    const eraseLocalX1 = Math.max(bodyMinX + 1, tMinX - ePad);
    const eraseLocalY1 = Math.max(bodyMinY + 1, tMinY - ePad);
    const eraseLocalX2 = Math.min(bodyMaxX - 1, tMaxX + ePad);
    const eraseLocalY2 = Math.min(bodyMaxY - 1, tMaxY + ePad);

    const bodyW = Math.max(1, bodyMaxX - bodyMinX + 1);
    const bodyH = Math.max(1, bodyMaxY - bodyMinY + 1);
    let bodyArea = 0;
    for (let y = bodyMinY; y <= bodyMaxY; y++) {
      for (let x = bodyMinX; x <= bodyMaxX; x++) {
        if (subFilled[y * bw + x]) bodyArea++;
      }
    }
    const rectangularity = bodyArea / (bodyW * bodyH);
    const shape: "ellipse" | "rectangle" = rectangularity >= 0.89 ? "rectangle" : "ellipse";

    // Orientation detection (vertical vs horizontal) via projection valleys
    let hValleys = 0;
    let inHRun = false;
    for (let y = tMinY; y <= tMaxY; y++) {
      const active = rowTextCounts[y] > 0;
      if (active && !inHRun) inHRun = true;
      else if (!active && inHRun) {
        inHRun = false;
        hValleys++;
      }
    }

    let vValleys = 0;
    let inVRun = false;
    for (let x = tMinX; x <= tMaxX; x++) {
      const active = colTextCounts[x] > 0;
      if (active && !inVRun) inVRun = true;
      else if (!active && inVRun) {
        inVRun = false;
        vValleys++;
      }
    }

    const textAspect = textSpanH / Math.max(1, textSpanW);
    const orientation: "vertical" | "horizontal" =
      textAspect > 1.25 && vValleys <= hValleys
        ? "vertical"
        : textAspect > 1.35 && vValleys >= 1 && hValleys <= 2
          ? "vertical"
          : "horizontal";

    const horizontalLineRuns = Math.max(1, countProjectionRuns(rowTextCounts, tMinY, tMaxY));
    const verticalColumnRuns = Math.max(1, countProjectionRuns(colTextCounts, tMinX, tMaxX));
    const inkRuns =
      orientation === "vertical"
        ? projectionRunLengths(colTextCounts, tMinX, tMaxX)
        : projectionRunLengths(rowTextCounts, tMinY, tMaxY);
    const sortedInkRuns = inkRuns.filter((run) => run >= 2).sort((x, y) => x - y);
    const medianInkRun =
      sortedInkRuns.length > 0
        ? sortedInkRuns[Math.floor(sortedInkRuns.length / 2)]
        : (orientation === "vertical" ? textSpanW : textSpanH) /
          (orientation === "vertical" ? verticalColumnRuns : horizontalLineRuns);
    const metrics = estimateLetteringMetrics(
      orientation === "vertical" ? textSpanW : textSpanH,
      orientation === "vertical" ? verticalColumnRuns : horizontalLineRuns,
      textPixelCount,
      textSpanW * textSpanH,
      workH
    );

    candidates.push({
      minX: compMinX,
      minY: compMinY,
      maxX: compMinX + bw - 1,
      maxY: compMinY + bh - 1,
      area: subFilledArea,
      isDark: passName === "dark",
      isColored: passName === "colored",
      isTextWhite,
      bgHex,
      bgLuminance: bgLum,
      textMinX: compMinX + tMinX,
      textMinY: compMinY + tMinY,
      textMaxX: compMinX + tMaxX,
      textMaxY: compMinY + tMaxY,
      safeMinX: compMinX + safeLocalX1,
      safeMinY: compMinY + safeLocalY1,
      safeMaxX: compMinX + safeLocalX2,
      safeMaxY: compMinY + safeLocalY2,
      eraseMinX: compMinX + eraseLocalX1,
      eraseMinY: compMinY + eraseLocalY1,
      eraseMaxX: compMinX + eraseLocalX2,
      eraseMaxY: compMinY + eraseLocalY2,
      shape,
      orientation,
      textPixelCount,
      fontSize: metrics.fontSize,
      lineHeight: metrics.lineHeight,
      fontWeight: metrics.fontWeight,
      inkHeight: medianInkRun,
      cropW: bw,
      cropH: bh,
      filledMask: subFilled,
    });
  };

  const runPass = (passName: "light" | "dark" | "colored", rawMask: Uint8Array) => {
    const mask = erodeMask(rawMask, workW, workH, 1);
    const visited = new Uint8Array(totalPixels);
    const queue = new Int32Array(totalPixels);

    for (let start = 0; start < totalPixels; start++) {
      if (!mask[start] || visited[start] || claimed[start]) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      visited[start] = 1;

      let minX = workW;
      let minY = workH;
      let maxX = 0;
      let maxY = 0;
      let area = 0;
      let edgeTouches = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;

      const compIndices: number[] = [];

      while (head < tail) {
        const idx = queue[head++];
        compIndices.push(idx);
        area++;

        const y = Math.floor(idx / workW);
        const x = idx - y * workW;

        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;

        if (x <= 2 || x >= workW - 3 || y <= 2 || y >= workH - 3) {
          edgeTouches++;
        }

        sumR += rgb[idx * 3];
        sumG += rgb[idx * 3 + 1];
        sumB += rgb[idx * 3 + 2];

        if (x > 0) {
          const n = idx - 1;
          if (mask[n] && !visited[n]) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        }
        if (x < workW - 1) {
          const n = idx + 1;
          if (mask[n] && !visited[n]) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        }
        if (y > 0) {
          const n = idx - workW;
          if (mask[n] && !visited[n]) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        }
        if (y < workH - 1) {
          const n = idx + workW;
          if (mask[n] && !visited[n]) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;

      // Dark & colored passes must meet stricter size minimums to avoid hair/clothing highlight noise
      const minDimW =
        passName === "light"
          ? Math.max(18, Math.round(workW * 0.018))
          : Math.max(28, Math.round(workW * 0.030));
      const minDimH =
        passName === "light"
          ? Math.max(18, Math.round(workW * 0.018))
          : Math.max(24, Math.round(workW * 0.025));
      const minArea = passName === "light" ? 280 : 620;
      if (bw < minDimW || bh < minDimH || area < minArea) continue;

      // Reject giant open page backgrounds / panel gutters
      if (bw > workW * 0.92 && bh > workW * 0.72) continue;
      if (area > workW * workW * 0.55) continue;
      if (edgeTouches > 22 && area > workW * workW * 0.16 && (bh > workW * 0.75 || bw > workW * 0.90)) {
        continue;
      }

      const aspect = bw / bh;
      if (aspect > 8.5 || aspect < 0.11) continue;

      // Flood-fill outside in padded crop to isolate strictly interior holes (text strokes!)
      const pad = 1;
      const cropW = bw + pad * 2;
      const cropH = bh + pad * 2;
      const bgMask = new Uint8Array(cropW * cropH);

      for (const idx of compIndices) {
        const y = Math.floor(idx / workW) - minY + pad;
        const x = idx - Math.floor(idx / workW) * workW - minX + pad;
        bgMask[y * cropW + x] = 1;
      }

      const outside = new Uint8Array(cropW * cropH);
      const qCrop = new Int32Array(cropW * cropH);
      let cHead = 0;
      let cTail = 0;
      outside[0] = 1;
      qCrop[cTail++] = 0;

      while (cHead < cTail) {
        const cIdx = qCrop[cHead++];
        const cy = Math.floor(cIdx / cropW);
        const cx = cIdx - cy * cropW;

        if (cx > 0 && !bgMask[cIdx - 1] && !outside[cIdx - 1]) {
          outside[cIdx - 1] = 1;
          qCrop[cTail++] = cIdx - 1;
        }
        if (cx < cropW - 1 && !bgMask[cIdx + 1] && !outside[cIdx + 1]) {
          outside[cIdx + 1] = 1;
          qCrop[cTail++] = cIdx + 1;
        }
        if (cy > 0 && !bgMask[cIdx - cropW] && !outside[cIdx - cropW]) {
          outside[cIdx - cropW] = 1;
          qCrop[cTail++] = cIdx - cropW;
        }
        if (cy < cropH - 1 && !bgMask[cIdx + cropW] && !outside[cIdx + cropW]) {
          outside[cIdx + cropW] = 1;
          qCrop[cTail++] = cIdx + cropW;
        }
      }

      const avgR = sumR / area;
      const avgG = sumG / area;
      const avgB = sumB / area;
      const bgLum = Math.round(0.299 * avgR + 0.587 * avgG + 0.114 * avgB);

      const filledFull = new Uint8Array(bw * bh);
      const darkTextMask = new Uint8Array(bw * bh);
      const lightTextMask = new Uint8Array(bw * bh);
      const rowBubbleWidths = new Int32Array(bh);
      const colBubbleHeights = new Int32Array(bw);

      let filledArea = 0;
      let darkTextPx = 0;
      let lightTextPx = 0;

      for (let y = 0; y < bh; y++) {
        for (let x = 0; x < bw; x++) {
          const cIdx = (y + pad) * cropW + (x + pad);
          if (!outside[cIdx]) {
            const bIdx = y * bw + x;
            filledFull[bIdx] = 1;
            filledArea++;
            rowBubbleWidths[y]++;
            colBubbleHeights[x]++;

            if (!bgMask[cIdx]) {
              const gIdx = (minY + y) * workW + (minX + x);
              const pxLum = gray[gIdx];
              if (bgLum - pxLum >= (passName === "colored" ? 36 : 46)) {
                darkTextMask[bIdx] = 1;
                darkTextPx++;
              } else if (pxLum - bgLum >= (passName === "colored" ? 42 : 58)) {
                lightTextMask[bIdx] = 1;
                lightTextPx++;
              }
            }
          }
        }
      }

      // Pick dominant text polarity (supports white text on dark OR colored narration boxes!)
      const isTextWhite =
        passName === "dark"
          ? true
          : passName === "light"
            ? false
            : lightTextPx > darkTextPx;
      const textPixelCount = isTextWhite ? lightTextPx : darkTextPx;
      const textMask = isTextWhite ? lightTextMask : darkTextMask;

      const minTextPx = passName === "light" ? 20 : 34;
      if (textPixelCount < minTextPx) continue;
      const textDensity = textPixelCount / Math.max(1, filledArea);
      if (textDensity < 0.012 || textDensity > 0.56) continue;

      const solidity = filledArea / (bw * bh);
      if (passName === "dark" && solidity < 0.50) continue;
      if (passName === "colored" && solidity < 0.52) continue;
      if (solidity < 0.24) continue; // Diagonal paired bubbles can have ~0.28 solidity!

      const sampledBgHex = rgbToHex(avgR, avgG, avgB);
      // Keep a pure-white fast path only when the sampled colour is genuinely
      // white; otherwise use the real bubble tint so the eraser blends in.
      const bgHex =
        passName === "light" && bgLum >= 248
          ? "#ffffff"
          : sampledBgHex;

      // Mark component pixels claimed
      for (const idx of compIndices) {
        claimed[idx] = 1;
      }

      // Automatically split double / paired / conjoined speech bubbles into individual lobes
      const subBubbles = buildSubBubblesFromMask(
        filledFull,
        textMask,
        bw,
        bh,
        workW,
        rowBubbleWidths,
        colBubbleHeights
      );

      for (const sb of subBubbles) {
        finalizeSubBubble(
          minX,
          minY,
          bw,
          bh,
          sb.subFilled,
          sb.subTextMask,
          sb.tMinX,
          sb.tMinY,
          sb.tMaxX,
          sb.tMaxY,
          sb.textPixelCount,
          passName,
          isTextWhite,
          bgHex,
          bgLum
        );
      }
    }
  };

  // Pass 1: Light/white speech bubbles
  const lightMask = new Uint8Array(totalPixels);
  for (let i = 0; i < totalPixels; i++) {
    if (gray[i] >= 224 && chroma[i] <= 42) lightMask[i] = 1;
  }
  runPass("light", lightMask);

  // Pass 2: Dark/black inner-thought bubbles & dark narration frames
  const darkMask = new Uint8Array(totalPixels);
  for (let i = 0; i < totalPixels; i++) {
    if (!claimed[i] && gray[i] <= 56 && chroma[i] <= 42) darkMask[i] = 1;
  }
  runPass("dark", darkMask);

  // Pass 3: Colored/tinted narration boxes, manhwa status/system boxes & shaded captions
  const coloredMask = new Uint8Array(totalPixels);
  for (let i = 0; i < totalPixels; i++) {
    if (!claimed[i] && grad[i] < 22 && gray[i] >= 58 && gray[i] < 224) {
      coloredMask[i] = 1;
    }
  }
  runPass("colored", coloredMask);

  // Remove outer panel frames that enclose smaller inner bubble candidates
  const filteredCandidates = candidates.filter((outer, i) => {
    for (let j = 0; j < candidates.length; j++) {
      if (i === j) continue;
      const inner = candidates[j];
      const interX1 = Math.max(outer.safeMinX, inner.safeMinX);
      const interY1 = Math.max(outer.safeMinY, inner.safeMinY);
      const interX2 = Math.min(outer.safeMaxX, inner.safeMaxX);
      const interY2 = Math.min(outer.safeMaxY, inner.safeMaxY);
      if (interX2 > interX1 && interY2 > interY1) {
        const interArea = (interX2 - interX1) * (interY2 - interY1);
        const innerArea =
          (inner.safeMaxX - inner.safeMinX) * (inner.safeMaxY - inner.safeMinY);
        const outerArea =
          (outer.safeMaxX - outer.safeMinX) * (outer.safeMaxY - outer.safeMinY);
        if (interArea / Math.max(1, innerArea) > 0.72 && outerArea > innerArea * 2.5) {
          return false;
        }
      }
    }
    return true;
  });

  refineOverlappingBubbleCrops(filteredCandidates, gray, workW, workH);

  return { candidates: filteredCandidates, origW, origH, workW, workH, rgb, gray };
}

/**
 * Prepares a clean, masked, inverted-if-needed, upscaled crop of a single bubble's text for Tesseract OCR.
 */
async function prepareBubbleCropForOCR(
  imgBuffer: Buffer,
  gray: Uint8Array,
  cand: RawCandidate,
  origW: number,
  origH: number,
  workW: number,
  workH: number
): Promise<Buffer> {
  const scaleX = origW / workW;
  const scaleY = origH / workH;

  let rawGray: Uint8Array;
  let cropW: number;
  let cropH: number;
  let left: number;
  let top: number;

  if (origW === workW && origH === workH) {
    left = Math.max(0, cand.ocrMinX ?? cand.textMinX - 4);
    top = Math.max(0, cand.ocrMinY ?? cand.textMinY - 4);
    const right = Math.min(origW, cand.ocrMaxX ?? cand.textMaxX + 5);
    const bottom = Math.min(origH, cand.ocrMaxY ?? cand.textMaxY + 5);
    cropW = Math.max(1, right - left);
    cropH = Math.max(1, bottom - top);
    rawGray = new Uint8Array(cropW * cropH);
    for (let y = 0; y < cropH; y++) {
      const srcRow = (top + y) * origW + left;
      rawGray.set(gray.subarray(srcRow, srcRow + cropW), y * cropW);
    }
  } else {
    left = Math.max(0, Math.floor((cand.ocrMinX ?? cand.textMinX - 4) * scaleX));
    top = Math.max(0, Math.floor((cand.ocrMinY ?? cand.textMinY - 4) * scaleY));
    const right = Math.min(origW, Math.ceil((cand.ocrMaxX ?? cand.textMaxX + 5) * scaleX));
    const bottom = Math.min(origH, Math.ceil((cand.ocrMaxY ?? cand.textMaxY + 5) * scaleY));
    cropW = Math.max(1, right - left);
    cropH = Math.max(1, bottom - top);
    const { data } = await sharp(imgBuffer)
      .rotate()
      .extract({ left, top, width: cropW, height: cropH })
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    rawGray = data;
  }

  const cleaned = Buffer.alloc(cropW * cropH);
  for (let y = 0; y < cropH; y++) {
    const wy = Math.min(cand.cropH - 1, Math.max(0, Math.floor((top + y) / scaleY) - cand.minY));
    for (let x = 0; x < cropW; x++) {
      const wx = Math.min(cand.cropW - 1, Math.max(0, Math.floor((left + x) / scaleX) - cand.minX));
      const inBubble = cand.filledMask[wy * cand.cropW + wx] === 1;
      const val = rawGray[y * cropW + x];
      if (!inBubble && !cand.useRawCrop) {
        cleaned[y * cropW + x] = 255;
      } else if (cand.isTextWhite) {
        cleaned[y * cropW + x] = 255 - val;
      } else {
        cleaned[y * cropW + x] = val;
      }
    }
  }

  let targetScale = cropH < 160 ? Math.min(3, Math.ceil(300 / cropH)) : cropH < 250 ? 2 : 1;
  if (cropW * targetScale < 24) {
    targetScale = Math.max(targetScale, Math.ceil(24 / Math.max(1, cropW)));
  }

  let pipeline = sharp(cleaned, {
    raw: { width: cropW, height: cropH, channels: 1 },
  });

  if (targetScale > 1) {
    pipeline = pipeline.resize(cropW * targetScale, cropH * targetScale, {
      kernel: sharp.kernel.cubic,
    });
  }

  return pipeline
    .sharpen({ sigma: 0.65 })
    .normalise()
    .extend({
      top: 28,
      bottom: 28,
      left: 28,
      right: 28,
      background: { r: 255, g: 255, b: 255 },
    })
    .png()
    .toBuffer();
}

/**
 * Checks if OCR output is genuine dialogue/narration vs artwork noise or watermarks.
 */
function isValidDialogueText(
  rawText: string,
  confidence: number,
  isDark = false,
  isColored = false,
  strictMode = false
): boolean {
  const cleaned = rawText.replace(/\s+/g, " ").trim();
  if (!cleaned) return false;

  if (isColored && confidence < 48 && cleaned.length < 12) return false;

  const kanaMatches = cleaned.match(/[\u3040-\u30ff]/g) || [];
  const hanMatches = cleaned.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || [];
  const hangulMatches = cleaned.match(/[\uac00-\ud7af]/g) || [];
  const cjkCount = kanaMatches.length + hanMatches.length + hangulMatches.length;

  const latinWords = cleaned.match(/[a-zA-Z]{2,}/g) || [];
  const latinChars = latinWords.join("").length;
  const totalMeaningful = cjkCount + latinChars;

  if (cjkCount === 0 && latinWords.length === 0) return false;

  if (strictMode) {
    if (confidence < 58) return false;
    if (cjkCount > 0) {
      if (cjkCount < 2) return false;
    } else {
      const realWords = cleaned.match(/[a-zA-Z]{3,}/g) || [];
      if (latinWords.length < 2 && realWords.length === 0) return false;
      if (latinChars < 4) return false;
    }
  } else {
    // Only allow ultra-short 1-2 char tokens inside clean bright speech bubbles with high confidence
    if (cjkCount >= 1 && cjkCount <= 2 && latinChars === 0) {
      if (isDark || confidence < 66) return false;
    } else if (cjkCount === 0 && latinChars === 2) {
      if (isDark || confidence < 68 || !/^(no|go|ok|hi|oh|ah|so|we|me|he|up)$/i.test(latinWords[0])) {
        return false;
      }
    } else if (cjkCount === 0 && latinWords.length === 1 && latinChars === 3) {
      // Reject stray 3-letter artwork hits like "ENN" unless high confidence or punctuation (!?)
      if (confidence < 72 && !/[!?…]/.test(cleaned)) return false;
    } else if (cjkCount < 2 && latinChars < 3) {
      return false;
    }
  }

  if (isDark && confidence < 52 && cjkCount < 3 && latinChars < 4) {
    return false;
  }

  // Reject artwork scratches misread with stray pipes/quotes/slashes/brackets
  const artifactSymbols = (cleaned.match(/[|_\\/=^~`<>[\]"]/g) || []).length;
  if (artifactSymbols >= 1 && totalMeaningful < 8) {
    return false;
  }
  if (artifactSymbols >= 2 && cleaned.length < 24) {
    return false;
  }

  // Reject digit-letter OCR hallucinations like "0M", "A TNE o 0M wane RY" (keep valid ordinals like 1st/2nd/3rd/4th)
  const mixedAlnum = cleaned.match(/\b(?:\d+[A-Za-z]+|[A-Za-z]+\d+[A-Za-z]*)\b/g) || [];
  const badMixedAlnum = mixedAlnum.filter((tok) => !/^\d+(?:st|nd|rd|th)$/i.test(tok));
  if (badMixedAlnum.length > 0 && cleaned.length < 40) {
    return false;
  }

  // Reject fragmented single-letter artwork noise lines ("A TNE o 0M wane RY")
  if (cjkCount === 0) {
    const tokens = cleaned.split(/\s+/).filter(Boolean);
    const singleTokens = tokens.filter((t) => /^[A-Za-z]$/.test(t));
    if (singleTokens.length >= 2 && singleTokens.filter((t) => !/^(I|a)$/i.test(t)).length >= 1) {
      return false;
    }
    if (
      tokens.length >= 3 &&
      tokens.filter((t) => /^[A-Z]{1,2}$/.test(t) && !/^(I|IN|IS|IT|IF|TO|OF|OR|ON|NO|GO|SO|UP|WE|ME|HE|MY|DO|BE|AT|AS|BY|AN|AM)$/i.test(t)).length >= 2 &&
      confidence < 78
    ) {
      return false;
    }
  }

  // Reject mixed Latin+CJK OCR hallucination (e.g. "HUH?AM ツヅツ PHONE2UDDEN しレツ")
  if (latinChars >= 2 && cjkCount >= 1) {
    if (!(latinChars > cjkCount * 8 || cjkCount > latinChars * 8)) {
      return false;
    }
  }

  if (confidence < 32 && totalMeaningful < 4) return false;

  // Strip normal punctuation before measuring gibberish ratio
  const withoutPunc = cleaned.replace(/[\s.,!?;:'"()[\]\-~…—・。、！？「」『』]+/g, "");
  if (withoutPunc.length > 3 && totalMeaningful / withoutPunc.length < 0.52) {
    return false;
  }

  const lower = cleaned.toLowerCase();
  const watermarkRegex =
    /(https?:\/\/|www\.|\.com|\.net|\.org|\.gg|discord\.gg|asura\s*scans|reaper\s*scans|flame\s*scans|luminous\s*scans|manga\s*dex|toomics|webtoons\.com|read\s*first\s*at)/i;
  if (watermarkRegex.test(lower)) {
    return false;
  }

  return true;
}

/**
 * Cleans up classic comic-font English OCR glitches (`| CAME` -> `I CAME`, `1S` -> `IS`, `1 CAN` -> `I CAN`).
 */
function fixComicEnglishOCR(text: string): string {
  return text
    .replace(/^\[[A-Za-z]{0,2}\s+/g, "")
    .replace(/^[ \t]*[\\/]+[ \t]*/gm, "")
    .replace(/^[ \t]*\|(?=[ \t]+[A-Za-z])/gm, "I")
    .replace(/[ \t]*[\\/|]+[ \t]*$/gm, "")
    .replace(/\s+\]$/g, "")
    .replace(/(^|[\s"'(\[])\|(?=\s+[a-zA-Z'’]|['’][a-zA-Z])/g, "$1I")
    .replace(/\s+\|\s+/g, " I ")
    .replace(/^\|+\s*/, "")
    .replace(/\s*\|+$/, "")
    .replace(
      /\b1(?=\s+(?:AM|ARE|CAN|COULD|DID|DO|DON'T|GOT|HAD|HAVE|JUST|KNEW|KNOW|LIKE|MEAN|MUST|NEED|SAW|SEE|SHOULD|THINK|THOUGHT|TRIED|WANT|WAS|WILL|WOULD|WON'T)\b)/gi,
      "I"
    )
    .replace(/\b1S\b/g, "IS")
    .replace(/\b1T('?S)?\b/g, "IT$1")
    .replace(/\b1N\b/g, "IN")
    .replace(/\b1F\b/g, "IF")
    .replace(/\.\.(?!\.)/g, "...")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function cleanOCRText(text: string, isCJK: boolean, isEnglish = false): string {
  let cleaned = text.replace(/\r/g, "\n").trim();
  if (isCJK) {
    cleaned = cleaned
      .replace(/([\u3000-\u9fff\uac00-\ud7af])\s+([\u3000-\u9fff\uac00-\ud7af])/g, "$1$2")
      .replace(/([\u3000-\u9fff\uac00-\ud7af])\s+([\u3000-\u9fff\uac00-\ud7af])/g, "$1$2")
      .replace(/\n+/g, "");
  } else {
    cleaned = cleaned.replace(/\s+/g, " ").trim();
    if (isEnglish) {
      cleaned = fixComicEnglishOCR(cleaned);
    }
  }
  return cleaned;
}

function detectScriptFromText(text: string): "ja" | "ko" | "zh" | "en" | null {
  const kana = (text.match(/[\u3040-\u30ff]/g) || []).length;
  const hangul = (text.match(/[\uac00-\ud7af\u1100-\u11ff]/g) || []).length;
  const han = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (text.match(/[a-zA-Z]/g) || []).length;

  const cjkTotal = kana + hangul + han;
  if (latin > cjkTotal * 1.5 && latin >= 3) return "en";
  if (hangul >= 2 && hangul >= kana && hangul >= han) return "ko";
  if (kana >= 1 || (kana >= 1 && han >= 1 && latin <= 2)) return "ja";
  if (han >= 1 && kana === 0 && hangul === 0) return "zh";
  if (latin >= 2) return "en";
  return null;
}

/** Maps a detected source script + crop orientation to its Tesseract model. */
function tessLanguageFor(
  script: string,
  orientation: "vertical" | "horizontal"
): string {
  if (script === "ja") return orientation === "vertical" ? "jpn_vert" : "jpn";
  if (script === "zh") return orientation === "vertical" ? "jpn_vert" : "chi_sim";
  if (script === "ko") return "kor";
  return "eng";
}

async function recognizeBubble(
  cropPng: Buffer,
  sourceHint: string,
  orientation: "vertical" | "horizontal"
): Promise<{ text: string; confidence: number; script: "ja" | "ko" | "zh" | "en" }> {
  if (sourceHint === "ja") {
    const lang = orientation === "vertical" ? "jpn_vert" : "jpn";
    return runWithWorker(lang, async (w) => {
      await w.setParameters({
        user_defined_dpi: "300",
        tessedit_pageseg_mode:
          orientation === "vertical" ? PSM.SINGLE_BLOCK_VERT_TEXT : PSM.SINGLE_BLOCK,
      });
      const res = await w.recognize(cropPng);
      return {
        text: cleanOCRText(res.data.text, true),
        confidence: res.data.confidence,
        script: "ja",
      };
    });
  }

  if (sourceHint === "ko") {
    return runWithWorker("kor", async (w) => {
      await w.setParameters({ user_defined_dpi: "300", tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
      const res = await w.recognize(cropPng);
      return {
        text: cleanOCRText(res.data.text, false),
        confidence: res.data.confidence,
        script: "ko",
      };
    });
  }

  if (sourceHint === "zh") {
    const lang = orientation === "vertical" ? "jpn_vert" : "chi_sim";
    return runWithWorker(lang, async (w) => {
      await w.setParameters({
        user_defined_dpi: "300",
        tessedit_pageseg_mode:
          orientation === "vertical" ? PSM.SINGLE_BLOCK_VERT_TEXT : PSM.SINGLE_BLOCK,
      });
      const res = await w.recognize(cropPng);
      return {
        text: cleanOCRText(res.data.text, true),
        confidence: res.data.confidence,
        script: "zh",
      };
    });
  }

  if (sourceHint === "en") {
    return runWithWorker("eng", async (w) => {
      await w.setParameters({ user_defined_dpi: "300", tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
      const res = await w.recognize(cropPng);
      return {
        text: cleanOCRText(res.data.text, false, true),
        confidence: res.data.confidence,
        script: "en",
      };
    });
  }

  // Auto-detect mode
  if (orientation === "vertical") {
    return runWithWorker("jpn_vert", async (w) => {
      await w.setParameters({
        user_defined_dpi: "300",
        tessedit_pageseg_mode: PSM.SINGLE_BLOCK_VERT_TEXT,
      });
      const res = await w.recognize(cropPng);
      const text = cleanOCRText(res.data.text, true);
      const script = detectScriptFromText(text) || "ja";
      return { text, confidence: res.data.confidence, script };
    });
  }

  const probes: Array<{ tess: string; script: "ja" | "ko" | "zh" | "en"; isCJK: boolean }> = [
    { tess: "jpn", script: "ja", isCJK: true },
    { tess: "eng", script: "en", isCJK: false },
    { tess: "kor", script: "ko", isCJK: false },
    { tess: "chi_sim", script: "zh", isCJK: true },
  ];

  let best: {
    text: string;
    confidence: number;
    script: "ja" | "ko" | "zh" | "en";
    score: number;
  } | null = null;

  // Probe languages one at a time. Loading all four models concurrently is
  // what pushes small hosts over their memory limit; serial probe + LRU
  // eviction keeps only the current model resident. A confident result in the
  // model's own script stops the scan early, while ambiguous crops still get
  // every language.
  for (const p of probes) {
    let candidate = {
      text: "",
      confidence: 0,
      script: p.script as "ja" | "ko" | "zh" | "en",
      detected: null as "ja" | "ko" | "zh" | "en" | null,
      score: -100,
    };
    try {
      candidate = await runWithWorker(p.tess, async (w) => {
        await w.setParameters({ user_defined_dpi: "300", tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
        const res = await w.recognize(cropPng);
        const text = cleanOCRText(res.data.text, p.isCJK, p.script === "en");
        const detected = detectScriptFromText(text);
        let score = res.data.confidence;
        if (detected === p.script) score += 25;
        if (!isValidDialogueText(text, res.data.confidence)) score -= 75;
        // Strongly penalize CJK+Latin hallucination mixes so pure English wins cleanly
        const latinCnt = (text.match(/[a-zA-Z]/g) || []).length;
        const cjkCnt = (text.match(/[\u3040-\u9fff\uac00-\ud7af]/g) || []).length;
        if (latinCnt >= 2 && cjkCnt >= 1) score -= 85;
        return {
          text,
          confidence: res.data.confidence,
          script: detected || p.script,
          detected,
          score,
        };
      });
    } catch {
      // Leave the zero candidate in place when this model cannot load.
    }

    if (!best || candidate.score > best.score) {
      best = {
        text: candidate.text,
        confidence: candidate.confidence,
        script: candidate.script,
        score: candidate.score,
      };
    }

    if (
      candidate.detected === p.script &&
      candidate.confidence >= 80 &&
      isValidDialogueText(candidate.text, candidate.confidence)
    ) {
      break;
    }
  }

  return best ?? { text: "", confidence: 0, script: "en", score: -100 };
}

/**
 * Pass 4: Recover important unboxed narration boxes, open-border speech bubbles,
 * and haloed dialogue on unclaimed regions using sparse-text block layout analysis.
 */
async function recoverUnclaimedImportantText(
  workW: number,
  workH: number,
  rgb: Buffer,
  gray: Uint8Array,
  existingBlocks: Array<{
    cand: RawCandidate;
    originalText: string;
    confidence: number;
    script: "ja" | "ko" | "zh" | "en";
  }>,
  sourceHint: string,
  dominantScriptHint: "ja" | "ko" | "zh" | "en" | null,
  signal?: AbortSignal
): Promise<
  Array<{
    cand: RawCandidate;
    originalText: string;
    confidence: number;
    script: "ja" | "ko" | "zh" | "en";
  }>
> {
  // Determine which Tesseract worker language to use for unclaimed sparse scan
  let script: "ja" | "ko" | "zh" | "en" = "en";
  let tessLang = "eng";
  if (sourceHint === "ja" || (sourceHint === "auto" && dominantScriptHint === "ja")) {
    script = "ja";
    tessLang = "jpn";
  } else if (sourceHint === "ko" || (sourceHint === "auto" && dominantScriptHint === "ko")) {
    script = "ko";
    tessLang = "kor";
  } else if (sourceHint === "zh" || (sourceHint === "auto" && dominantScriptHint === "zh")) {
    script = "zh";
    tessLang = "chi_sim";
  } else {
    script = "en";
    tessLang = "eng";
  }

  // Create clean masked grayscale canvas where already-detected bubbles are whited out
  const maskedGray = Buffer.from(gray);
  for (const item of existingBlocks) {
    const x1 = Math.max(0, item.cand.safeMinX - 6);
    const y1 = Math.max(0, item.cand.safeMinY - 6);
    const x2 = Math.min(workW - 1, item.cand.safeMaxX + 6);
    const y2 = Math.min(workH - 1, item.cand.safeMaxY + 6);
    for (let y = y1; y <= y2; y++) {
      maskedGray.fill(255, y * workW + x1, y * workW + x2 + 1);
    }
  }

  const sliceHeight = 2200;
  const overlap = 140;
  const rawBoxes: Array<{
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    text: string;
    confidence: number;
    lineCount: number;
  }> = [];

  const overlapsExisting = (minX: number, minY: number, maxX: number, maxY: number) => {
    const checkAgainst = (c: RawCandidate) => {
      const ix1 = Math.max(minX, c.eraseMinX);
      const iy1 = Math.max(minY, c.eraseMinY);
      const ix2 = Math.min(maxX, c.eraseMaxX);
      const iy2 = Math.min(workH, Math.min(maxY, c.eraseMaxY));
      if (ix2 <= ix1 || iy2 <= iy1) return false;
      const iArea = (ix2 - ix1) * (iy2 - iy1);
      const bArea = Math.max(1, (maxX - minX) * (maxY - minY));
      const cArea = Math.max(1, (c.eraseMaxX - c.eraseMinX) * (c.eraseMaxY - c.eraseMinY));
      return iArea / Math.min(bArea, cArea) > 0.25;
    };
    return existingBlocks.some((b) => checkAgainst(b.cand));
  };

  for (let startY = 0; startY < workH; startY += sliceHeight - overlap) {
    throwIfAborted(signal);
    const h = Math.min(sliceHeight, workH - startY);
    if (h < 40) break;

    const sliceBuf = maskedGray.subarray(startY * workW, (startY + h) * workW);

    // Fast skip for solid blank white/black spacer bands between webtoon panels
    let minL = 255;
    let maxL = 0;
    for (let idx = 0; idx < sliceBuf.length; idx += 13) {
      const v = sliceBuf[idx];
      if (v < minL) minL = v;
      if (v > maxL) maxL = v;
      if (maxL - minL >= 45) break;
    }
    if (maxL - minL < 45) {
      if (startY + h >= workH) break;
      continue;
    }

    const upScale = workW <= 960 ? 1.5 : 1;
    const targetW = Math.round(workW * upScale);
    const targetH = Math.round(h * upScale);
    const slicePng = await sharp(sliceBuf, {
      raw: { width: workW, height: h, channels: 1 },
    })
      .resize(targetW, targetH, { kernel: sharp.kernel.cubic })
      .sharpen({ sigma: 0.6 })
      .normalise()
      .png()
      .toBuffer();

    const blocks = await runWithWorker(tessLang, async (w) => {
      await w.setParameters({ user_defined_dpi: "300", tessedit_pageseg_mode: PSM.SPARSE_TEXT });
      const res = await w.recognize(slicePng, undefined, { blocks: true });
      return res.data.blocks || [];
    });
    throwIfAborted(signal);

    for (const blk of blocks) {
      for (const para of blk.paragraphs || []) {
        const bbox = para.bbox;
        if (!bbox) continue;

        const minX = Math.max(0, Math.floor(bbox.x0 / upScale));
        const minY = Math.max(0, startY + Math.floor(bbox.y0 / upScale));
        const maxX = Math.min(workW - 1, Math.ceil(bbox.x1 / upScale));
        const maxY = Math.min(workH - 1, startY + Math.ceil(bbox.y1 / upScale));
        const bW = maxX - minX;
        const bH = maxY - minY;
        if (bW < 18 || bH < 10) continue;

        const cleaned = cleanOCRText(
          para.text,
          script === "ja" || script === "zh",
          script === "en"
        );
        if (!cleaned || para.confidence < 58) continue;
        if (overlapsExisting(minX, minY, maxX, maxY)) continue;

        rawBoxes.push({
          minX,
          minY,
          maxX,
          maxY,
          text: cleaned,
          confidence: para.confidence,
          lineCount: Math.max(
            1,
            Array.isArray((para as any).lines) && (para as any).lines.length > 0
              ? (para as any).lines.length
              : (para.text.match(/\n/g)?.length ?? 0) + 1
          ),
        });
      }
    }

    if (startY + h >= workH) break;
  }

  // Merge stacked sparse lines/paragraphs that belong to the same unboxed dialogue block
  rawBoxes.sort((a, b) => a.minY - b.minY || a.minX - b.minX);
  const parent = rawBoxes.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < rawBoxes.length; i++) {
    for (let j = i + 1; j < rawBoxes.length; j++) {
      const a = rawBoxes[i];
      const b = rawBoxes[j];
      const aW = a.maxX - a.minX;
      const bW = b.maxX - b.minX;
      const aH = a.maxY - a.minY;
      const bH = b.maxY - b.minY;

      const xOverlap = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
      const yGap = Math.max(0, Math.max(a.minY, b.minY) - Math.min(a.maxY, b.maxY));
      const xGap = Math.max(0, Math.max(a.minX, b.minX) - Math.min(a.maxX, b.maxX));

      // Duplicate from overlap slice OR vertically stacked lines of same unboxed dialogue
      const isDuplicate =
        xOverlap > Math.min(aW, bW) * 0.4 &&
        Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY) > Math.min(aH, bH) * 0.4;
      const isStackedLine =
        xOverlap >= Math.min(aW, bW) * 0.15 &&
        yGap <= Math.max(18, Math.min(aH, bH) * 1.45);
      const isSameRowWord =
        Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY) >= Math.min(aH, bH) * 0.4 &&
        xGap <= Math.max(14, Math.min(aH, bH) * 1.2);

      if (isDuplicate || isStackedLine || isSameRowWord) {
        union(i, j);
      }
    }
  }

  const grouped = new Map<
    number,
    Array<{
      minX: number;
      minY: number;
      maxX: number;
      maxY: number;
      text: string;
      confidence: number;
      lineCount: number;
    }>
  >();
  for (let i = 0; i < rawBoxes.length; i++) {
    const r = find(i);
    const list = grouped.get(r) || [];
    list.push(rawBoxes[i]);
    grouped.set(r, list);
  }

  const recovered: Array<{
    cand: RawCandidate;
    originalText: string;
    confidence: number;
    script: "ja" | "ko" | "zh" | "en";
  }> = [];

  for (const group of grouped.values()) {
    throwIfAborted(signal);
    let minX = workW;
    let minY = workH;
    let maxX = 0;
    let maxY = 0;
    let sumConf = 0;
    const lineHeightSamples: number[] = [];
    for (const item of group) {
      if (item.minX < minX) minX = item.minX;
      if (item.minY < minY) minY = item.minY;
      if (item.maxX > maxX) maxX = item.maxX;
      if (item.maxY > maxY) maxY = item.maxY;
      sumConf += item.confidence;
      lineHeightSamples.push((item.maxY - item.minY) / Math.max(1, item.lineCount));
    }
    lineHeightSamples.sort((a, b) => a - b);

    const bW = maxX - minX;
    const bH = maxY - minY;
    if (bW < 20 || bH < 12) continue;

    // Re-run clean SINGLE_BLOCK OCR on the merged block at 2.5x scale so multi-line text reads seamlessly
    const padCrop = 6;
    const cx1 = Math.max(0, minX - padCrop);
    const cy1 = Math.max(0, minY - padCrop);
    const cx2 = Math.min(workW - 1, maxX + padCrop);
    const cy2 = Math.min(workH - 1, maxY + padCrop);
    const cW = cx2 - cx1 + 1;
    const cH = cy2 - cy1 + 1;

    const cropBuf = Buffer.alloc(cW * cH);
    for (let y = 0; y < cH; y++) {
      maskedGray.copy(cropBuf, y * cW, (cy1 + y) * workW + cx1, (cy1 + y) * workW + cx1 + cW);
    }

    const scaleCrop = cH < 120 ? 3 : 2;
    const cropPng = await sharp(cropBuf, { raw: { width: cW, height: cH, channels: 1 } })
      .resize(cW * scaleCrop, cH * scaleCrop, { kernel: sharp.kernel.cubic })
      .sharpen({ sigma: 0.65 })
      .normalise()
      .extend({ top: 24, bottom: 24, left: 24, right: 24, background: { r: 255, g: 255, b: 255 } })
      .png()
      .toBuffer();

    const reOcr = await runWithWorker(tessLang, async (w) => {
      await w.setParameters({ user_defined_dpi: "300", tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
      const res = await w.recognize(cropPng);
      return {
        text: cleanOCRText(res.data.text, script === "ja" || script === "zh", script === "en"),
        confidence: res.data.confidence,
      };
    });
    throwIfAborted(signal);

    const finalText =
      reOcr.confidence >= 50 && reOcr.text.length >= 3
        ? reOcr.text
        : group.map((g) => g.text).join(" ");
    const finalConf = Math.max(reOcr.confidence, sumConf / group.length);

    if (!isValidDialogueText(finalText, finalConf, false, false, true)) continue;
    const charLen = finalText.replace(/\s/g, "").length;
    if (charLen <= 4 && bW > workW * 0.45) continue;

    // Sample border pixels to classify white/dark/transparent background cleanly
    let bSumR = 0;
    let bSumG = 0;
    let bSumB = 0;
    let bCount = 0;
    const sampleMargin = 3;
    const sx1 = Math.max(0, minX - sampleMargin);
    const sy1 = Math.max(0, minY - sampleMargin);
    const sx2 = Math.min(workW - 1, maxX + sampleMargin);
    const sy2 = Math.min(workH - 1, maxY + sampleMargin);

    for (let x = sx1; x <= sx2; x += 2) {
      for (const y of [sy1, sy2]) {
        const pIdx = y * workW + x;
        bSumR += rgb[pIdx * 3];
        bSumG += rgb[pIdx * 3 + 1];
        bSumB += rgb[pIdx * 3 + 2];
        bCount++;
      }
    }
    for (let y = sy1; y <= sy2; y += 2) {
      for (const x of [sx1, sx2]) {
        const pIdx = y * workW + x;
        bSumR += rgb[pIdx * 3];
        bSumG += rgb[pIdx * 3 + 1];
        bSumB += rgb[pIdx * 3 + 2];
        bCount++;
      }
    }

    const avgR = bCount ? bSumR / bCount : 255;
    const avgG = bCount ? bSumG / bCount : 255;
    const avgB = bCount ? bSumB / bCount : 255;
    const bgLum = Math.round(0.299 * avgR + 0.587 * avgG + 0.114 * avgB);
    const isDarkBg = bgLum < 80;
    const isLightBg = bgLum >= 205;

    const padX = Math.min(14, Math.round(bW * 0.08));
    const padY = Math.min(12, Math.round(bH * 0.15));
    const safeMinX = Math.max(0, minX - padX);
    const safeMinY = Math.max(0, minY - padY);
    const safeMaxX = Math.min(workW - 1, maxX + padX);
    const safeMaxY = Math.min(workH - 1, maxY + padY);

    const orientation: "vertical" | "horizontal" =
      bH > bW * 1.4 && (script === "ja" || script === "zh")
        ? "vertical"
        : "horizontal";
    const medianLineHeight =
      lineHeightSamples[Math.floor(lineHeightSamples.length / 2)] || Math.max(1, bH);
    const estimatedLineCount =
      orientation === "vertical" ? 1 : Math.max(1, Math.round(bH / Math.max(1, medianLineHeight)));
    const metrics = estimateLetteringMetrics(
      orientation === "vertical" ? bW : bH,
      estimatedLineCount,
      charLen * 12,
      Math.max(1, bW * bH),
      workH
    );

    const cand: RawCandidate = {
      minX: safeMinX,
      minY: safeMinY,
      maxX: safeMaxX,
      maxY: safeMaxY,
      area: (safeMaxX - safeMinX + 1) * (safeMaxY - safeMinY + 1),
      isDark: isDarkBg,
      isColored: !isLightBg && !isDarkBg,
      isTextWhite: isDarkBg,
      bgHex: isLightBg ? "#ffffff" : rgbToHex(avgR, avgG, avgB),
      bgLuminance: bgLum,
      textMinX: minX,
      textMinY: minY,
      textMaxX: maxX,
      textMaxY: maxY,
      safeMinX,
      safeMinY,
      safeMaxX,
      safeMaxY,
      eraseMinX: Math.max(0, minX - 4),
      eraseMinY: Math.max(0, minY - 4),
      eraseMaxX: Math.min(workW - 1, maxX + 4),
      eraseMaxY: Math.min(workH - 1, maxY + 4),
      shape: "rectangle",
      orientation,
      textPixelCount: charLen * 12,
      fontSize: metrics.fontSize,
      lineHeight: metrics.lineHeight,
      fontWeight: metrics.fontWeight,
      inkHeight: Math.max(1, Math.round(medianLineHeight * 0.62)),
      cropW: 1,
      cropH: 1,
      filledMask: new Uint8Array([1]),
    };

    const detected = detectScriptFromText(finalText) || script;
    recovered.push({
      cand,
      originalText: finalText,
      confidence: finalConf,
      script: detected,
    });
  }

  return recovered;
}

/**
 * Normalizes ALL-CAPS English comic text into natural sentence case so translators don't treat shouting as acronyms.
 */
function normalizeForTranslation(text: string): string {
  const trimmed = text.trim().replace(/^\.{2}(?!\.)/, "...");
  if (/[A-Z]{3,}/.test(trimmed) && trimmed === trimmed.toUpperCase()) {
    return trimmed
      .toLowerCase()
      .replace(/(^\s*[a-z]|[.!?]\s+[a-z])/g, (m) => m.toUpperCase())
      .replace(/\bi\b/g, "I")
      .replace(/\bi'([a-z]+)/g, "I'$1");
  }
  return trimmed;
}

/**
 * Repairs occasional ISCII Devanagari subword bleed in Bengali neural MT outputs (e.g. खल -> খল).
 */
function fixDevanagariBleedToBengali(text: string): string {
  if (!/[\u0900-\u097F]/.test(text)) return text;
  const invalidBn = new Set([
    0x0984, 0x098d, 0x098e, 0x0991, 0x0992, 0x09a9, 0x09b1, 0x09b3,
    0x09b4, 0x09b5, 0x09ba, 0x09bb, 0x09c5, 0x09c6, 0x09c9, 0x09ca,
    0x09cf, 0x09d0, 0x09d1, 0x09d2, 0x09d3, 0x09d4, 0x09d5, 0x09d6,
    0x09d8, 0x09d9, 0x09da, 0x09db, 0x09de, 0x09e4, 0x09e5,
  ]);
  return Array.from(text)
    .map((ch) => {
      const code = ch.charCodeAt(0);
      if (code >= 0x0901 && code <= 0x096f) {
        if (code === 0x0935) return "\u09AC"; // Va -> Ba
        if (code === 0x0964 || code === 0x0965) return ch; // Danda punctuation
        if (code >= 0x0950 && code <= 0x095f) return ""; // Vedic stress marks
        const bnCode = code + 0x80;
        if (!invalidBn.has(bnCode) && bnCode >= 0x0981 && bnCode <= 0x09ef) {
          return String.fromCharCode(bnCode);
        }
        return "";
      }
      return ch;
    })
    .join("");
}

// Global serialized rate-spaced runner for MyMemory + automatic cooldown if anonymous quota is hit
let mmQueueTail: Promise<void> = Promise.resolve();
let lastMmAt = 0;
let mmCooldownUntil = 0;
const providerCooldowns = new Map<string, number>();

function providerIsCooling(name: string): boolean {
  return (providerCooldowns.get(name) || 0) > Date.now();
}

function coolProvider(name: string, durationMs: number) {
  providerCooldowns.set(name, Date.now() + durationMs);
}

function scheduleMyMemory<T>(task: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    const gap = Date.now() - lastMmAt;
    if (gap < 150) {
      await new Promise((r) => setTimeout(r, 150 - gap));
    }
    lastMmAt = Date.now();
    return task();
  };
  const chained = mmQueueTail.then(run, run);
  mmQueueTail = chained.then(
    () => undefined,
    () => undefined
  );
  return chained;
}

interface TranslationResult {
  translated: string;
  detectedLang?: string;
  ok: boolean;
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error("Translation cancelled");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw abortError(signal);
}

/** Waits for a shared promise but lets this caller stop waiting when aborted. */
function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(abortError(signal));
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

function mergeAbortSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout]);

  const controller = new AbortController();
  const abort = () => controller.abort(signal.aborted ? signal.reason : timeout.reason);
  if (signal.aborted || timeout.aborted) {
    abort();
  } else {
    signal.addEventListener("abort", abort, { once: true });
    timeout.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ ok: boolean; status: number; json: any }> {
  const res = await fetch(url, {
    ...init,
    signal: mergeAbortSignals(timeoutMs, signal),
  });
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    return { ok: false, status: res.status, json: null };
  }
  try {
    return { ok: true, status: res.status, json: await res.json() };
  } catch {
    return { ok: false, status: res.status, json: null };
  }
}

function decodeTranslationEntities(input: string): string {
  return input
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
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&");
}

function sanitizeTranslatedText(raw: string, targetCode: string): string {
  let text = decodeTranslationEntities(String(raw || ""))
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200B-\u200D\uFEFF\u2060]/g, "")
    .replace(/\u00A0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (targetCode.toLowerCase().startsWith("bn")) {
    text = fixDevanagariBleedToBengali(text);
  }
  return text;
}

function normalizeLanguageCode(code: string): string {
  const lower = code.trim().toLowerCase();
  if (lower === "zh" || lower === "zh-cn" || lower === "zh-hans") return "zh-CN";
  if (lower === "zh-tw" || lower === "zh-hant") return "zh-TW";
  if (lower === "nb" || lower === "no") return "no";
  return lower;
}

const NON_LATIN_TARGETS: Record<string, RegExp> = {
  bn: /[\u0980-\u09FF]/,
  hi: /[\u0900-\u097F]/,
  mr: /[\u0900-\u097F]/,
  ar: /[\u0600-\u06FF\u0750-\u077F]/,
  ur: /[\u0600-\u06FF\u0750-\u077F]/,
  fa: /[\u0600-\u06FF\u0750-\u077F]/,
  ta: /[\u0B80-\u0BFF]/,
  te: /[\u0C00-\u0C7F]/,
  th: /[\u0E00-\u0E7F]/,
  ja: /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]/,
  ko: /[\uAC00-\uD7AF\u1100-\u11FF]/,
  zh: /[\u3400-\u4DBF\u4E00-\u9FFF]/,
  ru: /[\u0400-\u04FF]/,
  uk: /[\u0400-\u04FF]/,
};

function isAcceptableTranslation(
  candidate: string,
  sourceText: string,
  targetCode: string
): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;

  const upper = trimmed.toUpperCase();
  if (
    /MYMEMORY WARNING|YOU USED ALL AVAILABLE FREE|QUERY LENGTH LIMIT|PLEASE CONTACT THE SITE ADMIN|INVALID LANGUAGE PAIR|TOO MANY REQUESTS/i.test(
      upper
    )
  ) {
    return false;
  }

  // A translation that is byte-for-byte identical is treated as a failure,
  // unless the input is only punctuation/numbers (nothing to translate).
  if (trimmed.toLowerCase() === sourceText.trim().toLowerCase()) {
    return !/[\p{L}]/u.test(sourceText);
  }

  const targetBase = targetCode.toLowerCase().split("-")[0];
  const requiredScript = NON_LATIN_TARGETS[targetBase];

  if (requiredScript) {
    if (!requiredScript.test(trimmed) && sourceText.replace(/[^\p{L}]/gu, "").length >= 3) {
      return false;
    }
    if (targetBase === "bn") {
      if (/[\u0900-\u0963\u0966-\u097F]/.test(trimmed)) return false;
    }
    if (targetBase === "hi" || targetBase === "mr") {
      if (/[\u0980-\u09FF]/.test(trimmed)) return false;
    }
  } else {
    // Latin-script target: reject obvious wrong-script echoes / hallucinations.
    const latinCount = (trimmed.match(/[A-Za-z\u00C0-\u024F]/g) || []).length;
    const cjkCount = (trimmed.match(/[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/g) || []).length;
    const sourceLetterCount = (sourceText.match(/[\p{L}]/gu) || []).length;
    if (sourceLetterCount >= 3 && latinCount === 0) return false;
    if (cjkCount >= 2 && cjkCount > latinCount * 0.35) return false;
  }

  return true;
}

function parseGoogleTranslationPayload(json: any): {
  text: string;
  detected?: string;
} {
  if (!json) return { text: "" };

  if (!Array.isArray(json) && Array.isArray(json.sentences)) {
    return {
      text: json.sentences.map((sentence: any) => sentence?.trans || "").join(""),
      detected: typeof json.src === "string" ? json.src : undefined,
    };
  }

  if (Array.isArray(json)) {
    let text = "";
    if (Array.isArray(json[0])) {
      text = json[0]
        .map((piece: any) => (Array.isArray(piece) && typeof piece[0] === "string" ? piece[0] : ""))
        .join("");
    }
    return {
      text,
      detected: typeof json[2] === "string" ? json[2] : undefined,
    };
  }

  return { text: "" };
}

/**
 * Free, unlimited multi-provider text translation (no API keys, no Gemini quota).
 * Tries several zero-key engines in order and validates the output script so a
 * rate-limited provider can never put Chinese text in a Spanish bubble, etc.
 */
function translationDebugLog(...args: unknown[]): void {
  if (process.env.HIMARI_TRANSLATE_DEBUG === "1") {
    console.warn("[himari-translate]", ...args);
  }
}

async function translateFreeUnlimitedInner(
  text: string,
  sourceLang: string,
  targetCode: string,
  signal?: AbortSignal
): Promise<TranslationResult> {
  const cleanInput = text.replace(/\r/g, "").trim();
  if (!cleanInput) return { translated: "", ok: true };
  throwIfAborted(signal);

  const normTarget = normalizeLanguageCode(targetCode);
  const targetBase = normTarget.toLowerCase().split("-")[0];
  const normSource = normalizeLanguageCode(sourceLang);
  const sourceBase = normSource.split("-")[0];

  if (
    sourceBase !== "auto" &&
    (sourceBase === targetBase ||
      (sourceBase === "zh" && targetBase === "zh"))
  ) {
    return { translated: cleanInput, detectedLang: sourceLang, ok: true };
  }

  // Nothing translatable (punctuation, numbers, SFX symbols).
  if (!/[\p{L}\p{N}]/u.test(cleanInput)) {
    return { translated: cleanInput, detectedLang: sourceLang, ok: true };
  }

  const cacheKey = `${normSource}:${normTarget}:${cleanInput}`;
  const cached = translationCache.get(cacheKey);
  if (cached) {
    return { translated: cached.text, detectedLang: cached.detectedLang, ok: true };
  }

  const normalizedQuery = normalizeForTranslation(cleanInput);
  const sl = normSource === "auto" ? "auto" : sourceBase;
  const slProvider = sl === "auto" ? "auto" : normalizeLanguageCode(sourceBase);
  const gtl = normalizeLanguageCode(targetBase);

  const accept = (candidate: string): string | null => {
    const cleaned = sanitizeTranslatedText(candidate, targetBase);
    if (!isAcceptableTranslation(cleaned, cleanInput, normTarget)) {
      // Do not log dialogue content in production; lengths are enough to spot
      // a provider returning empty or truncated text.
      translationDebugLog(
        "rejected",
        `${sourceBase}->${targetBase}`,
        `input:${cleanInput.length} chars`,
        `output:${cleaned.length} chars`
      );
      return null;
    }
    return cleaned;
  };

  const commit = (translated: string, detectedLang?: string): TranslationResult => {
    cacheTranslation(cacheKey, { text: translated, detectedLang });
    return { translated, detectedLang, ok: true };
  };

  // Provider 1: Google Translate zero-key endpoints (best quality / broadest language coverage).
  if (!providerIsCooling("google")) {
    const googleHosts = [
      "https://translate.googleapis.com/translate_a/single?client=gtx&dt=t&dj=1",
      "https://translate.google.com/translate_a/single?client=at&dt=t&dj=1",
    ];

    for (const host of googleHosts) {
      try {
        const result = await fetchJsonWithTimeout(
          host,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
              "User-Agent":
                "AndroidTranslate/5.3.0.RC02.130475354-53000263 5.1 phone TRANSLATE_OPM5_TEST_1",
            },
            body: new URLSearchParams({ sl: slProvider, tl: gtl, q: normalizedQuery }),
          },
          9000,
          signal
        );

        if (!result.ok) {
          translationDebugLog("google non-ok", host, result.status);
          if (result.status === 429 || result.status === 403 || result.status === 400) {
            coolProvider("google", 90_000);
          }
          continue;
        }

        const parsed = parseGoogleTranslationPayload(result.json);
        const chosen = accept(parsed.text);
        if (chosen) return commit(chosen, parsed.detected);
      } catch (err) {
        if (signal?.aborted) throw abortError(signal);
        console.warn("Google translator endpoint failed, trying next provider:", err);
      }
    }
  }

  // Provider 2: Google Chrome extension dictionary endpoint.
  if (!providerIsCooling("clients5") && normalizedQuery.length <= 1600) {
    try {
      const url = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${encodeURIComponent(
        slProvider
      )}&tl=${encodeURIComponent(gtl)}&q=${encodeURIComponent(normalizedQuery)}`;
      const result = await fetchJsonWithTimeout(
        url,
        {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          },
        },
        8000,
        signal
      );

      if (result.ok) {
        let raw = "";
        let detectedLang: string | undefined;
        const json = result.json;
        if (Array.isArray(json)) {
          if (Array.isArray(json[0])) {
            raw = typeof json[0][0] === "string" ? json[0][0] : "";
            detectedLang = typeof json[0][1] === "string" ? json[0][1] : undefined;
          } else if (typeof json[0] === "string") {
            raw = json[0];
          }
        } else if (json && Array.isArray(json.sentences)) {
          raw = json.sentences.map((s: any) => s?.trans || "").join("");
          detectedLang = typeof json.src === "string" ? json.src : undefined;
        }
        const chosen = accept(raw);
        if (chosen) return commit(chosen, detectedLang);
      } else if (result.status === 429 || result.status === 403) {
        translationDebugLog("clients5 non-ok", result.status);
        coolProvider("clients5", 90_000);
      } else {
        translationDebugLog("clients5 non-ok", result.status);
      }
    } catch (err) {
      if (signal?.aborted) throw abortError(signal);
      console.warn("clients5 translator failed:", err);
    }
  }

  // Provider 3: MyMemory private neural MT. Free anonymous quota is small, so
  // it is only used for short strings and is automatically cooled down.
  if (sl !== "auto" && cleanInput.length <= 480 && Date.now() >= mmCooldownUntil) {
    const mmSl = normalizeLanguageCode(sourceBase);
    const mmTl = gtl;
    const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(
      cleanInput
    )}&langpair=${encodeURIComponent(mmSl)}|${encodeURIComponent(
      mmTl
    )}&mt=1&onlyprivate=1&de=himari.reader.app@gmail.com`;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await scheduleMyMemory(async () => {
          throwIfAborted(signal);
          const res = await fetch(mmUrl, { signal: mergeAbortSignals(9000, signal) });
          if (res.status === 429) return { throttled: true, json: null };
          if (!res.ok) {
            translationDebugLog("mymemory non-ok", res.status);
            return { throttled: false, json: null };
          }
          const json = await res.json();
          return { throttled: json?.quotaFinished === true, json };
        });

        if (result.throttled) {
          mmCooldownUntil = Date.now() + 1000 * 60 * 10;
          coolProvider("mymemory", 1000 * 60 * 10);
          break;
        }

        const json = result.json;
        if (json) {
          const matches: any[] = Array.isArray(json?.matches) ? json.matches : [];
          const neuralMatch = matches.find((m) => {
            if (!m || typeof m.translation !== "string") return false;
            return (
              m["created-by"] === "MT!" ||
              m.model === "neural" ||
              m.reference === "Machine Translation."
            );
          });

          const topResp = String(json?.responseData?.translatedText || "");
          const chosen = accept(
            (neuralMatch ? neuralMatch.translation : "") ||
              (json?.responseStatus === 200 ? topResp : "")
          );
          if (chosen) return commit(chosen, mmSl);
        }
      } catch (err) {
        if (signal?.aborted) throw abortError(signal);
        if (attempt === 1) {
          console.warn("MyMemory translator failed:", err);
        }
      }
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 350));
      }
    }
  }

  // Provider 4: Lingva public Google-backed instances.
  if (!providerIsCooling("lingva") && normalizedQuery.length <= 1600) {
    const lingvaHosts = [
      "https://lingva.ml",
      "https://lingva.garudalinux.org",
    ];
    for (const host of lingvaHosts) {
      try {
        const url = `${host}/api/v1/${encodeURIComponent(slProvider)}/${encodeURIComponent(
          gtl
        )}/${encodeURIComponent(normalizedQuery)}`;
        const result = await fetchJsonWithTimeout(
          url,
          {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            },
          },
          9000,
          signal
        );

        if (result.ok && result.json && typeof result.json.translation === "string") {
          const chosen = accept(result.json.translation);
          if (chosen) return commit(chosen, result.json.info?.detectedLanguage || undefined);
        } else if (result.status === 429) {
          translationDebugLog("lingva non-ok", host, result.status);
          coolProvider("lingva", 90_000);
          break;
        } else {
          translationDebugLog("lingva non-ok", host, result.status);
        }
      } catch (err) {
        if (signal?.aborted) throw abortError(signal);
        console.warn("Lingva translator failed:", err);
      }
    }
  }

  // Provider 5: Free Translate API (ftapi).
  if (sl !== "auto" && !providerIsCooling("ftapi")) {
    try {
      const url = `https://ftapi.pythonanywhere.com/translate?sl=${encodeURIComponent(
        slProvider
      )}&dl=${encodeURIComponent(gtl)}&text=${encodeURIComponent(normalizedQuery)}`;
      const result = await fetchJsonWithTimeout(url, {}, 8000, signal);
      if (result.ok) {
        const chosen = accept(String(result.json?.["destination-text"] || ""));
        if (chosen) {
          return commit(chosen, result.json?.["source-language"] || undefined);
        }
      } else {
        translationDebugLog("ftapi non-ok", result.status);
      }
      if (result.status === 429) coolProvider("ftapi", 90_000);
    } catch (err) {
      if (signal?.aborted) throw abortError(signal);
      console.warn("ftapi translator failed:", err);
    }
  }

  return { translated: cleanInput, detectedLang: normSource, ok: false };
}

// Outbound provider calls are cheap compared with OCR, but thousands of users
// can still exhaust the free endpoints (and local sockets). Keep a global cap
// and coalesce identical in-flight strings so duplicate bubbles share a call.
const MAX_ACTIVE_PROVIDER_REQUESTS = Math.max(
  1,
  Number.parseInt(process.env.MAX_ACTIVE_PROVIDER_REQUESTS || "24", 10) || 24
);
let activeProviderRequests = 0;

interface ProviderWaiter {
  resolve: () => void;
  reject: (error: unknown) => void;
}

const providerWaiters: ProviderWaiter[] = [];

async function acquireProviderSlot(signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (activeProviderRequests < MAX_ACTIVE_PROVIDER_REQUESTS) {
    activeProviderRequests++;
    return;
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const waiter: ProviderWaiter = {
      resolve: () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      reject: (error: unknown) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    };
    const onAbort = () => {
      const index = providerWaiters.indexOf(waiter);
      if (index >= 0) providerWaiters.splice(index, 1);
      waiter.reject(signal ? abortError(signal) : new Error("Translation cancelled"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    providerWaiters.push(waiter);
  });

  // releaseProviderSlot hands the slot directly to this waiter, so the
  // active count was not decremented while we were waiting.
  if (signal?.aborted) {
    releaseProviderSlot();
    throw abortError(signal);
  }
}

function releaseProviderSlot(): void {
  const next = providerWaiters.shift();
  if (next) {
    // Transfer the slot without changing activeProviderRequests.
    next.resolve();
  } else {
    activeProviderRequests = Math.max(0, activeProviderRequests - 1);
  }
}

const inFlightTranslations = new Map<string, Promise<TranslationResult>>();

async function translateFreeUnlimited(
  text: string,
  sourceLang: string,
  targetCode: string,
  signal?: AbortSignal
): Promise<TranslationResult> {
  const cleanInput = text.replace(/\r/g, "").trim();
  if (!cleanInput) return { translated: "", ok: true };
  throwIfAborted(signal);

  const cacheKey = `${normalizeLanguageCode(sourceLang)}:${normalizeLanguageCode(
    targetCode
  )}:${cleanInput}`;
  const cached = translationCache.get(cacheKey);
  if (cached) {
    return { translated: cached.text, detectedLang: cached.detectedLang, ok: true };
  }

  const existing = inFlightTranslations.get(cacheKey);
  if (existing) return awaitWithAbort(existing, signal);

  const promise = (async () => {
    await acquireProviderSlot(signal);
    try {
      return await translateFreeUnlimitedInner(text, sourceLang, targetCode, signal);
    } finally {
      releaseProviderSlot();
    }
  })();

  inFlightTranslations.set(cacheKey, promise);
  try {
    return await awaitWithAbort(promise, signal);
  } finally {
    if (inFlightTranslations.get(cacheKey) === promise) {
      inFlightTranslations.delete(cacheKey);
    }
  }
}

/** Lightweight runtime metrics for health/readiness endpoints. */
export function getTranslatorStats(): {
  ocrPools: Array<{ language: string; workers: number; ready: number; pending: number }>;
  translationCacheEntries: number;
  inFlightTranslations: number;
  provider: { active: number; waiting: number; max: number };
} {
  const ocrPools = Array.from(workerPools.entries()).map(([language, pool]) => ({
    language,
    workers: pool.workers.filter(Boolean).length,
    ready: pool.ready.filter(Boolean).length,
    pending: pool.pending.reduce((sum, count) => sum + count, 0),
  }));
  return {
    ocrPools,
    translationCacheEntries: translationCache.size,
    inFlightTranslations: inFlightTranslations.size,
    provider: {
      active: activeProviderRequests,
      waiting: providerWaiters.length,
      max: MAX_ACTIVE_PROVIDER_REQUESTS,
    },
  };
}

/**
 * Translates many bubbles in large ordered chunks (much faster and more
 * context-aware than one HTTP request per bubble). Falls back to individual
 * requests whenever a provider does not preserve the line boundaries.
 */
async function translateBubblesBatch(
  texts: string[],
  sourceLang: string,
  targetCode: string,
  signal?: AbortSignal
): Promise<TranslationResult[]> {
  const results: Array<TranslationResult | null> = new Array(texts.length).fill(null);
  const pending: number[] = [];
  throwIfAborted(signal);

  for (let i = 0; i < texts.length; i++) {
    const cleanInput = texts[i].replace(/\r/g, "").trim();
    if (!cleanInput) {
      results[i] = { translated: "", ok: true };
      continue;
    }
    const cacheKey = `${normalizeLanguageCode(sourceLang)}:${normalizeLanguageCode(
      targetCode
    )}:${cleanInput}`;
    const cached = translationCache.get(cacheKey);
    if (cached) {
      results[i] = { translated: cached.text, detectedLang: cached.detectedLang, ok: true };
    } else {
      pending.push(i);
    }
  }

  const chunks: number[][] = [];
  let currentChunk: number[] = [];
  let currentChars = 0;
  for (const index of pending) {
    const length = texts[index].length;
    if (
      currentChunk.length > 0 &&
      (currentChunk.length >= 8 || currentChars + length > 900)
    ) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentChars = 0;
    }
    currentChunk.push(index);
    currentChars += length + 1;
  }
  if (currentChunk.length > 0) chunks.push(currentChunk);

  for (const chunk of chunks) {
    throwIfAborted(signal);
    if (chunk.length === 1) {
      const index = chunk[0];
      results[index] = await translateFreeUnlimited(texts[index], sourceLang, targetCode, signal);
      continue;
    }

    const chunkTexts = chunk.map((index) => texts[index].replace(/\r?\n/g, " ").trim());
    const joined = chunkTexts.join("\n");
    const batchOutcome = await translateFreeUnlimited(joined, sourceLang, targetCode, signal);

    let parts: string[] = [];
    if (batchOutcome.ok) {
      parts = batchOutcome.translated
        .split(/\r?\n/)
        .map((part) => part.trim())
        .filter((part, idx, all) => part.length > 0 || (idx === 0 && all.length === 1));
    }

    if (batchOutcome.ok && parts.length === chunk.length) {
      for (let j = 0; j < chunk.length; j++) {
        const index = chunk[j];
        const part = parts[j].trim();
        const partOk =
          part.length > 0 &&
          (part.toLowerCase() !== chunkTexts[j].toLowerCase() ||
            !/[\p{L}]/u.test(chunkTexts[j])) &&
          isAcceptableTranslation(part, chunkTexts[j], targetCode);

        if (partOk) {
          const cacheKey = `${normalizeLanguageCode(sourceLang)}:${normalizeLanguageCode(
            targetCode
          )}:${texts[index].replace(/\r/g, "").trim()}`;
          cacheTranslation(cacheKey, {
            text: part,
            detectedLang: batchOutcome.detectedLang,
          });
          results[index] = {
            translated: part,
            detectedLang: batchOutcome.detectedLang,
            ok: true,
          };
        } else {
          results[index] = await translateFreeUnlimited(texts[index], sourceLang, targetCode, signal);
        }
      }
    } else {
      for (const index of chunk) {
        results[index] = await translateFreeUnlimited(texts[index], sourceLang, targetCode, signal);
      }
    }
  }

  return results.map((result) => result || { translated: "", ok: false });
}

/**
 * Full free, unlimited manga page OCR + Double-Bubble Splitting + Important Text Recovery + Translation pipeline.
 */
export async function translateMangaPageFree(
  imgBuffer: Buffer,
  targetLanguage: string,
  sourceLanguage = "auto",
  signal?: AbortSignal
): Promise<TranslationPipelineResult> {
  try {
    return await translateMangaPageFreeInner(
      imgBuffer,
      targetLanguage,
      sourceLanguage,
      signal
    );
  } finally {
    // Release language models that are no longer resident by budget instead
    // of keeping every language ever seen until the process restarts.
    enforceOcrPoolBudget();
  }
}

async function translateMangaPageFreeInner(
  imgBuffer: Buffer,
  targetLanguage: string,
  sourceLanguage = "auto",
  signal?: AbortSignal
): Promise<TranslationPipelineResult> {
  const targetCode = resolveTargetCode(targetLanguage);
  const timingStart = Date.now();
  throwIfAborted(signal);

  // 1. Detect speech bubbles & narration boxes (automatically splitting paired/double bubbles!)
  const { candidates, origW, origH, workW, workH, rgb, gray } =
    await detectDialogueBubbles(imgBuffer);
  throwIfAborted(signal);
  const timingDetect = Date.now();

  // Probe biggest dialogue bubbles FIRST so `lockedSourceLang` locks cleanly before scanning small/edge bubbles
  candidates.sort((a, b) => b.textPixelCount - a.textPixelCount || b.area - a.area);

  let lockedSourceLang = sourceLanguage;
  type RecognizedItem = {
    cand: RawCandidate;
    originalText: string;
    confidence: number;
    script: "ja" | "ko" | "zh" | "en";
  };
  const recognizedItems: RecognizedItem[] = [];

  const recognizeCandidate = async (
    cand: RawCandidate,
    hint: string
  ): Promise<RecognizedItem | null> => {
    throwIfAborted(signal);
    const cropPng = await prepareBubbleCropForOCR(imgBuffer, gray, cand, origW, origH, workW, workH);
    throwIfAborted(signal);
    let ocr = await recognizeBubble(cropPng, hint, cand.orientation);
    throwIfAborted(signal);

    if (!isValidDialogueText(ocr.text, ocr.confidence, cand.isDark, cand.isColored)) {
      // If the bubble is rotated, try the opposite orientation before giving
      // up on it. Do not re-probe every language here: the initial "auto"
      // call already probes them, and re-probing for every ambiguous bubble
      // loads all Tesseract models at once (fatal on 512 MB hosts).
      const altOrientation = cand.orientation === "vertical" ? "horizontal" : "vertical";
      const alt = await recognizeBubble(cropPng, hint, altOrientation).catch(() => null);
      if (
        alt &&
        isValidDialogueText(alt.text, alt.confidence, cand.isDark, cand.isColored) &&
        alt.confidence >= ocr.confidence
      ) {
        ocr = alt;
      }
    }

    if (!isValidDialogueText(ocr.text, ocr.confidence, cand.isDark, cand.isColored)) {
      return null;
    }

    if (process.env.HIMARI_DEBUG === "1") {
      // Keep dialogue out of production logs; lengths and geometry are enough
      // to diagnose OCR failures without recording what a reader is viewing.
      console.log("[himari-debug] recognized", {
        orientation: cand.orientation,
        confidence: Math.round(ocr.confidence),
        chars: ocr.text.length,
        safeBox: [cand.safeMinX, cand.safeMinY, cand.safeMaxX, cand.safeMaxY],
        fontSize: cand.fontSize,
      });
    }

    const detectedScript = detectScriptFromText(ocr.text);
    if (detectedScript) ocr.script = detectedScript;

    // Measure the actual glyph ink height and convert it back to an em size.
    // This stays correct for both tight and unusually loose line spacing.
    if (cand.inkHeight > 2) {
      const glyphRatio =
        ocr.script === "ja" || ocr.script === "zh"
          ? cand.orientation === "vertical"
            ? 0.88
            : 0.87
          : ocr.script === "ko"
            ? 0.87
            : 0.74;
      const measuredSize = Math.round((cand.inkHeight / glyphRatio / workH) * 1000);
      cand.fontSize = Math.max(3, Math.min(160, measuredSize));
    }

    // Near-square Japanese/Chinese blocks are ambiguous: vertical columns and
    // horizontal lines look similar in a binary mask. OCR the opposite
    // orientation too and keep the transcription Tesseract is more sure about.
    const safeW = Math.max(1, cand.safeMaxX - cand.safeMinX);
    const safeH = Math.max(1, cand.safeMaxY - cand.safeMinY);
    const ambiguousOrientation =
      safeH >= safeW * 0.85 && safeH <= safeW * 1.6;
    if (
      ambiguousOrientation &&
      (ocr.script === "ja" || ocr.script === "zh")
    ) {
      const altOrientation: "vertical" | "horizontal" =
        cand.orientation === "vertical" ? "horizontal" : "vertical";
      const alt = await recognizeBubble(cropPng, ocr.script, altOrientation).catch(
        () => null
      );
      if (process.env.HIMARI_DEBUG === "1") {
        console.log("[himari-debug] orientation compare", {
          initial: cand.orientation,
          initialConfidence: Math.round(ocr.confidence),
          alt: altOrientation,
          altConfidence: alt ? Math.round(alt.confidence) : null,
          altValid: alt
            ? isValidDialogueText(alt.text, alt.confidence, cand.isDark, cand.isColored)
            : false,
        });
      }
      if (
        alt &&
        alt.confidence >= ocr.confidence + 1.5 &&
        isValidDialogueText(alt.text, alt.confidence, cand.isDark, cand.isColored)
      ) {
        ocr = alt;
        const altDetected = detectScriptFromText(alt.text);
        if (altDetected) ocr.script = altDetected;
      }
    }

    throwIfAborted(signal);
    return {
      cand,
      originalText: ocr.text,
      confidence: ocr.confidence,
      script: ocr.script,
    };
  };

  const updateLanguageLock = (item: RecognizedItem) => {
    if (lockedSourceLang !== "auto" || item.confidence < 64) return;
    const latinWords = item.originalText.match(/[a-zA-Z]{2,}/g) || [];
    if (item.script === "en" && latinWords.length >= 2 && item.originalText.length >= 8) {
      lockedSourceLang = "en";
    } else if (
      (item.script === "ja" || item.script === "ko" || item.script === "zh") &&
      item.originalText.length >= 3
    ) {
      lockedSourceLang = item.script;
    }
  };

  // The largest bubble establishes the page language first. Once it is known,
  // the remaining bubbles can use two workers without any accuracy trade-off.
  const firstCandidate = candidates[0];
  if (firstCandidate) {
    throwIfAborted(signal);
    const firstItem = await recognizeCandidate(firstCandidate, lockedSourceLang);
    if (firstItem) {
      updateLanguageLock(firstItem);
      recognizedItems.push(firstItem);
    }
  }

  const remainingCandidates = candidates.slice(1);
  const requiredTessLanguages = new Set(
    remainingCandidates.map((cand) => tessLanguageFor(lockedSourceLang, cand.orientation))
  );
  const secondWorkersReady =
    requiredTessLanguages.size > 0 &&
    Array.from(requiredTessLanguages).every((lang) => isWorkerReady(lang, 1));
  if (
    lockedSourceLang !== "auto" &&
    OCR_WORKER_POOL_SIZE > 1 &&
    secondWorkersReady &&
    remainingCandidates.length > 0
  ) {
    let nextIndex = 0;
    const bubbleConcurrency = Math.min(2, OCR_WORKER_POOL_SIZE, remainingCandidates.length);
    await Promise.all(
      Array.from({ length: bubbleConcurrency }, async () => {
        while (nextIndex < remainingCandidates.length) {
          throwIfAborted(signal);
          const cand = remainingCandidates[nextIndex++];
          const item = await recognizeCandidate(cand, lockedSourceLang);
          if (item) recognizedItems.push(item);
        }
      })
    );
  } else {
    for (const cand of remainingCandidates) {
      throwIfAborted(signal);
      const item = await recognizeCandidate(cand, lockedSourceLang);
      if (item) {
        updateLanguageLock(item);
        recognizedItems.push(item);
      }
    }
  }
  const timingOcr = Date.now();

  // Weight dominant script by character count so long sentences outrank short bubbles
  const interimWeights: Record<string, number> = {};
  for (const item of recognizedItems) {
    interimWeights[item.script] =
      (interimWeights[item.script] || 0) + item.originalText.replace(/\s/g, "").length;
  }
  const interimDominant = Object.entries(interimWeights).sort((a, b) => b[1] - a[1])[0]?.[0] as
    | "ja"
    | "ko"
    | "zh"
    | "en"
    | undefined;

  // Warm a second OCR worker for later pages in the background. The current
  // page already used the first worker, so this never delays its OCR.
  if (OCR_WORKER_POOL_SIZE > 1) {
    const warmScript = lockedSourceLang !== "auto" ? lockedSourceLang : interimDominant;
    if (warmScript) {
      const warmLanguages = new Set(
        candidates.map((cand) => tessLanguageFor(warmScript, cand.orientation))
      );
      for (const lang of warmLanguages) warmWorker(lang, 1);
    }
  }

  // 2. Pass 4: Recover open-border speech bubbles, unboxed important narration, and haloed captions
  throwIfAborted(signal);
  try {
    const extraBlocks = await recoverUnclaimedImportantText(
      workW,
      workH,
      rgb,
      gray,
      recognizedItems,
      lockedSourceLang,
      interimDominant || null,
      signal
    );
    recognizedItems.push(...extraBlocks);
  } catch (err) {
    if (signal?.aborted) throw abortError(signal);
    console.warn("Unclaimed important-text recovery skipped:", err);
  }
  throwIfAborted(signal);
  const timingRecovery = Date.now();

  if (recognizedItems.length === 0) {
    if (process.env.HIMARI_DEBUG === "1") {
      console.log("[himari-debug] timings", {
        bubbles: 0,
        detectMs: timingDetect - timingStart,
        ocrMs: timingOcr - timingDetect,
        recoveryMs: timingRecovery - timingOcr,
        translateMs: 0,
        totalMs: Date.now() - timingStart,
      });
    }
    return {
      detectedLanguage:
        sourceLanguage !== "auto" ? LANG_NAME_MAP[sourceLanguage] || "Detected" : "No dialogue found",
      textBlocks: [],
    };
  }

  // Determine dominant script weighted by character count for reading order & display label
  const scriptCounts: Record<string, number> = {};
  for (const item of recognizedItems) {
    scriptCounts[item.script] =
      (scriptCounts[item.script] || 0) + Math.max(1, item.originalText.replace(/\s/g, "").length);
  }
  const dominantScript = Object.entries(scriptCounts).sort((a, b) => b[1] - a[1])[0][0];

  // Sort in natural reading order
  recognizedItems.sort((a, b) => {
    const rowBandA = Math.floor(a.cand.safeMinY / (workW * 0.25));
    const rowBandB = Math.floor(b.cand.safeMinY / (workW * 0.25));
    if (rowBandA !== rowBandB) return a.cand.safeMinY - b.cand.safeMinY;
    return dominantScript === "ja"
      ? b.cand.safeMinX - a.cand.safeMinX
      : a.cand.safeMinX - b.cand.safeMinX;
  });

  // 3. Translate every detected bubble & important narration block.
  //    Bubbles are translated in reading order in large chunks so the engine
  //    sees surrounding context and free-endpoint request limits are respected.
  let detectedFromTranslator: string | undefined;
  const translatedResults: Array<DetectedTextBlock | null> = new Array(recognizedItems.length).fill(null);
  const translationOutcomes: Array<TranslationResult | null> = new Array(
    recognizedItems.length
  ).fill(null);

  const translationGroups = new Map<string, number[]>();
  for (let i = 0; i < recognizedItems.length; i++) {
    const script = recognizedItems[i].script;
    const slCode = script === "zh" ? "zh-CN" : script;
    const effectiveSource = lockedSourceLang !== "auto" ? lockedSourceLang : slCode;
    const group = translationGroups.get(effectiveSource) || [];
    group.push(i);
    translationGroups.set(effectiveSource, group);
  }

  for (const [effectiveSource, indices] of translationGroups) {
    throwIfAborted(signal);
    const texts = indices.map((index) => recognizedItems[index].originalText);
    const outcomes = await translateBubblesBatch(texts, effectiveSource, targetCode, signal);
    for (let i = 0; i < indices.length; i++) {
      translationOutcomes[indices[i]] = outcomes[i] || null;
    }
  }
  throwIfAborted(signal);
  const timingTranslate = Date.now();

  if (process.env.HIMARI_DEBUG === "1") {
    console.log("[himari-debug] timings", {
      bubbles: recognizedItems.length,
      detectMs: timingDetect - timingStart,
      ocrMs: timingOcr - timingDetect,
      recoveryMs: timingRecovery - timingOcr,
      translateMs: timingTranslate - timingRecovery,
      totalMs: timingTranslate - timingStart,
    });
  }

  let failedCount = 0;

  recognizedItems.forEach((item, idx) => {
    const { cand, originalText, script } = item;
    const slCode = script === "zh" ? "zh-CN" : script;
    const effectiveSource = lockedSourceLang !== "auto" ? lockedSourceLang : slCode;
    const outcome = translationOutcomes[idx];

    let translated = outcome?.translated?.trim() || originalText;
    let status: DetectedTextBlock["translationStatus"] = "ok";

    if (!outcome || !outcome.ok) {
      status = "failed";
    } else {
      const sameTextEcho =
        translated.toLowerCase() === originalText.trim().toLowerCase();
      const sameLanguage =
        normalizeLanguageCode(effectiveSource).toLowerCase().split("-")[0] ===
        normalizeLanguageCode(targetCode).toLowerCase().split("-")[0];
      if (sameTextEcho) {
        status = sameLanguage ? "same" : "failed";
      }
    }

    if (status === "failed") {
      failedCount++;
      translated = originalText;
    }

    if (outcome?.detectedLang && !detectedFromTranslator) {
      detectedFromTranslator = outcome.detectedLang;
    }

    const toNormY = (y: number) => Math.max(0, Math.min(1000, Math.round((y / workH) * 1000)));
    const toNormX = (x: number) => Math.max(0, Math.min(1000, Math.round((x / workW) * 1000)));

    translatedResults[idx] = {
      boundingBox: [
        toNormY(cand.safeMinY),
        toNormX(cand.safeMinX),
        toNormY(cand.safeMaxY),
        toNormX(cand.safeMaxX),
      ],
      eraserBox: [
        toNormY(cand.eraseMinY),
        toNormX(cand.eraseMinX),
        toNormY(cand.eraseMaxY),
        toNormX(cand.eraseMaxX),
      ],
      originalText,
      translatedText: translated,
      textType: cand.shape === "rectangle" ? "narration" : "speech",
      backgroundColor: cand.isDark
        ? "black"
        : cand.isColored
          ? "colored"
          : "white",
      backgroundColorHex: cand.bgHex,
      textColor: cand.isTextWhite ? "white" : "black",
      orientation:
        (targetCode === "ja" || targetCode.toLowerCase().startsWith("zh")) &&
        cand.orientation === "vertical"
          ? "vertical"
          : "horizontal",
      fontSize: cand.fontSize,
      lineHeight: cand.lineHeight,
      fontWeight: cand.fontWeight,
      translationStatus: status,
    };
  });

  const translatedBlocks: DetectedTextBlock[] = translatedResults.filter(
    (b): b is DetectedTextBlock => b !== null
  );

  const displayLang =
    LANG_NAME_MAP[dominantScript.toLowerCase()] ||
    (detectedFromTranslator && LANG_NAME_MAP[detectedFromTranslator.toLowerCase()]) ||
    "Auto-Detected";

  return {
    detectedLanguage: displayLang,
    textBlocks: translatedBlocks,
    failedCount,
  };
}
