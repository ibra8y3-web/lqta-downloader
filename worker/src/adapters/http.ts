// The direct-HTTP adapter: any ordinary link. A direct file is taken as it is; a page is searched for the media
// inside it. This is the only adapter the Worker needs without any other service.
import { Config } from "../env";
import { Analysis, analyzeHttpLink } from "../analyze";
import { Adapter, AdapterCtx, AdapterHealth, Format } from "../adapters";
import { downloadToMemory, DownloadedFile } from "../download";

export const httpAdapter: Adapter = {
  id: "http",

  canHandle(u: URL): boolean {
    return u.protocol === "http:" || u.protocol === "https:";
  },

  async resolve(raw: string, ctx: AdapterCtx): Promise<string> {
    return (await analyzeHttpLink(raw, ctx.cfg)).finalUrl;
  },

  async info(raw: string, ctx: AdapterCtx): Promise<Analysis> {
    return { ...(await analyzeHttpLink(raw, ctx.cfg)), adapter: "http" };
  },

  async formats(raw: string, ctx: AdapterCtx): Promise<Format[]> {
    const a = await analyzeHttpLink(raw, ctx.cfg);
    return [{ id: "source", kind: a.category === "videos" ? "video" : a.category === "music" ? "audio" : a.category === "images" ? "image" : "file", ext: a.ext, size: a.size, label: "as published" }];
  },

  async download(raw: string, ctx: AdapterCtx, limit: number): Promise<DownloadedFile> {
    return downloadToMemory(raw, ctx.cfg, { limit });
  },

  async healthCheck(): Promise<AdapterHealth> {
    return { ok: true, detail: "no external dependency" };
  },
};

/** Kept for callers that only need the config. */
export type HttpAdapterConfig = Config;
