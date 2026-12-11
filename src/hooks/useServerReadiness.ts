import { useCallback, useEffect, useRef, useState } from "react";
import { apiUrl } from "../lib/api";
import { formatEta } from "../lib/eta";

export type ServerBootPhase = "connecting" | "waking" | "warming" | "ready";

export interface ServerReadiness {
  phase: ServerBootPhase;
  ready: boolean;
  /** A short, display-safe label for the current phase. */
  phaseLabel: string;
  /** Human-friendly explanation shown under the heading. */
  detail: string;
  /** Optional setup hint after repeated failed probes. */
  hint?: string;
  /** Estimated time until the server is ready for page translation. */
  remainingMs: number;
  /** Display string such as "~42s" or "almost ready". */
  etaLabel: string;
  progressPct: number;
  elapsedMs: number;
  takingLong: boolean;
  /** Triggers an immediate readiness probe without waiting for the next poll. */
  retry: () => void;
}

const FAST_POLL_MS = 2_000;
const SLOW_POLL_MS = 3_500;
const REQUEST_TIMEOUT_MS = 8_000;
const HISTORY_KEY = "himari-server-boot.v1";
const DEFAULT_WAKE_SECONDS = 45;
const DEFAULT_WARMUP_SECONDS = 18;
const MIN_ESTIMATE_MS = 8_000;
const MAX_ESTIMATE_MS = 4 * 60_000;
const SLOW_HINT_AFTER_MS = 75_000;

const configuredWakeSeconds = Number.parseFloat(
  import.meta.env.VITE_SERVER_WAKE_ESTIMATE_SECONDS || ""
);
const configuredWarmupSeconds = Number.parseFloat(
  import.meta.env.VITE_SERVER_WARMUP_ESTIMATE_SECONDS || ""
);
const DEFAULT_WAKE_ESTIMATE_MS =
  (Number.isFinite(configuredWakeSeconds) && configuredWakeSeconds > 0
    ? configuredWakeSeconds
    : DEFAULT_WAKE_SECONDS) * 1000;
const DEFAULT_WARMUP_ESTIMATE_MS =
  (Number.isFinite(configuredWarmupSeconds) && configuredWarmupSeconds > 0
    ? configuredWarmupSeconds
    : DEFAULT_WARMUP_SECONDS) * 1000;

type BootHistory = {
  wake: number[];
  warm: number[];
};

function median(values: number[]): number | undefined {
  const usable = values
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
  return usable.length > 0 ? usable[Math.floor(usable.length / 2)] : undefined;
}

function clampEstimate(ms: number): number {
  return Math.min(MAX_ESTIMATE_MS, Math.max(MIN_ESTIMATE_MS, ms));
}

function readHistory(): BootHistory {
  try {
    const parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) || "null");
    if (parsed && typeof parsed === "object") {
      return {
        wake: Array.isArray(parsed.wake) ? parsed.wake.filter(Number.isFinite) : [],
        warm: Array.isArray(parsed.warm) ? parsed.warm.filter(Number.isFinite) : [],
      };
    }
  } catch {
    // localStorage can be disabled or full; the default estimate still works.
  }
  return { wake: [], warm: [] };
}

function recordBoot(totalMs: number, warmMs: number): void {
  try {
    const history = readHistory();
    if (totalMs > 4_000) {
      history.wake = [...history.wake, totalMs].slice(-5);
    }
    if (warmMs > 2_000) {
      history.warm = [...history.warm, warmMs].slice(-5);
    }
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  } catch {
    // Non-essential calibration data.
  }
}

/**
 * Probes `/api/ready` immediately when the page opens. The first request is
 * also what wakes a sleeping free-tier backend, so this must stay independent
 * of the manga form and must begin as early as possible.
 */
export function useServerReadiness(): ServerReadiness {
  const [phase, setPhase] = useState<ServerBootPhase>("connecting");
  const [ready, setReady] = useState(false);
  const [showHint, setShowHint] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [clock, setClock] = useState(() => Date.now());
  const [history] = useState<BootHistory>(readHistory);

  const startedAtRef = useRef(Date.now());
  const warmupStartedAtRef = useRef<number | null>(null);
  const readyRef = useRef(false);
  const attemptRef = useRef(0);
  const gotValidResponseRef = useRef(false);
  const recordedRef = useRef(false);

  const wakeEstimateMs = clampEstimate(
    median(history.wake) ?? DEFAULT_WAKE_ESTIMATE_MS
  );
  const warmupEstimateMs = clampEstimate(
    median(history.warm) ?? DEFAULT_WARMUP_ESTIMATE_MS
  );

  useEffect(() => {
    if (readyRef.current) return;

    let cancelled = false;
    let timer: number | undefined;
    let inFlight = false;
    let controller: AbortController | null = null;

    const schedule = (delay: number) => {
      if (cancelled || readyRef.current) return;
      timer = window.setTimeout(() => void probe(), delay);
    };

    const probe = async () => {
      if (cancelled || inFlight || readyRef.current) return;
      inFlight = true;
      attemptRef.current++;

      controller = new AbortController();
      const timeout = window.setTimeout(() => controller?.abort(), REQUEST_TIMEOUT_MS);

      try {
        const response = await fetch(apiUrl("/api/ready"), {
          method: "GET",
          cache: "no-store",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });

        const text = await response.text();
        let data: any = null;
        try {
          data = JSON.parse(text);
        } catch {
          // A static-host fallback can return index.html with a 200. Treat that
          // exactly like an unreachable API rather than waiting forever.
        }

        if (cancelled) return;

        if (
          data &&
          typeof data === "object" &&
          (data.ready === true || data.warmingUp === false)
        ) {
          gotValidResponseRef.current = true;
          readyRef.current = true;
          setShowHint(false);
          setPhase("ready");
          setReady(true);
          if (!recordedRef.current) {
            recordedRef.current = true;
            const finishedAt = Date.now();
            recordBoot(
              finishedAt - startedAtRef.current,
              warmupStartedAtRef.current ? finishedAt - warmupStartedAtRef.current : 0
            );
          }
          return;
        }

        if (data && typeof data === "object" && data.warmingUp === true) {
          gotValidResponseRef.current = true;
          setShowHint(false);
          if (!warmupStartedAtRef.current) {
            warmupStartedAtRef.current = Date.now();
          }
          setPhase("warming");
          return;
        }

        // A reachable server that has not reported warmingUp is either on an
        // older build or responding with an unexpected payload. Keep polling.
        setPhase((previous) => (previous === "warming" ? previous : "waking"));
        if (
          Date.now() - startedAtRef.current > 20_000 &&
          attemptRef.current >= 3 &&
          (attemptRef.current >= 5 ||
            response.headers.get("content-type")?.includes("text/html"))
        ) {
          setShowHint(true);
        }
      } catch {
        if (cancelled) return;
        setPhase((previous) => (previous === "warming" ? previous : "waking"));
        if (
          Date.now() - startedAtRef.current > 20_000 &&
          attemptRef.current >= 3 &&
          !gotValidResponseRef.current
        ) {
          setShowHint(true);
        }
      } finally {
        window.clearTimeout(timeout);
        inFlight = false;
        if (!cancelled && !readyRef.current) {
          schedule(attemptRef.current < 5 ? FAST_POLL_MS : SLOW_POLL_MS);
        }
      }
    };

    void probe();

    return () => {
      cancelled = true;
      controller?.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [retryNonce]);

  // A one-second ticker keeps the estimate moving even when the network probe
  // is waiting on a sleeping host; it stops as soon as the server is ready.
  useEffect(() => {
    if (ready) return;
    const timer = window.setInterval(() => setClock(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [ready]);

  const now = ready ? Date.now() : clock;
  const isWarming = phase === "warming" && warmupStartedAtRef.current !== null;
  const phaseStartedAt = isWarming
    ? (warmupStartedAtRef.current as number)
    : startedAtRef.current;
  const phaseElapsedMs = Math.max(0, now - phaseStartedAt);
  const estimateMs = isWarming ? warmupEstimateMs : wakeEstimateMs;
  const elapsedMs = Math.max(0, now - startedAtRef.current);
  const remainingMs = ready ? 0 : Math.max(0, estimateMs - phaseElapsedMs);
  const progressPct = ready
    ? 100
    : Math.min(94, Math.max(5, (phaseElapsedMs / Math.max(1, estimateMs)) * 100));
  const takingLong = !ready && elapsedMs > Math.max(wakeEstimateMs * 1.8, SLOW_HINT_AFTER_MS);

  const phaseLabel =
    phase === "ready"
      ? "READY"
      : phase === "warming"
        ? "PREPARING OCR"
        : phase === "waking"
          ? "WAKING SERVER"
          : "CONNECTING";

  const detail =
    phase === "warming"
      ? "The server is awake. It is warming up the OCR language packs so your first page translates quickly."
      : phase === "waking"
        ? "The translation server was asleep. Opening Himari wakes it automatically — keep this tab open while it starts."
        : "Reaching the translation service and starting its OCR engine.";

  const hint = showHint
    ? "Still waiting for the API. If this site is on Vercel, check that VITE_API_BASE_URL points to the backend and that the backend's CORS_ORIGINS includes this site."
    : undefined;

  const retry = useCallback(() => {
    if (readyRef.current) return;
    setShowHint(false);
    setRetryNonce((value) => value + 1);
  }, []);

  return {
    phase,
    ready,
    phaseLabel,
    detail,
    hint,
    remainingMs,
    etaLabel: remainingMs <= 0 ? "almost ready" : `~${formatEta(remainingMs)}`,
    progressPct,
    elapsedMs,
    takingLong,
    retry,
  };
}
