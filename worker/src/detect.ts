export type Category = "videos" | "music" | "images" | "documents" | "archives" | "applications" | "other";

const EXT: Record<string, Category> = {
  mp4: "videos", mkv: "videos", webm: "videos", mov: "videos", avi: "videos", m4v: "videos", "3gp": "videos",
  mp3: "music", m4a: "music", aac: "music", wav: "music", flac: "music", ogg: "music", opus: "music",
  jpg: "images", jpeg: "images", png: "images", gif: "images", webp: "images", bmp: "images", svg: "images",
  pdf: "documents", epub: "documents", doc: "documents", docx: "documents", xls: "documents", xlsx: "documents",
  ppt: "documents", pptx: "documents", txt: "documents", csv: "documents", odt: "documents",
  zip: "archives", rar: "archives", "7z": "archives", tar: "archives", gz: "archives", bz2: "archives", xz: "archives", iso: "archives",
  apk: "applications", exe: "applications", msi: "applications", dmg: "applications", deb: "applications", appimage: "applications",
};

export function extensionOf(name: string): string {
  const m = name.toLowerCase().match(/\.([a-z0-9]{1,8})$/);
  return m ? m[1] : "";
}

export function categoryFromExt(ext: string): Category | null {
  return EXT[ext] ?? null;
}

export function categoryFromMime(mime: string | null | undefined): Category | null {
  if (!mime) return null;
  const m = mime.split(";")[0].trim().toLowerCase();
  if (m.startsWith("video/")) return "videos";
  if (m.startsWith("audio/")) return "music";
  if (m.startsWith("image/")) return "images";
  if (m === "application/pdf" || m === "application/epub+zip" || m.startsWith("text/plain")) return "documents";
  if (["application/zip", "application/x-rar-compressed", "application/vnd.rar", "application/x-7z-compressed", "application/gzip", "application/x-tar"].includes(m)) return "archives";
  if (m === "application/vnd.android.package-archive" || m === "application/x-msdownload") return "applications";
  return null;
}

export function detectCategory(name: string, mime?: string | null): Category {
  return categoryFromExt(extensionOf(name)) ?? categoryFromMime(mime) ?? "other";
}

export const CATEGORIES: Category[] = ["videos", "music", "images", "documents", "archives", "applications", "other"];

/** Magic-number sniffing. Returns a family label or null when unknown. */
export function sniffMagic(b: Uint8Array): string | null {
  const s = (o: number, str: string) => str.split("").every((c, i) => b[o + i] === c.charCodeAt(0));
  if (b.length < 4) return null;
  if (s(0, "%PDF")) return "pdf";
  if (s(0, "PK\x03\x04") || s(0, "PK\x05\x06")) return "zip";
  if (s(0, "Rar!\x1a\x07")) return "rar";
  if (b[0] === 0x37 && b[1] === 0x7a && b[2] === 0xbc && b[3] === 0xaf) return "7z";
  if (b[0] === 0x89 && s(1, "PNG")) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (s(0, "GIF8")) return "gif";
  if (s(0, "RIFF") && s(8, "WEBP")) return "webp";
  if (s(0, "RIFF") && s(8, "WAVE")) return "wav";
  if (s(4, "ftyp")) return "mp4";
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "matroska";
  if (s(0, "ID3") || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return "mp3";
  if (s(0, "fLaC")) return "flac";
  if (s(0, "OggS")) return "ogg";
  if (b[0] === 0x1f && b[1] === 0x8b) return "gzip";
  if (b[0] === 0x4d && b[1] === 0x5a) return "exe";
  const head = new TextDecoder().decode(b.subarray(0, 256)).trimStart().toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<head") || head.startsWith("<body")) return "html";
  return null;
}

/** Extensions we can verify from content. Each maps to the magic families that are acceptable. */
const EXPECT: Record<string, string[]> = {
  pdf: ["pdf"], zip: ["zip"], apk: ["zip"], epub: ["zip"], docx: ["zip"], xlsx: ["zip"], pptx: ["zip"],
  rar: ["rar"], "7z": ["7z"], png: ["png"], jpg: ["jpeg"], jpeg: ["jpeg"], gif: ["gif"], webp: ["webp"],
  mp4: ["mp4"], m4v: ["mp4"], mov: ["mp4"], m4a: ["mp4"], mkv: ["matroska"], webm: ["matroska"],
  mp3: ["mp3"], wav: ["wav"], flac: ["flac"], ogg: ["ogg"], exe: ["exe"], msi: [], gz: ["gzip"],
};

/** True when content contradicts the claimed extension. HTML error pages posing as files always mismatch. */
export function contentMismatch(ext: string, head: Uint8Array): boolean {
  const magic = sniffMagic(head);
  if (magic === "html" && !["html", "htm", "txt", "svg", "csv"].includes(ext)) return true;
  const ok = EXPECT[ext];
  if (!ok || ok.length === 0) return false;
  if (magic === null) return true; // verifiable type with unrecognisable content
  return !ok.includes(magic);
}

export function sanitizeFilename(name: string, fallback = "file"): string {
  let n = name.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[\\/:*?"<>|]/g, "_").replace(/^\.+/, "").trim();
  if (!n) n = fallback;
  const enc = new TextEncoder();
  if (enc.encode(n).length > 120) {
    const ext = extensionOf(n);
    const base = ext ? n.slice(0, -(ext.length + 1)) : n;
    let cut = base;
    while (enc.encode(cut).length > 110 - ext.length) cut = cut.slice(0, -1);
    n = ext ? `${cut}.${ext}` : cut;
  }
  return n;
}

export function filenameFromHeaders(contentDisposition: string | null, url: URL): string {
  if (contentDisposition) {
    const star = contentDisposition.match(/filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i);
    if (star) {
      try { return sanitizeFilename(decodeURIComponent(star[2].trim().replace(/^"|"$/g, ""))); } catch { /* fall through */ }
    }
    const plain = contentDisposition.match(/filename\s*=\s*"?([^";]+)"?/i);
    if (plain) return sanitizeFilename(plain[1].trim());
  }
  const last = url.pathname.split("/").filter(Boolean).pop();
  if (last) {
    try { return sanitizeFilename(decodeURIComponent(last)); } catch { return sanitizeFilename(last); }
  }
  return sanitizeFilename(url.hostname);
}
