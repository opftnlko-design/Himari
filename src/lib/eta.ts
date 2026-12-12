import { MangaPage } from "../types";

/** Keep this in sync with the client worker count in App.tsx. */
const configuredPageConcurrency = Number.parseInt(
  String(import.meta.env.VITE_PAGE_CONCURRENCY || ""),
  10
);
export const PAGE_CONCURRENCY =
  Number.isFinite(configuredPageConcurrency) && configuredPageConcurrency > 0
    ? Math.min(8, configuredPageConcurrency)
    : 4;

/** Conservative cold-start estimate before the first page has finished. */
export const DEFAULT_PAGE_DURATION_MS = 8000;

const MIN_AVERAGE_PAGE_DURATION_MS = 2500;
const MAX_AVERAGE_PAGE_DURATION_MS = 45000;
const MIN_ACTIVE_REMAINING_MS = 1200;

export type PageEtaState = "done" | "active" | "queued" | "ready" | "error";

export interface PageEtaInfo {
  state: PageEtaState;
  /** Short label safe for the page rail and reader status pill. */
  label: string;
  /** Longer explanation for tooltips / accessibility. */
  title: string;
  progressPct: number;
  durationMs?: number;
  remainingMs?: number;
}

export interface ChapterRun {
  token: number;
  startedAt: number;
  finishedAt?: number;
  pageCount: number;
}

export interface ChapterEtaInfo {
  state: "empty" | "ready" | "running" | "complete";
  headline: string;
  detail: string;
  progressPct: number;
  remainingMs: number;
  averagePageMs: number;
  translated: number;
  total: number;
  active: number;
  queued: number;
  failed: number;
  lastRunMs?: number;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Coarse durations are intentionally friendly ("~18s", "1m 12s") rather than
 * pretending to have millisecond precision. Precise page durations are only
 * shown after a page has actually finished.
 */
export function formatEta(ms: number, precise = false): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1000) return "<1s";

  if (precise && ms < 10_000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }

  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
}

/**
 * Median is more robust than a mean here: one unusually tall webtoon strip or
 * one rate-limited page should not wildly skew every later estimate.
 */
export function getAveragePageDurationMs(pages: MangaPage[]): number {
  const durations = pages
    .filter((page) => page.isTranslated && page.translationDurationMs)
    .map((page) => page.translationDurationMs as number)
    .filter((duration) => duration > 0 && duration < 5 * 60_000)
    .sort((a, b) => a - b);

  if (durations.length === 0) return DEFAULT_PAGE_DURATION_MS;

  const median = durations[Math.floor(durations.length / 2)];
  const rounded = Math.round(median / 250) * 250;
  return clamp(
    rounded,
    MIN_AVERAGE_PAGE_DURATION_MS,
    MAX_AVERAGE_PAGE_DURATION_MS
  );
}

function getWorkerFinishTimes(
  activeRemainingMs: number[],
  queuedPageCount: number,
  averagePageMs: number
): number[] {
  const workers = activeRemainingMs.slice(0, PAGE_CONCURRENCY);
  while (workers.length < PAGE_CONCURRENCY) workers.push(0);

  for (let index = 0; index < queuedPageCount; index++) {
    let nextWorker = 0;
    for (let worker = 1; worker < workers.length; worker++) {
      if (workers[worker] < workers[nextWorker]) nextWorker = worker;
    }
    workers[nextWorker] += averagePageMs;
  }

  return workers;
}

function getActiveRemainingMs(
  page: MangaPage,
  now: number,
  averagePageMs: number
): number {
  const startedAt = page.translationStartedAt ?? now;
  const elapsed = Math.max(0, now - startedAt);
  return Math.max(MIN_ACTIVE_REMAINING_MS, averagePageMs - elapsed);
}

export function buildPageEtas(
  pages: MangaPage[],
  now: number
): Record<string, PageEtaInfo> {
  const averagePageMs = getAveragePageDurationMs(pages);
  const activeRemaining = pages
    .filter((page) => page.isTranslating && page.translationStartedAt)
    .slice(0, PAGE_CONCURRENCY)
    .map((page) => getActiveRemainingMs(page, now, averagePageMs));

  // Simulate the queue once so each queued page can show when it is expected
  // to finish, not just how long its OCR pass takes.
  const workerTimes = activeRemaining.slice();
  while (workerTimes.length < PAGE_CONCURRENCY) workerTimes.push(0);

  const result: Record<string, PageEtaInfo> = {};

  for (const page of pages) {
    if (page.isTranslated && !page.isTranslating) {
      const durationMs = page.translationDurationMs;
      result[page.id] = {
        state: "done",
        label: durationMs ? formatEta(durationMs, true) : "Done",
        title: durationMs
          ? `Translated in ${formatEta(durationMs, true)}.`
          : "This page is translated.",
        progressPct: 100,
        durationMs,
        remainingMs: 0,
      };
      continue;
    }

    if (page.isTranslating) {
      if (page.translationStartedAt) {
        const remainingMs = getActiveRemainingMs(
          page,
          now,
          averagePageMs
        );
        const elapsedMs = Math.max(0, now - page.translationStartedAt);
        result[page.id] = {
          state: "active",
          label: `~${formatEta(remainingMs)} left`,
          title: `Translating now — about ${formatEta(
            remainingMs
          )} remaining.`,
          progressPct: clamp(
            Math.round((elapsedMs / averagePageMs) * 100),
            5,
            95
          ),
          remainingMs,
        };
        continue;
      }

      let nextWorker = 0;
      for (let worker = 1; worker < workerTimes.length; worker++) {
        if (workerTimes[worker] < workerTimes[nextWorker]) nextWorker = worker;
      }
      workerTimes[nextWorker] += averagePageMs;
      const finishMs = workerTimes[nextWorker];

      result[page.id] = {
        state: "queued",
        label: `~${formatEta(finishMs)}`,
        title: `Queued — expected to finish in about ${formatEta(
          finishMs
        )}, including the pages ahead of it.`,
        progressPct: 0,
        remainingMs: finishMs,
      };
      continue;
    }

    if (page.error) {
      result[page.id] = {
        state: "error",
        label: "Retry",
        title: page.error,
        progressPct: 0,
      };
      continue;
    }

    result[page.id] = {
      state: "ready",
      label: `~${formatEta(averagePageMs)}`,
      title: `Estimated ${formatEta(
        averagePageMs
      )} to translate once started.`,
      progressPct: 0,
      remainingMs: averagePageMs,
    };
  }

  return result;
}

export function estimateChapterEta(
  pages: MangaPage[],
  now: number,
  chapterRun: ChapterRun | null
): ChapterEtaInfo {
  const total = pages.length;
  const averagePageMs = getAveragePageDurationMs(pages);

  if (total === 0) {
    return {
      state: "empty",
      headline: "—",
      detail: "Load a chapter to see a time estimate.",
      progressPct: 0,
      remainingMs: 0,
      averagePageMs,
      translated: 0,
      total: 0,
      active: 0,
      queued: 0,
      failed: 0,
    };
  }

  const pending = pages.filter((page) => page.isTranslating);
  const translated = pages.filter(
    (page) => page.isTranslated && !page.isTranslating
  ).length;
  const failed = pages.filter(
    (page) => !page.isTranslated && !page.isTranslating && Boolean(page.error)
  ).length;
  const activePages = pending.filter((page) => page.translationStartedAt);
  const queuedPages = pending.filter((page) => !page.translationStartedAt);
  const active = Math.min(PAGE_CONCURRENCY, activePages.length);
  const queued = queuedPages.length;
  const isRunning = pending.length > 0;
  const isComplete = !isRunning && translated === total;

  const activeRemaining = activePages
    .slice(0, PAGE_CONCURRENCY)
    .map((page) => getActiveRemainingMs(page, now, averagePageMs));

  let remainingMs = 0;
  if (isRunning) {
    const workers = getWorkerFinishTimes(
      activeRemaining,
      queuedPages.length,
      averagePageMs
    );
    remainingMs = Math.max(...workers);
  } else if (!isComplete) {
    // Not running: show what a fresh "Translate All" pass would take for the
    // pages that still need work, including failed pages the user can retry.
    const workers = getWorkerFinishTimes(
      [],
      total - translated,
      averagePageMs
    );
    remainingMs = Math.max(...workers);
  }

  const progressPct =
    total > 0 ? Math.round((translated / total) * 100) : 0;

  const lastRunMs =
    isComplete &&
    chapterRun?.finishedAt &&
    chapterRun.startedAt &&
    chapterRun.pageCount === total
      ? Math.max(1000, chapterRun.finishedAt - chapterRun.startedAt)
      : undefined;

  let headline: string;
  let detail: string;
  let state: ChapterEtaInfo["state"];

  if (isRunning) {
    state = "running";
    headline = `~${formatEta(remainingMs)} left`;
    detail = `${translated} of ${total} pages done · ${active} translating${
      queued > 0 ? ` · ${queued} queued` : ""
    }${failed > 0 ? ` · ${failed} failed` : ""}`;
  } else if (isComplete) {
    state = "complete";
    headline = lastRunMs ? formatEta(lastRunMs) : "Complete";
    detail = lastRunMs
      ? `Whole chapter finished in ${formatEta(lastRunMs)}.`
      : "All pages translated.";
  } else {
    state = "ready";
    headline = `~${formatEta(remainingMs)}`;
    detail = `${total - translated} page${
      total - translated === 1 ? "" : "s"
    } left${failed > 0 ? ` · ${failed} need retry` : ""} · ${PAGE_CONCURRENCY} at a time`;
  }

  return {
    state,
    headline,
    detail,
    progressPct,
    remainingMs,
    averagePageMs,
    translated,
    total,
    active,
    queued,
    failed,
    lastRunMs,
  };
}
