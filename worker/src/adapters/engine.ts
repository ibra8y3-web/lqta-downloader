// The yt-dlp engine adapter. YouTube, Facebook, TikTok and Instagram are not fetchable with a plain HTTP request:
// Facebook answers a server's browser User-Agent with 400 and its fbcdn video URLs with 403 "Bad URL timestamp",
// while yt-dlp on a real server does get the same reel (measured 5 Dec 2026). So these hosts belong to the engine
// that runs on the processor. Until PROCESSOR_URL and PROCESSOR_KEY are set, the adapter says exactly that instead
// of pretending the link is broken.
import { Analysis } from "../analyze";
import { Adapter, AdapterCtx, AdapterHealth, Format } from "../adapters";
import { DownloadedFile, downloadToMemory } from "../download";
import { LqtaError } from "../errors";
import { isPlatformHost } from "../extract";
import { classifyEngineReason } from "../reasons";

const ENGINE_HOSTS_NOTE = "yt-dlp engine";

interface EngineInfo {
  url: string; title: string; ext: string; size: number | null; mime: string | null; category?: string;
  duration?: number | null; formats?: { id?: string; ext: string; kind?: string; size?: number | null; label?: string }[];
}

const categoryOf = (ext: string): Analysis["category"] =>
  ["mp4", "mkv", "webm", "mov", "m4v"].includes(ext) ? "videos"
  : ["mp3", "m4a", "aac", "ogg", "opus", "wav", "flac"].includes(ext) ? "music"
  : ["jpg", "jpeg", "png", "webp", "gif"].includes(ext) ? "images"
  : ["pdf", "doc", "docx", "txt", "csv", "epub"].includes(ext) ? "documents"
  : "other";

const configured = (ctx: AdapterCtx) => !!(ctx.cfg.processorUrl && ctx.env?.PROCESSOR_KEY);

export { classifyEngineReason } from "../reasons";
export type { EngineReasonKind } from "../reasons";

/** A short, safe reason for the user: no URLs (they can carry tokens) and no stack traces. */
function reasonOf(text: string): string {
  return String(text || "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s:.,-]+$/, "")
    .slice(0, 140) || "no reason given";
}

async function engineInfo(raw: string, ctx: AdapterCtx): Promise<EngineInfo> {
  if (!configured(ctx)) throw new LqtaError("E_ENGINE_PENDING", ENGINE_HOSTS_NOTE);
  let r: Response;
  try {
    r = await fetch(`${ctx.cfg.processorUrl}/ytdlp/info`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ctx.env!.PROCESSOR_KEY}` },
      body: JSON.stringify({ url: raw }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch {
    // the free service sleeps: this is a "wake it and try again", not a broken link
    throw new LqtaError("E_PROCESSOR_WAKING", "engine not reachable (asleep?)", true);
  }
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    let code = "";
    let message = body;
    try { const j = JSON.parse(body); code = String(j?.code ?? ""); message = String(j?.message ?? ""); } catch { /* plain text */ }
    if (r.status === 401 || r.status === 403) throw new LqtaError("E_ENGINE_PENDING", "engine refused the key", false, { status: r.status });
    if (code === "E_TOO_LARGE") throw new LqtaError("E_TOO_LARGE", message, false, { status: 422 });
    if (code === "E_TOO_LARGE_FOR_FREE_PLAN") throw new LqtaError("E_TOO_LARGE_FOR_FREE_PLAN", message, false, { status: 422 });
    if (r.status === 422) {
      // the engine is the only thing that can read these hosts, so its reason is the honest answer
      const reason = reasonOf(message.replace(/^yt-dlp:\s*/i, "")) || `HTTP 422`;
      throw new LqtaError("E_ENGINE_FAILED", reason, false, { status: 422, reason, reasonKind: classifyEngineReason(reason) });
    }
    throw new LqtaError("E_SOURCE_UNREACHABLE", `engine HTTP ${r.status}`, true, { status: r.status });
  }
  const j = (await r.json()) as EngineInfo;
  if (!j?.url || !j.ext) throw new LqtaError("E_NOT_DOWNLOADABLE", "engine returned no file");
  return j;
}

export const engineAdapter: Adapter = {
  id: "engine",

  canHandle(u: URL): boolean {
    return isPlatformHost(u.hostname);
  },

  async resolve(raw: string, ctx: AdapterCtx): Promise<string> {
    return (await engineInfo(raw, ctx)).url;
  },

  async info(raw: string, ctx: AdapterCtx): Promise<Analysis> {
    const j = await engineInfo(raw, ctx);
    const host = (() => { try { return new URL(raw).hostname; } catch { return ENGINE_HOSTS_NOTE; } })();
    return {
      url: j.url, finalUrl: j.url, host, filename: j.title, ext: j.ext,
      category: (j.category as Analysis["category"]) ?? categoryOf(j.ext),
      mime: j.mime, size: j.size, acceptRanges: false, adapter: "engine",
    };
  },

  async formats(raw: string, ctx: AdapterCtx): Promise<Format[]> {
    const j = await engineInfo(raw, ctx);
    return (j.formats ?? []).map((f, i) => ({
      id: f.id ?? String(i), ext: f.ext, size: f.size ?? null, label: f.label,
      kind: f.kind === "audio" ? "audio" : f.kind === "image" ? "image" : f.kind === "video" ? "video" : "file",
    }));
  },

  async download(raw: string, ctx: AdapterCtx, limit: number): Promise<DownloadedFile> {
    if (!configured(ctx)) throw new LqtaError("E_ENGINE_PENDING", ENGINE_HOSTS_NOTE);
    const target = `${ctx.cfg.processorUrl}/ytdlp/download?url=${encodeURIComponent(raw)}`;
    try {
      return await downloadToMemory(target, ctx.cfg, { limit, headers: { authorization: `Bearer ${ctx.env!.PROCESSOR_KEY}` } });
    } catch (e) {
      // the processor answers a failed job with a JSON code: keep it instead of a generic "HTTP 422"
      const body = String((e as LqtaError)?.extra?.body ?? "");
      let code = "", message = body;
      try { const j = JSON.parse(body); code = String(j?.code ?? ""); message = String(j?.message ?? ""); } catch { /* not JSON */ }
      if (code === "E_TOO_LARGE_FOR_FREE_PLAN") throw new LqtaError("E_TOO_LARGE_FOR_FREE_PLAN", message, false, { status: 422 });
      if (code === "E_TOO_LARGE") throw new LqtaError("E_TOO_LARGE", message, false, { status: 422 });
      if (code === "E_ENGINE_FAILED") {
        const reason = reasonOf(message.replace(/^yt-dlp:\s*/i, "")) || "engine failed";
        throw new LqtaError("E_ENGINE_FAILED", reason, false, { status: 422, reason, reasonKind: classifyEngineReason(reason) });
      }
      throw e;
    }
  },

  async healthCheck(ctx: AdapterCtx): Promise<AdapterHealth> {
    if (!configured(ctx)) return { ok: false, detail: "engine not connected (set PROCESSOR_URL and PROCESSOR_KEY)" };
    try {
      const r = await fetch(`${ctx.cfg.processorUrl}/health`, { signal: AbortSignal.timeout(10_000) });
      r.body?.cancel().catch(() => {});
      return r.ok ? { ok: true } : { ok: false, detail: `engine HTTP ${r.status}` };
    } catch (e) {
      return { ok: false, detail: `engine unreachable: ${String((e as Error).message ?? e)}` };
    }
  },
};
