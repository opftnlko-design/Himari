import { Check, Timer } from "lucide-react";
import { formatEta, type ChapterEtaInfo } from "../lib/eta";
import { useChapterEta, usePageEta } from "./TranslationEta";

interface ChapterEtaProps {
  eta: ChapterEtaInfo;
  /** Narrow layout for the desktop page rail. */
  compact?: boolean;
  className?: string;
}

export default function ChapterEta({
  eta,
  compact = false,
  className = "",
}: ChapterEtaProps) {
  if (eta.state === "empty") return null;

  const isRunning = eta.state === "running";
  const isComplete = eta.state === "complete";

  const surface = isRunning
    ? "bg-[#ffe08a] dark:bg-[#4a3b1d]"
    : isComplete
      ? "bg-[#bff3dc] dark:bg-[#234437]"
      : "bg-[#e4dcff] dark:bg-[#35294f]";

  const statusLabel = isRunning ? "Live" : isComplete ? "Done" : "Ready";
  const statusClass = isRunning
    ? "bg-[#ffc93c] text-[#3a2430]"
    : isComplete
      ? "bg-[#6be3b5] text-[#3a2430]"
      : "bg-white text-[#3a2430] dark:bg-[#1e141a] dark:text-[#fff3df]";

  const compactDetail = isComplete
    ? eta.lastRunMs
      ? `Finished in ${formatEta(eta.lastRunMs)}`
      : "All pages translated"
    : isRunning
      ? `${eta.translated}/${eta.total} done · ${eta.active} active${
          eta.queued > 0 ? ` · ${eta.queued} queued` : ""
        }${eta.failed > 0 ? ` · ${eta.failed} failed` : ""}`
      : `${eta.total - eta.translated} page${
          eta.total - eta.translated === 1 ? "" : "s"
        } left${eta.failed > 0 ? ` · ${eta.failed} retry` : ""} · ~${formatEta(
          eta.averagePageMs
        )} each`;

  const progressBar = (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={eta.progressPct}
      className="h-2 w-full overflow-hidden rounded-full border border-[#3a2430]/25 bg-white/65 dark:border-[#f4dfca]/25 dark:bg-black/25"
    >
      <div
        className="h-full rounded-full bg-[#3a2430] transition-[width] duration-500 ease-out dark:bg-[#ffc93c]"
        style={{ width: `${eta.progressPct}%` }}
      />
    </div>
  );

  if (compact) {
    return (
      <div
        aria-label={`Chapter estimated time: ${eta.headline}. ${eta.detail}`}
        className={`hm-sk-sm rounded-2xl p-2.5 text-[#3a2430] dark:text-[#fff3df] ${surface} ${className}`}
      >
        <div className="flex items-center justify-between gap-1.5">
          <span className="inline-flex min-w-0 items-center gap-1 text-[9px] font-extrabold uppercase tracking-wider opacity-70">
            <Timer className="h-3 w-3 shrink-0" />
            <span className="truncate">Chapter ETA</span>
          </span>
          <span
            className={`shrink-0 rounded-full border border-[#3a2430] px-1.5 py-px text-[8px] font-extrabold uppercase tracking-wide ${statusClass}`}
          >
            {statusLabel}
          </span>
        </div>

        <div className="mt-1.5 font-display text-xl font-bold leading-none tabular-nums">
          {eta.headline}
        </div>
        <p className="mt-1 text-[9px] font-bold leading-snug opacity-75">
          {compactDetail}
        </p>
        <div className="mt-2">{progressBar}</div>
      </div>
    );
  }

  return (
    <div
      aria-label={`Chapter estimated time: ${eta.headline}. ${eta.detail}`}
      className={`hm-sk-sm rounded-[20px] p-3 text-[#3a2430] dark:text-[#fff3df] sm:p-3.5 ${surface} ${className}`}
    >
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border-2 border-[#3a2430] bg-white/75 text-[#3a2430] shadow-[2px_2px_0_#3a2430] dark:border-[#f4dfca] dark:bg-black/20 dark:text-[#fff3df] dark:shadow-[2px_2px_0_#0d080b]">
          {isComplete ? (
            <Check className="h-5 w-5" />
          ) : (
            <Timer className={`h-5 w-5 ${isRunning ? "animate-pulse" : ""}`} />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-[10px] font-extrabold uppercase tracking-wider opacity-70">
              Chapter estimated time
            </span>
            <span
              className={`shrink-0 rounded-full border border-[#3a2430] px-2 py-0.5 text-[9px] font-extrabold uppercase tracking-wide ${statusClass}`}
            >
              {statusLabel}
            </span>
          </div>
          <div className="mt-1 font-display text-2xl font-bold leading-none tabular-nums sm:text-[26px]">
            {eta.headline}
          </div>
        </div>
      </div>

      <p className="mt-2 text-[10px] font-bold leading-snug opacity-75 sm:text-[11px]">
        {eta.detail}
      </p>
      <div className="mt-2.5">{progressBar}</div>
    </div>
  );
}

/** Live card used anywhere inside TranslationEtaProvider. */
export function LiveChapterEta({
  compact = false,
  className = "",
}: Omit<ChapterEtaProps, "eta">) {
  const eta = useChapterEta();
  return <ChapterEta eta={eta} compact={compact} className={className} />;
}

/** Small inline headline for the header and floating dock. */
export function ChapterEtaHeadline({
  donePrefix = false,
  stripLeft = false,
  className = "",
}: {
  donePrefix?: boolean;
  stripLeft?: boolean;
  className?: string;
}) {
  const eta = useChapterEta();
  const headline = stripLeft
    ? eta.headline.replace(" left", "")
    : eta.headline;
  const text =
    donePrefix && eta.state === "complete"
      ? `done in ${eta.headline}`
      : headline;
  return <span className={className}>{text}</span>;
}

/** Per-page label that subscribes to the ticking ETA context by itself. */
export function PageEtaLabel({
  pageId,
  fallback = "Translating...",
  className = "",
}: {
  pageId: string;
  fallback?: string;
  className?: string;
}) {
  const eta = usePageEta(pageId);
  return (
    <span className={className} title={eta?.title}>
      {eta?.label ?? fallback}
    </span>
  );
}

/** Reader status text that distinguishes an active page from a queued one. */
export function PageTranslationStatusText({
  pageId,
  pageNumber,
}: {
  pageId: string;
  pageNumber: number;
}) {
  const eta = usePageEta(pageId);
  const queued = eta?.state === "queued";
  return (
    <>
      {queued ? "Queued" : "Translating"} Page {pageNumber} ·{" "}
      <span title={eta?.title}>{eta?.label ?? "..."}</span>
    </>
  );
}
