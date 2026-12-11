import React, { useEffect, useState } from "react";
import { AlertCircle, Check, Loader2, RefreshCw, Server } from "lucide-react";
import type { ServerReadiness } from "../hooks/useServerReadiness";

interface ServerBootBannerProps {
  status: ServerReadiness;
}

function Stage({
  label,
  state,
}: {
  label: string;
  state: "pending" | "active" | "done";
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border-2 border-[#3a2430] px-2 py-0.5 text-[10px] font-bold whitespace-nowrap ${
        state === "done"
          ? "bg-[#9fe8cd] text-[#3a2430]"
          : state === "active"
            ? "bg-[#ffc93c] text-[#3a2430]"
            : "bg-[#fffaf1]/70 text-[#6b5560] dark:bg-[#2a1d24]/70 dark:text-[#c9b4bf]"
      }`}
    >
      {state === "done" ? (
        <Check className="h-3 w-3" strokeWidth={3} />
      ) : state === "active" ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : (
        <span className="h-1.5 w-1.5 rounded-full bg-current opacity-40" />
      )}
      {label}
    </span>
  );
}

export default function ServerBootBanner({ status }: ServerBootBannerProps) {
  const [visible, setVisible] = useState(false);

  // Avoid flashing a wake banner for a server that answers immediately.
  useEffect(() => {
    if (status.ready) {
      setVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setVisible(true), 450);
    return () => window.clearTimeout(timer);
  }, [status.ready]);

  if (status.ready || !visible) return null;

  const reachedServer = status.phase === "warming";
  const takingLong = status.takingLong;

  return (
    <section
      aria-label="Translation server status"
      className="w-full max-w-6xl mx-auto px-4 sm:px-6 pt-2 pb-1"
    >
      <div className="relative overflow-hidden rounded-[26px] border-[3px] border-[#3a2430] dark:border-[#f4dfca] bg-[#ffeccb] dark:bg-[#35252e] text-[#3a2430] dark:text-[#fff3df] shadow-[5px_5px_0_#3a2430] dark:shadow-[5px_5px_0_#0d080b] p-4 sm:p-5">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -right-8 -top-10 h-32 w-32 rounded-full bg-[#ffc93c]/45 dark:bg-[#ffc93c]/12"
        />

        <div className="relative flex flex-col sm:flex-row sm:items-start gap-3 sm:gap-4">
          <div className="relative h-12 w-12 sm:h-14 sm:w-14 shrink-0">
            <span className="absolute inset-0 rounded-full border-2 border-dashed border-[#3a2430]/35 dark:border-[#f4dfca]/35 hm-anim-spin" />
            <img
              src="/logo-sticker.svg"
              alt=""
              aria-hidden="true"
              width={56}
              height={56}
              className="relative h-full w-full hm-anim-bob drop-shadow-sm"
            />
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border-2 border-[#3a2430] bg-[#ffc93c] px-2.5 py-0.5 text-[10px] font-extrabold tracking-wide text-[#3a2430]">
                <Loader2 className="h-3 w-3 animate-spin" />
                {status.phaseLabel}
              </span>
              <span className="text-[11px] font-bold text-[#6b5560] dark:text-[#c9b4bf]">
                Starting the translation engine
              </span>
            </div>

            <h2 className="font-display font-bold text-lg sm:text-xl leading-tight mt-1.5">
              Waking the translation server
            </h2>
            <p className="text-[11px] sm:text-xs font-bold leading-relaxed text-[#6b5560] dark:text-[#d7c2cd] mt-1 max-w-2xl">
              {status.detail}
            </p>
          </div>

          <div
            className="flex items-center justify-between gap-3 sm:block sm:min-w-[116px] shrink-0 rounded-2xl border-[2.5px] border-[#3a2430] dark:border-[#f4dfca] bg-[#fffaf1] dark:bg-[#2a1d24] px-4 py-2 sm:py-2.5 text-left sm:text-center shadow-[3px_3px_0_#3a2430] dark:shadow-[3px_3px_0_#0d080b]"
            aria-label={`Estimated wait ${status.etaLabel}`}
          >
            <div className="font-display font-bold text-2xl sm:text-[26px] leading-none tabular-nums">
              {status.etaLabel}
            </div>
            <div className="text-[9px] sm:text-[10px] font-bold tracking-wide text-[#6b5560] dark:text-[#c9b4bf] sm:mt-1">
              ESTIMATED WAIT
            </div>
          </div>
        </div>

        <div
          role="progressbar"
          aria-label="Server startup progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(status.progressPct)}
          className="relative mt-3.5 h-3.5 overflow-hidden rounded-full border-2 border-[#3a2430] dark:border-[#f4dfca] bg-[#fffaf1] dark:bg-[#1e141a]"
        >
          <div
            style={{ width: `${status.progressPct}%` }}
            className="hm-boot-stripes h-full rounded-full bg-[#ffc93c] transition-[width] duration-700 ease-out"
          />
        </div>

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Stage
              label="Server"
              state={reachedServer ? "done" : "active"}
            />
            <Stage
              label="OCR warm-up"
              state={reachedServer ? "active" : "pending"}
            />
            <Stage label="Reader" state="pending" />
          </div>

          <div className="flex items-center gap-2 ml-auto">
            {takingLong && (
              <span className="inline-flex items-center gap-1 text-[10px] font-bold text-[#6b5560] dark:text-[#c9b4bf]">
                <AlertCircle className="h-3 w-3" />
                Still starting
              </span>
            )}
            <button
              type="button"
              onClick={status.retry}
              className="hm-btn inline-flex min-h-[34px] items-center justify-center gap-1.5 rounded-xl bg-[#fffaf1] dark:bg-[#2a1d24] px-3 py-1 text-[11px] font-display font-bold text-[#3a2430] dark:text-[#fff3df] cursor-pointer whitespace-nowrap"
            >
              <RefreshCw className="h-3 w-3" />
              Try now
            </button>
          </div>
        </div>

        {status.hint && (
          <p className="relative mt-2 flex items-start gap-1.5 text-[10px] font-bold leading-relaxed text-[#6b5560] dark:text-[#c9b4bf]">
            <Server className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            <span>{status.hint}</span>
          </p>
        )}
      </div>
    </section>
  );
}
