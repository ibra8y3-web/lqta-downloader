// One interface for every source, so adding a site never touches the bot's core.
// An adapter answers five questions and nothing else: can you handle this link, what is the real file behind it,
// what sizes/qualities exist, give me the bytes, and are you healthy right now.
import { Config, Env } from "./env";
import type { Analysis } from "./analyze";
import type { DownloadedFile } from "./download";
import { httpAdapter } from "./adapters/http";
import { engineAdapter } from "./adapters/engine";

export interface AdapterCtx { cfg: Config; env?: Env }

export interface Format {
  id: string;
  kind: "video" | "audio" | "image" | "file";
  ext: string;
  size: number | null;
  label?: string;
}

export interface AdapterHealth { ok: boolean; detail?: string }

export interface Adapter {
  /** Stable id, also shown in the admin page. */
  readonly id: string;
  /** Cheap, no network: does this adapter own that host? */
  canHandle(u: URL): boolean;
  /** The downloadable URL behind the link (after redirects, or the media inside a page). */
  resolve(raw: string, ctx: AdapterCtx): Promise<string>;
  /** Everything needed to deliver the file: name, size, mime, category. */
  info(raw: string, ctx: AdapterCtx): Promise<Analysis>;
  /** Selectable formats, when the source can list them. One entry when it cannot. */
  formats(raw: string, ctx: AdapterCtx): Promise<Format[]>;
  /** Fetch the bytes (the caller decides what to do with them). */
  download(raw: string, ctx: AdapterCtx, limit: number): Promise<DownloadedFile>;
  /** Is this adapter usable right now? No network beyond the adapter's own dependency. */
  healthCheck(ctx: AdapterCtx): Promise<AdapterHealth>;
}

/** Order matters: the first adapter that claims the host wins. */
export const ADAPTERS: Adapter[] = [engineAdapter, httpAdapter];

export function pickAdapter(u: URL): Adapter {
  return ADAPTERS.find((a) => a.canHandle(u)) ?? httpAdapter;
}

export function adapterById(id: string): Adapter | undefined {
  return ADAPTERS.find((a) => a.id === id);
}
