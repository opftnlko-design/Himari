import dns from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import net from "node:net";

/**
 * Shared outbound-fetch guard.
 *
 * The API accepts user supplied URLs (chapter links and image links). Without
 * validation those URLs could be used to reach internal services (SSRF), so
 * every outbound request in this app is resolved and checked first.
 */

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.google.com",
]);

const ALLOW_PRIVATE =
  process.env.HIMARI_ALLOW_PRIVATE_NETWORK === "1" ||
  process.env.HIMARI_ALLOW_PRIVATE_NETWORK === "true";

export class PublicFetchError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "PublicFetchError";
    this.status = status;
  }
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inV4Range(ip: number, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split("/");
  const bits = Number(bitsRaw);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ip & mask) === (ipv4ToInt(base) & mask);
}

const BLOCKED_V4_RANGES = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "255.255.255.255/32",
];

export function isPrivateAddress(address: string): boolean {
  let ip = address.trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);

  // IPv4-mapped IPv6 (::ffff:127.0.0.1)
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice("::ffff:".length);
    if (net.isIPv4(mapped)) return isPrivateAddress(mapped);
  }

  if (net.isIPv4(ip)) {
    const asInt = ipv4ToInt(ip);
    return BLOCKED_V4_RANGES.some((range) => inV4Range(asInt, range));
  }

  if (net.isIPv6(ip)) {
    if (ip === "::" || ip === "::1") return true;
    // Unique local, link local, multicast, documentation, discard.
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true;
    if (ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) return true;
    if (ip.startsWith("ff")) return true;
    if (ip.startsWith("2001:db8")) return true;
    if (ip.startsWith("100::")) return true;
    if (ip.startsWith("64:ff9b:")) {
      // NAT64 prefixes can embed private IPv4 addresses. Block them.
      return true;
    }
    return false;
  }

  return false;
}

async function resolveWithTimeout(hostname: string, timeoutMs: number): Promise<LookupAddress[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      dns.lookup(hostname, { all: true, verbatim: true }),
      new Promise<LookupAddress[]>((_, reject) => {
        timer = setTimeout(() => reject(new PublicFetchError("DNS lookup timed out")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function assertPublicHttpUrl(
  rawUrl: string,
  options: { allowPrivate?: boolean; dnsTimeoutMs?: number } = {}
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new PublicFetchError("Invalid URL", 400);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PublicFetchError("Only http and https URLs are supported", 400);
  }
  if (url.username || url.password) {
    throw new PublicFetchError("URLs with embedded credentials are not allowed", 400);
  }

  const allowPrivate = options.allowPrivate ?? ALLOW_PRIVATE;
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();

  if (!hostname) throw new PublicFetchError("URL is missing a hostname", 400);
  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".lan") ||
    hostname.endsWith(".home.arpa")
  ) {
    throw new PublicFetchError("This host is not allowed", 400);
  }

  if (net.isIP(hostname)) {
    if (!allowPrivate && isPrivateAddress(hostname)) {
      throw new PublicFetchError("Private network addresses are not allowed", 400);
    }
    return url;
  }

  let addresses: LookupAddress[];
  try {
    addresses = await resolveWithTimeout(hostname, options.dnsTimeoutMs ?? 5000);
  } catch (error) {
    if (error instanceof PublicFetchError) throw error;
    throw new PublicFetchError(`Could not resolve host: ${hostname}`, 502);
  }

  if (!allowPrivate && addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new PublicFetchError("Private network addresses are not allowed", 400);
  }

  return url;
}

export interface PublicFetchResult {
  buffer: Buffer;
  contentType: string;
  finalUrl: string;
  status: number;
  headers: Headers;
}

export interface PublicFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit;
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
  allowPrivate?: boolean;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function readBodyWithLimit(
  response: Response,
  maxBytes: number,
  controller: AbortController
): Promise<Buffer> {
  const contentLength = Number(response.headers.get("content-length") || "0");
  if (contentLength > maxBytes) {
    controller.abort();
    throw new PublicFetchError(
      `The remote file is too large (${Math.ceil(contentLength / 1024 / 1024)} MB).`,
      413
    );
  }

  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new PublicFetchError("The remote file is too large.", 413);
    }
    return Buffer.from(ab);
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        controller.abort();
        throw new PublicFetchError("The remote file is too large.", 413);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  return Buffer.concat(chunks, total);
}

/**
 * Fetch a public URL with redirect validation, a hard timeout, and a response
 * size cap. Every network request originating from user input goes through
 * this helper.
 */
export async function fetchPublicBuffer(
  rawUrl: string,
  options: PublicFetchOptions = {}
): Promise<PublicFetchResult> {
  const {
    method = "GET",
    headers = {},
    body,
    timeoutMs = 20000,
    maxRedirects = 4,
    maxBytes = 32 * 1024 * 1024,
    allowPrivate,
  } = options;

  let current = await assertPublicHttpUrl(rawUrl, { allowPrivate });

  for (let redirect = 0; redirect <= maxRedirects; redirect++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetch(current, {
        method,
        headers,
        body,
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (error: any) {
      clearTimeout(timer);
      if (error?.name === "AbortError") {
        throw new PublicFetchError("The remote server took too long to respond.", 504);
      }
      throw new PublicFetchError(`Could not reach the remote server: ${error?.message || "network error"}`, 502);
    }

    try {
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        if (!location) throw new PublicFetchError("The remote server sent an invalid redirect.", 502);
        try {
          await response.body?.cancel();
        } catch {
          // ignore
        }
        current = await assertPublicHttpUrl(new URL(location, current).toString(), { allowPrivate });
        continue;
      }

      if (!response.ok) {
        throw new PublicFetchError(
          `The remote server returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}.`,
          response.status
        );
      }

      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      const buffer = await readBodyWithLimit(response, maxBytes, controller);
      return {
        buffer,
        contentType,
        finalUrl: current.toString(),
        status: response.status,
        headers: response.headers,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  throw new PublicFetchError("The remote server redirected too many times.", 508);
}
