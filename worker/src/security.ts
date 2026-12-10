import { Config } from "./env";
import { LqtaError } from "./errors";

/** What a real browser sends. Sites behind bot protection answer 403 to anything that looks like a script. */
export const BROWSER_HEADERS: Record<string, string> = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  accept: "*/*",
  "accept-language": "en-US,en;q=0.9,ar;q=0.8",
};

const BLOCKED_SUFFIXES = [".local", ".localhost", ".internal", ".lan", ".home", ".corp", ".intranet", ".private", ".home.arpa"];
const MAX_URL_LENGTH = 2048;

export function isPrivateIPv4(host: string): boolean {
  const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) || (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Only global unicast 2000::/3 IPv6 is allowed. Everything else (loopback, ULA, link-local, mapped v4) is blocked. */
export function isBlockedIPv6(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!h.includes(":")) return false;
  const first = h.split(":")[0];
  if (first === "") return true; // "::", "::1", "::ffff:..."
  const n = parseInt(first, 16);
  return !(n >= 0x2000 && n <= 0x3fff);
}

export function isBlockedHost(hostname: string): boolean {
  let h = hostname.toLowerCase().replace(/\.$/, "");
  if (h.startsWith("[")) return isBlockedIPv6(h);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return isPrivateIPv4(h);
  if (!h.includes(".")) return true; // localhost, intranet single-label names
  if (h === "metadata.google.internal") return true;
  return BLOCKED_SUFFIXES.some((s) => h.endsWith(s));
}

/** Syntax and literal-host checks. Throws LqtaError. */
export function validateUrl(raw: string, cfg: Pick<Config, "allowPrivate">): URL {
  const s = raw.trim();
  if (!s || s.length > MAX_URL_LENGTH) throw new LqtaError("E_INVALID_URL", "length");
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new LqtaError("E_INVALID_URL", "unparseable");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new LqtaError("E_BLOCKED_URL", `scheme ${u.protocol}`);
  if (u.username || u.password) throw new LqtaError("E_BLOCKED_URL", "credentials in url");
  if (cfg.allowPrivate) return u;
  if (u.port && u.port !== "80" && u.port !== "443") throw new LqtaError("E_BLOCKED_URL", "port");
  if (isBlockedHost(u.hostname)) throw new LqtaError("E_BLOCKED_URL", "host");
  return u;
}

interface DohAnswer { type: number; data: string }

/** Resolve through DNS-over-HTTPS and refuse hosts that point into private ranges (nip.io style names, rebinding). Fails closed. */
export async function assertPublicDns(hostname: string, cfg: Config): Promise<void> {
  if (cfg.allowPrivate) return;
  const h = hostname.replace(/\.$/, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.startsWith("[")) return; // literal already checked
  for (const type of ["A", "AAAA"]) {
    let res: Response;
    try {
      res = await fetch(`${cfg.dohUrl}?name=${encodeURIComponent(h)}&type=${type}`, { headers: { accept: "application/dns-json" } });
    } catch {
      throw new LqtaError("E_SOURCE_UNREACHABLE", "dns lookup failed", true);
    }
    if (!res.ok) throw new LqtaError("E_SOURCE_UNREACHABLE", "dns lookup failed", true);
    const body = (await res.json()) as { Answer?: DohAnswer[] };
    for (const a of body.Answer ?? []) {
      if ((a.type === 1 && isPrivateIPv4(a.data)) || (a.type === 28 && isBlockedIPv6(a.data))) {
        throw new LqtaError("E_BLOCKED_URL", "resolves to private address");
      }
    }
  }
}

export interface SafeFetchResult { response: Response; finalUrl: URL }

/** fetch() that re-validates every hop: scheme, host, DNS and redirects to blocked targets. */
export async function safeFetch(
  rawUrl: string, init: RequestInit, cfg: Config, opts: { maxRedirects?: number } = {},
): Promise<SafeFetchResult> {
  let url = validateUrl(rawUrl, cfg);
  const max = opts.maxRedirects ?? 10;
  for (let hop = 0; hop <= max; hop++) {
    await assertPublicDns(url.hostname, cfg);
    let res: Response;
    try {
      res = await fetch(url.toString(), { ...init, redirect: "manual" });
    } catch (e) {
      throw new LqtaError("E_SOURCE_UNREACHABLE", String((e as Error).message ?? e), true);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      res.body?.cancel().catch(() => {});
      if (!loc) throw new LqtaError("E_SOURCE_HTTP_ERROR", "redirect without location");
      url = validateUrl(new URL(loc, url).toString(), cfg); // blocked redirect targets throw here
      continue;
    }
    return { response: res, finalUrl: url };
  }
  throw new LqtaError("E_SOURCE_HTTP_ERROR", "too many redirects");
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", data as ArrayBuffer);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * A source that answers 403 to a plain request often answers 200 to a browser: same URL, browser headers, and a
 * Referer pointing at the URL's own origin (some hosts only check that a referer exists). One retry, no loops.
 */
export async function safeFetchWithBrowserRetry(
  rawUrl: string, init: RequestInit, cfg: Config,
): Promise<SafeFetchResult> {
  const first = await safeFetch(rawUrl, { ...init, headers: { ...BROWSER_HEADERS, ...(init.headers as Record<string, string> | undefined) } }, cfg);
  if (first.response.status !== 401 && first.response.status !== 403) return first;
  first.response.body?.cancel().catch(() => {});
  const origin = (() => { try { return new URL(first.finalUrl).origin + "/"; } catch { return undefined; } })();
  return safeFetch(rawUrl, {
    ...init,
    headers: { ...BROWSER_HEADERS, ...(origin ? { referer: origin } : {}), ...(init.headers as Record<string, string> | undefined) },
  }, cfg);
}
