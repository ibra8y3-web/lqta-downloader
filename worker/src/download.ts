// The direct downloader: one place that knows how a plain HTTP source behaves.
// Follows redirects, retries with a browser UA when a host refuses a bot, resumes from the last byte with a Range
// request when the transfer drops, and reports the real size from Content-Range when the host answers 206.
import { Config } from "./env";
import { LqtaError } from "./errors";
import { BROWSER_HEADERS, safeFetchWithBrowserRetry } from "./security";

export class DownloadCancelled extends Error {}

export interface DownloadHooks {
  onProgress?: (got: number, total: number | null, speed: number) => void | Promise<void>;
  isCancelled?: () => boolean | Promise<boolean>;
}

export interface DownloadedFile {
  bytes: Uint8Array;
  mime: string | null;
  total: number | null;
  finalUrl: string;
  contentDisposition: string | null;
  attempts: number;
  resumed: boolean;
}

export interface DownloadOptions {
  limit: number;
  knownTotal?: number | null;
  hooks?: DownloadHooks;
  attempts?: number;
  timeoutMs?: number;
  progressIntervalMs?: number;
  headers?: Record<string, string>;
}

/** Read one chunk, but never wait forever: a stalled source must not hold the job open. */
async function readWithTimeout(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new LqtaError("E_TIMEOUT", `no data for ${ms}ms`, true)), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sourceError(status: number, host: string): LqtaError {
  if (status === 404 || status === 410) return new LqtaError("E_LINK_EXPIRED", `HTTP ${status} ${host}`);
  if (status === 401 || status === 403 || status === 451) return new LqtaError("E_NOT_DOWNLOADABLE", `HTTP ${status} ${host}`, false, { status });
  if (status === 429 || status >= 500) return new LqtaError("E_SOURCE_HTTP_ERROR", `HTTP ${status} ${host}`, true, { status });
  return new LqtaError("E_SOURCE_HTTP_ERROR", `HTTP ${status} ${host}`, false, { status });
}

/**
 * Download a URL into memory with resume. Three attempts at most: when the source supports ranges, a dropped
 * connection continues from the last byte instead of starting the whole file again.
 */
export async function downloadToMemory(url: string, cfg: Config, opts: DownloadOptions): Promise<DownloadedFile> {
  const limit = opts.limit;
  const maxAttempts = opts.attempts ?? 3;
  const hooks = opts.hooks ?? {};
  let chunks: Uint8Array[] = [];
  let got = 0;
  let total: number | null = opts.knownTotal ?? null;
  let mime: string | null = null;
  let finalUrl = url;
  let contentDisposition: string | null = null;
  let attempt = 0;
  let resumed = false;
  const startedAt = Date.now();
  let lastTick = 0;

  while (attempt < maxAttempts) {
    attempt++;
    if (await hooks.isCancelled?.()) throw new DownloadCancelled();
    const headers: Record<string, string> = { ...BROWSER_HEADERS, ...(opts.headers ?? {}) };
    if (got > 0) headers.range = `bytes=${got}-`;
    const res = await safeFetchWithBrowserRetry(url, { method: "GET", headers }, cfg);
    const response = res.response;
    finalUrl = res.finalUrl.toString();
    if (!response.ok) {
      // keep what the source said: the processor answers 422 with a JSON code the caller has to translate
      const snippet = await response.text().catch(() => "");
      if (got > 0 && (response.status === 400 || response.status === 416)) { got = 0; chunks = []; resumed = false; continue; } // source ignored our Range
      const err = sourceError(response.status, res.finalUrl.hostname);
      err.extra = { ...err.extra, body: snippet.slice(0, 400) };
      throw err;
    }
    if (!response.body) throw new LqtaError("E_FILE_EMPTY");
    mime = mime ?? (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? null);
    contentDisposition = contentDisposition ?? response.headers.get("content-disposition");
    const lenHeader = Number(response.headers.get("content-length"));
    const rangeTotal = response.headers.get("content-range")?.match(/\/(\d+)$/);
    if (rangeTotal) total = Number(rangeTotal[1]);
    else if (Number.isFinite(lenHeader) && lenHeader > 0) total = response.status === 206 ? got + lenHeader : lenHeader;
    if (total && total > limit) { response.body.cancel().catch(() => {}); throw new LqtaError("E_TOO_LARGE", `size ${total}`, false, { limit }); }

    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await readWithTimeout(reader, opts.timeoutMs ?? 30_000);
        if (done) break;
        got += value.byteLength;
        if (got > limit) throw new LqtaError("E_TOO_LARGE", `size > ${limit}`, false, { limit });
        chunks.push(value);
        const t0 = Date.now();
        if (t0 - lastTick >= (opts.progressIntervalMs ?? 1500)) {
          lastTick = t0;
          const speed = got / Math.max(0.001, (t0 - startedAt) / 1000);
          await hooks.onProgress?.(got, total, speed);
          if (await hooks.isCancelled?.()) { reader.cancel().catch(() => {}); throw new DownloadCancelled(); }
        }
      }
    } catch (e) {
      reader.cancel().catch(() => {});
      if (e instanceof DownloadCancelled) throw e;
      if (e instanceof LqtaError && e.code === "E_TOO_LARGE") throw e;
      if (attempt >= maxAttempts) throw e;
      resumed = true;
      continue;
    }
    if (total && got < total) {
      if (attempt >= maxAttempts) throw new LqtaError("E_SOURCE_UNREACHABLE", `short body: ${got} of ${total}`, true);
      resumed = true;
      continue;
    }
    break;
  }
  if (got === 0) throw new LqtaError("E_FILE_EMPTY");
  const bytes = new Uint8Array(got);
  let off = 0;
  for (const ch of chunks) { bytes.set(ch, off); off += ch.byteLength; }
  chunks = [];
  return { bytes, mime, total, finalUrl, contentDisposition, attempts: attempt, resumed };
}
