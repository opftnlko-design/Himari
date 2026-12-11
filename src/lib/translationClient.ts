import { apiUrl } from "./api";

const CLIENT_ID_KEY = "himari.client-id";
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const MAX_ATTEMPTS = 5;
const MAX_RETRY_DELAY_MS = 15_000;

let memoryClientId: string | null = null;

/** Stable per-browser ID used for fair server-side queue scheduling. */
export function getClientId(): string {
  if (memoryClientId) return memoryClientId;
  try {
    const existing = localStorage.getItem(CLIENT_ID_KEY);
    if (existing) {
      memoryClientId = existing;
      return existing;
    }
    const generated =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    localStorage.setItem(CLIENT_ID_KEY, generated);
    memoryClientId = generated;
    return generated;
  } catch {
    memoryClientId = `anon_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    return memoryClientId;
  }
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Translation cancelled", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new DOMException("Translation cancelled", "AbortError"));
    };

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(response: Response): number {
  const raw = response.headers.get("retry-after");
  if (!raw) return 0;
  const seconds = Number.parseFloat(raw);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

async function readRetryHint(response: Response): Promise<number> {
  try {
    const clone = response.clone();
    const data = await clone.json();
    const value = Number(data?.retryAfterMs);
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

/**
 * Posts a page for translation, retrying transient overload/timeout responses
 * with jittered exponential backoff. The caller's AbortSignal still cancels
 * immediately when a new batch replaces this one.
 */
export async function requestPageTranslation(
  body: {
    imageBase64: string;
    targetLanguage: string;
    sourceLanguage: string;
  },
  options: { signal: AbortSignal; priority: number }
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Himari-Client": getClientId(),
    "X-Himari-Priority": String(Math.max(0, Math.floor(options.priority))),
  };
  const payload = JSON.stringify(body);
  let lastError: unknown;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (options.signal.aborted) {
      throw new DOMException("Translation cancelled", "AbortError");
    }

    try {
      const response = await fetch(apiUrl("/api/translate"), {
        method: "POST",
        headers,
        body: payload,
        signal: options.signal,
      });

      if (!RETRYABLE_STATUS.has(response.status) || attempt === MAX_ATTEMPTS - 1) {
        return response;
      }

      const retryAfterMs = Math.max(parseRetryAfterMs(response), await readRetryHint(response));
      // Release the failed response body before opening another request.
      try {
        await response.body?.cancel();
      } catch {
        // ignore
      }

      const backoff = Math.min(
        MAX_RETRY_DELAY_MS,
        Math.max(
          500,
          retryAfterMs,
          750 * 2 ** attempt + Math.floor(Math.random() * 300)
        )
      );
      await sleepWithAbort(backoff, options.signal);
    } catch (error) {
      if (options.signal.aborted) throw error;
      lastError = error;
      if (attempt === MAX_ATTEMPTS - 1) throw error;
      const backoff = Math.min(
        MAX_RETRY_DELAY_MS,
        500 * 2 ** attempt + Math.floor(Math.random() * 300)
      );
      await sleepWithAbort(backoff, options.signal);
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Translation request failed");
}
