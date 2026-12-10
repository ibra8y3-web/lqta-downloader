import { Config, Env, TG_UPLOAD_LIMIT } from "./env";
import { LqtaError } from "./errors";
import { Category, detectCategory, extensionOf, filenameFromHeaders } from "./detect";
import { safeFetch, safeFetchWithBrowserRetry, validateUrl } from "./security";
import { BROWSER_UA, MEDIA_EXT, extensionOfUrl, extractMediaCandidates, isHls, isPlatformHost, isServerRefusing } from "./extract";
import { pickAdapter } from "./adapters";

export interface Analysis {
  url: string; finalUrl: string; host: string; filename: string; ext: string; category: Category;
  mime: string | null; size: number | null; acceptRanges: boolean;
  viaPage?: string;   // set when the media was found inside a page rather than given directly
  coverOnly?: boolean; // the page's cover image: the only thing a refusing site will hand a server
  adapter?: "http" | "engine"; // which adapter produced this, so delivery can follow the same route
}

/** Re-exported so the bot can answer "this site refuses servers" without knowing the list. */
export { isPlatformHost } from "./extract";

export function extractUrls(text: string, max = 5): string[] {
  const found = text.match(/[a-z][a-z0-9+.-]{1,15}:\/\/[^\s<>"'،]+/gi) ?? [];
  const clean = found.map((u) => u.replace(/[)\].,;!?،]+$/, ""));
  return [...new Set(clean)].slice(0, max);
}

function httpError(status: number): LqtaError {
  if (status === 404 || status === 410) return new LqtaError("E_LINK_EXPIRED", `HTTP ${status}`);
  if (status === 401 || status === 403 || status === 451) return new LqtaError("E_NOT_DOWNLOADABLE", `HTTP ${status}`);
  if (status === 429 || status >= 500) return new LqtaError("E_SOURCE_HTTP_ERROR", `HTTP ${status}`, true);
  return new LqtaError("E_SOURCE_HTTP_ERROR", `HTTP ${status}`);
}

/** Inspect a link without downloading it: HEAD first, then a 1-byte ranged GET for servers that refuse HEAD. */
async function probeFile(u: URL, cfg: Config): Promise<Analysis> {

  let { response, finalUrl } = await safeFetchWithBrowserRetry(u.toString(), { method: "HEAD" }, cfg);
  let size = parseLength(response.headers.get("content-length"));
  if (response.status === 405 || response.status === 501 || response.status === 403 || (response.ok && size === null)) {
    response.body?.cancel().catch(() => {});
    ({ response, finalUrl } = await safeFetchWithBrowserRetry(u.toString(), { method: "GET", headers: { range: "bytes=0-0" } }, cfg));
    const cr = response.headers.get("content-range")?.match(/\/(\d+)$/);
    size = cr ? Number(cr[1]) : response.status === 200 ? parseLength(response.headers.get("content-length")) : size;
  }
  response.body?.cancel().catch(() => {});
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? null;
  const filename = filenameFromHeaders(response.headers.get("content-disposition"), finalUrl);
  const ext = extensionOf(filename);
  const html = mime === "text/html" || mime === "application/xhtml+xml";
  const probeBlocked = [401, 403, 429, 451].includes(response.status);
  // Real case: w3.org (and other hosts behind bot protection) answer our Worker's probe with 403 or an HTML
  // challenge page, while Telegram's own fetcher gets the file. For a PDF/ZIP we hand the URL to Telegram instead
  // of refusing: the size stays unknown and planDelivery still keeps it inside the URL-send limit. Everything else
  // keeps its real error, so pages and protected content are still refused.
  const urlExt = extensionOf(finalUrl.pathname);
  const handToTelegram = (urlExt === "pdf" || urlExt === "zip") && (probeBlocked || (response.ok && html));
  if (!response.ok && !handToTelegram) throw httpError(response.status);
  if (html && !handToTelegram) throw new LqtaError("E_NOT_DOWNLOADABLE", "html page");
  if (handToTelegram) {
    const name = filenameFromHeaders(null, finalUrl);
    return {
      url: u.toString(), finalUrl: finalUrl.toString(), host: finalUrl.hostname, filename: name, ext: urlExt,
      category: detectCategory(name, null), mime: response.ok ? mime : null,
      size: response.ok ? size : null, acceptRanges: false,
    };
  }
  if (size === 0) throw new LqtaError("E_FILE_EMPTY");
  return {
    url: u.toString(), finalUrl: finalUrl.toString(), host: finalUrl.hostname, filename, ext,
    category: detectCategory(filename, mime), mime, size,
    acceptRanges: (response.headers.get("accept-ranges") ?? "").toLowerCase() === "bytes" || response.status === 206,
  };
}

const PAGE_MAX_BYTES = 2 * 1024 * 1024;

async function readTextCapped(res: Response, cap: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let out = "", got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      got += value.byteLength;
      out += dec.decode(value, { stream: true });
      if (got >= cap) { reader.cancel().catch(() => {}); break; }
    }
  }
  return out;
}

async function fetchPage(u: URL, cfg: Config): Promise<{ html: string; finalUrl: URL }> {
  const { response, finalUrl } = await safeFetch(u.toString(), {
    method: "GET",
    headers: { "user-agent": BROWSER_UA, accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "en-US,en;q=0.9,ar;q=0.8" },
  }, cfg);
  if (!response.ok) {
    response.body?.cancel().catch(() => {});
    throw httpError(response.status);
  }
  return { html: await readTextCapped(response, PAGE_MAX_BYTES), finalUrl };
}

/**
 * A site that blocks its own media for server IPs still serves the og:image cover. Fetch the page as a link
 * preview bot would and return that image alone, flagged so the user is told it is a picture, not the video.
 */
async function coverFallback(page: URL, cfg: Config): Promise<Analysis | null> {
  try {
    const { response, finalUrl } = await safeFetch(page.toString(), {
      method: "GET",
      headers: { "user-agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)", accept: "text/html,*/*;q=0.8" },
    }, cfg);
    if (!response.ok) { response.body?.cancel().catch(() => {}); return null; }
    const html = await readTextCapped(response, PAGE_MAX_BYTES);
    const cover = extractMediaCandidates(html, finalUrl).find((c) => c.kind === "image");
    if (!cover) return null;
    const a = await probeFile(validateUrl(cover.url, cfg), cfg);
    if (a.category !== "images") return null;
    return { ...a, viaPage: finalUrl.toString(), coverOnly: true };
  } catch { return null; }
}

/** The link is a page: fetch it like a browser and follow the media URL it points at. */
async function analyzePage(page: URL, cfg: Config): Promise<Analysis> {
  const { html, finalUrl } = await fetchPage(page, cfg);
  const candidates = extractMediaCandidates(html, finalUrl);
  if (!candidates.length) throw new LqtaError("E_NOT_DOWNLOADABLE", "page without media");
  let lastError: unknown = null;
  for (const c of candidates.slice(0, 4)) {
    let target: URL;
    try { target = validateUrl(c.url, cfg); } catch (e) { lastError = e; continue; }
    if (isPlatformHost(target.hostname)) continue;   // a media URL on a platform host needs the engine, not a fetch
    if (isHls(target)) { lastError = new LqtaError("E_HLS_UNSUPPORTED", target.hostname); continue; }
    try {
      const a = await probeFile(target, cfg);
      if (isHls(new URL(a.finalUrl))) { lastError = new LqtaError("E_HLS_UNSUPPORTED", a.host); continue; }
      return { ...a, viaPage: finalUrl.toString() };   // url stays the media URL: that is what gets downloaded
    } catch (e) { lastError = e; }
  }
  if (lastError instanceof LqtaError && lastError.code === "E_HLS_UNSUPPORTED") throw lastError;
  throw new LqtaError("E_NOT_DOWNLOADABLE", "no usable media in the page");
}

/** A direct file, or a page we look inside for the real media URL. */
export async function analyzeHttpLink(raw: string, cfg: Config): Promise<Analysis> {
  const u = validateUrl(raw, cfg);
  if (isHls(u)) throw new LqtaError("E_HLS_UNSUPPORTED", u.hostname);
  const isFileLink = MEDIA_EXT.has(extensionOfUrl(u));
  try {
    const a = await probeFile(u, cfg);
    if (isHls(new URL(a.finalUrl))) throw new LqtaError("E_HLS_UNSUPPORTED", a.host);
    return a;
  } catch (e) {
    // Only a page-like answer (HTML) on a link that is not itself a file goes looking inside the page.
    const pageLike = e instanceof LqtaError && e.code === "E_NOT_DOWNLOADABLE" && !isFileLink;
    if (!pageLike) throw e;
    return analyzePage(u, cfg);
  }
}

function parseLength(v: string | null): number | null {
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export type DeliveryMode = "url" | "proxy" | "stream" | "processor";
export type Operation = "none" | "extract_audio" | "to_mp4";

/**
 * How a link reaches Telegram, given what the Bot API really allows. This is the pre-flight check that runs before any upload:
 *  - url:       Telegram fetches it. Max 20 MB, and sendDocument-by-URL only works for PDF and ZIP.
 *  - proxy:     the Worker downloads it and uploads it as multipart (bounded by PROXY_MAX_BYTES, 20 MB by default: Worker memory).
 *  - processor: the Render processor streams it through disk. Needed above the Worker limit, up to Telegram's 50 MB bot limit, and for ffmpeg operations.
 * Anything above 50 MB can never be sent by a bot, so it is refused here.
 */
export function planDelivery(
  a: Pick<Analysis, "ext" | "size">, cfg: Pick<Config, "urlSendMax" | "proxyMax" | "streamMax" | "processorMax">,
  opts: { processor: boolean; operation?: Operation } = { processor: false },
): DeliveryMode {
  const op = opts.operation ?? "none";
  // The streamed path needs a known size up front (the multipart Content-Length is fixed before the first byte).
  const streamable = a.size !== null && a.size > cfg.proxyMax && a.size <= cfg.streamMax;
  const hardLimit = Math.max(cfg.streamMax, opts.processor ? cfg.processorMax : 0, cfg.proxyMax);
  if (a.size !== null && a.size > hardLimit) throw new LqtaError("E_TOO_LARGE", `size ${a.size}`, false, { limit: hardLimit });
  if (op !== "none") {
    if (!opts.processor) throw new LqtaError("E_UNSUPPORTED_SOURCE", "operation needs the processor");
    return "processor";
  }
  const urlOk = (a.ext === "pdf" || a.ext === "zip") && (a.size === null || a.size <= cfg.urlSendMax);
  if (urlOk) return "url";
  if (a.size !== null && a.size > cfg.proxyMax) {
    if (opts.processor) return "processor"; // an installed processor still wins: it can also transcode
    if (streamable) return "stream";
  }
  return "proxy";
}

/**
 * How a file reaches the user. An engine source must go through the processor: its direct URL only works from the
 * server that yt-dlp asked, so the Worker cannot fetch it itself.
 */
export function deliveryMode(
  a: Pick<Analysis, "ext" | "size" | "adapter">, cfg: Pick<Config, "urlSendMax" | "proxyMax" | "streamMax" | "processorMax">,
  opts: { processor: boolean; operation?: Operation } = { processor: false },
): DeliveryMode {
  if (a.adapter === "engine") {
    if (!opts.processor) throw new LqtaError("E_ENGINE_PENDING", "engine needs the processor");
    return "processor";
  }
  return planDelivery(a, cfg, opts);
}

/**
 * Any link. The registry decides who owns it: the yt-dlp engine for the platforms a plain fetch cannot reach,
 * the HTTP adapter for everything else.
 */
export async function analyzeUrl(raw: string, cfg: Config, env?: Env): Promise<Analysis> {
  const u = validateUrl(raw, cfg);
  if (isPlatformHost(u.hostname)) {
    const cover = isServerRefusing(u.hostname) ? await coverFallback(u, cfg) : null;
    try {
      return await pickAdapter(u).info(raw, { cfg, env });
    } catch (e) {
      if (e instanceof LqtaError && (e.code === "E_ENGINE_PENDING" || e.code === "E_ENGINE_FAILED") && cover) throw new LqtaError(e.code, e.message, e.transient, { ...e.extra, cover });
      throw e;
    }
  }
  return pickAdapter(u).info(raw, { cfg, env });
}
