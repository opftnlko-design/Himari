/**
 * The production frontend can be hosted separately from the Express server
 * (for example, Vercel for the static site and Render/Fly/Railway for the API).
 *
 * Leave VITE_API_BASE_URL empty when the API is served from the same origin.
 * Set it to the API origin (no trailing slash) for a split deployment.
 */
const configuredBase = import.meta.env.VITE_API_BASE_URL?.trim() || "";
const API_BASE_URL = configuredBase.replace(/\/+$/, "");

export function apiUrl(path: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `${API_BASE_URL}${normalized}`;
}

export function proxyImageUrl(imageUrl: string, referer: string): string {
  return apiUrl(
    `/api/proxy-image?url=${encodeURIComponent(imageUrl)}&referer=${encodeURIComponent(
      referer
    )}`
  );
}

/**
 * Start DNS/TLS setup for the API as early as the JS bundle runs. A cold
 * backend should be woken by the very first readiness poll, not after fonts or
 * the rest of the app finish loading.
 */
export function primeApiConnection(): void {
  if (!API_BASE_URL || typeof document === "undefined") return;
  try {
    const origin = new URL(API_BASE_URL).origin;
    const preconnect = document.createElement("link");
    preconnect.rel = "preconnect";
    preconnect.href = origin;
    preconnect.crossOrigin = "anonymous";
    const dnsPrefetch = document.createElement("link");
    dnsPrefetch.rel = "dns-prefetch";
    dnsPrefetch.href = origin;
    document.head.append(preconnect, dnsPrefetch);
  } catch {
    // Invalid env values are reported by the boot screen's failed probes.
  }
}
