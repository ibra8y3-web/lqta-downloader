// Turning a web page into a downloadable media URL.
// Direct file links are handled before this module runs; this is only for pages (reels, posts, clips, articles).
import { LqtaError } from "./errors";

/** Sites that refuse datacenter IPs outright. Tried and rejected: YouTube, TikTok. */
const HARD_BLOCKED = ["youtube.com", "youtu.be", "youtube-nocookie.com", "tiktok.com"];

/**
 * Sites that serve the page but block the media itself for server IPs: Facebook answers a browser UA with 400 and
 * hands a bot UA a reel page whose fbcdn video URLs return 403 "Bad URL timestamp" even in the same second.
 * Measured 5 Dec 2026. Only the og:image cover still answers 200, so that is all we can offer from here.
 */
const SERVER_REFUSING = ["facebook.com", "fb.watch", "fb.com", "fb.me", "instagram.com", "instagr.am"];

export function isHardBlocked(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return HARD_BLOCKED.some((p) => h === p || h.endsWith("." + p));
}

export function isServerRefusing(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return SERVER_REFUSING.some((p) => h === p || h.endsWith("." + p));
}

/** Anything we already know we cannot fetch from a server. */
export const isPlatformHost = (hostname: string) => isHardBlocked(hostname) || isServerRefusing(hostname);

/** A real browser UA: these pages serve a login wall or an empty shell to anything that looks like a bot. */
export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const MEDIA_EXT = new Set([
  "mp4", "m4v", "mov", "webm", "mkv", "avi", "flv", "ts", "m4s",
  "mp3", "m4a", "aac", "ogg", "oga", "opus", "wav", "flac",
  "jpg", "jpeg", "png", "gif", "webp", "avif", "bmp",
  "pdf", "zip", "rar", "7z", "tar", "gz", "bz2", "xz", "epub", "apk", "exe", "iso", "dmg",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "srt", "vtt", "json", "xml",
]);

export function extensionOfUrl(u: URL): string {
  const m = u.pathname.toLowerCase().match(/\.([a-z0-9]{1,8})$/);
  return m ? m[1] : "";
}

export const isHls = (u: URL) => extensionOfUrl(u) === "m3u8";

/** JSON-embedded URLs come back with escaped slashes and \u002F sequences. */
function unescapeUrl(s: string): string {
  return s.replace(/\\u002[fF]/g, "/").replace(/\\\//g, "/").replace(/&amp;/g, "&");
}

function absolute(candidate: string, base: URL): string | null {
  const raw = unescapeUrl(candidate).trim().replace(/^["']|["']$/g, "");
  if (!raw || raw.startsWith("data:") || raw.startsWith("blob:")) return null;
  try {
    const u = new URL(raw, base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function metaContent(html: string, keys: string[]): string[] {
  const out: string[] = [];
  // <meta property="og:video" content="..."> in either attribute order, single or double quotes
  const tagRe = /<meta\b[^>]*>/gi;
  for (const tag of html.match(tagRe) ?? []) {
    const key = (tag.match(/(?:property|name)\s*=\s*["']([^"']+)["']/i) ?? [])[1]?.toLowerCase();
    if (!key || !keys.includes(key)) continue;
    const content = (tag.match(/content\s*=\s*["']([^"']*)["']/i) ?? [])[1];
    if (content) out.push(content);
  }
  return out;
}

function attrValues(html: string, tag: string, attr: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}\\b[^>]*>`, "gi");
  for (const t of html.match(re) ?? []) {
    const v = (t.match(new RegExp(`${attr}\\s*=\\s*["']([^"']+)["']`, "i")) ?? [])[1];
    if (v) out.push(v);
  }
  return out;
}

function ldJsonUrls(html: string): string[] {
  const out: string[] = [];
  const re = /<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi;
  for (const m of html.matchAll(re)) {
    const body = m[1];
    for (const key of ["contentUrl", "contentURL", "embedUrl", "url"]) {
      const km = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`, "g");
      for (const hit of body.matchAll(km)) out.push(hit[1]);
    }
  }
  return out;
}

function inlineMediaUrls(html: string): string[] {
  const out: string[] = [];
  const re = /https?:(?:\\\/|\/){2}[^\s"'<>()]+?\.(?:mp4|m3u8|webm|mp3|m4a|aac|m4v|mov|ts)(?:\?[^\s"'<>()]*)?/gi;
  for (const m of html.matchAll(re)) out.push(m[0]);
  return out;
}

/**
 * Ordered candidates for "the actual media file" inside a page. The order matters: Open Graph and Twitter
 * player streams are what the site itself tells crawlers to play, so they beat whatever a script happens to
 * contain. `image` candidates come last: a page always has a thumbnail, so a picture is only used when nothing
 * better exists (and the caller labels it as an image).
 */
export function extractMediaCandidates(html: string, base: URL): { url: string; kind: "video" | "audio" | "image" | "file" }[] {
  const seen = new Set<string>();
  const out: { url: string; kind: "video" | "audio" | "image" | "file" }[] = [];
  const add = (candidate: string, kind: "video" | "audio" | "image" | "file") => {
    const abs = absolute(candidate, base);
    if (!abs || seen.has(abs)) return;
    seen.add(abs);
    out.push({ url: abs, kind });
  };

  for (const c of metaContent(html, ["og:video:secure_url", "og:video:url", "og:video"])) add(c, "video");
  for (const c of metaContent(html, ["twitter:player:stream"])) add(c, "video");
  for (const c of metaContent(html, ["og:audio:secure_url", "og:audio"])) add(c, "audio");
  for (const c of attrValues(html, "video", "src")) add(c, "video");
  for (const c of attrValues(html, "source", "src")) add(c, "video");
  for (const c of ldJsonUrls(html)) add(c, "video");
  for (const c of inlineMediaUrls(html)) {
    const ext = extensionOfUrl(new URL(absolute(c, base) ?? "https://x.invalid/"));
    add(c, ext === "mp3" || ext === "m4a" ? "audio" : "video");
  }
  for (const c of metaContent(html, ["og:image:secure_url", "og:image", "twitter:image"])) add(c, "image");
  return out;
}

export interface PageMedia { url: string; kind: "video" | "audio" | "image" | "file" }

/** Fetch a page as a browser and pull the first media URL out of it. Throws a clear error when there is none. */
export async function findMediaOnPage(
  pageUrl: URL, cfg: Parameters<typeof import("./security").safeFetch>[2], fetchHtml: (u: string) => Promise<string>,
): Promise<PageMedia> {
  const html = await fetchHtml(pageUrl.toString());
  const candidates = extractMediaCandidates(html, pageUrl);
  if (!candidates.length) throw new LqtaError("E_NOT_DOWNLOADABLE", "page without media");
  return candidates[0];
}
