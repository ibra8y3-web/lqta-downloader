import { Analysis } from "./analyze";
import { DownloadCancelled, downloadToMemory } from "./download";
import { Category, contentMismatch, detectCategory, extensionOf, filenameFromHeaders, sanitizeFilename } from "./detect";
import { Repo, Job, now, User } from "./db";
import { Config, Env } from "./env";
import { LqtaError, TelegramError, redact } from "./errors";
import { errText, Lang, t } from "./i18n";
import { humanEta, humanSize, progressBar } from "./format";
import { classifyEngineReason } from "./reasons";
import { BROWSER_HEADERS, safeFetch, safeFetchWithBrowserRetry, sha256Hex } from "./security";
import { MAX_CAPTION, Telegram, SentFile, extractFile, truncate, escapeHtml, Keyboard } from "./telegram";

const SOURCE = "direct_http";

class Cancelled extends Error {}

function cancelKb(lang: Lang, jobId: string): Keyboard {
  return [[{ text: t(lang, "btn_cancel"), callback_data: `cx:${jobId}` }]];
}

interface Ctx { env: Env; cfg: Config; repo: Repo; tg: Telegram; job: Job; user: User; lang: Lang; notify: boolean }

async function status(c: Ctx, text: string, keyboard?: Keyboard, force = false) {
  if (!c.notify && !force) return;
  try {
    if (c.job.chat_id && c.job.message_id) {
      await c.tg.editMessage(c.job.chat_id, c.job.message_id, text, keyboard);
    } else if (c.job.chat_id && force) {
      const m = await c.tg.sendMessage(c.job.chat_id, text, keyboard);
      c.job.message_id = m?.message_id ?? null;
    }
  } catch (e) {
    console.log("status update failed:", redact(String((e as Error).message)));
  }
}

/** Run one job to a terminal state (or back to queued for a retry). Safe to call twice: the claim is atomic. */
export async function runJob(env: Env, cfg: Config, jobId: string): Promise<void> {
  const repo = new Repo(env.DB);
  const job0 = await repo.getJob(jobId);
  if (!job0) return;
  const mode: "url" | "proxy" | "stream" | "processor" | "separate" =
    job0.delivery_mode === "url" ? "url" : job0.delivery_mode === "processor" ? "processor"
      : job0.delivery_mode === "stream" ? "stream" : job0.delivery_mode === "separator" ? "separate" : "proxy";
  const claimed = await repo.transition(jobId, ["queued"], mode === "url" ? "uploading" : "downloading",
    { started_at: now(), locked_at: now(), attempts: job0.attempts + 1, progress: 0, downloaded_bytes: 0, error_code: null, error_message: null });
  if (!claimed) return;
  const job = (await repo.getJob(jobId))!;
  const user = await repo.userById(job.user_id);
  if (!user) return;
  const settings = await repo.getSettings(user.id);
  const c: Ctx = { env, cfg, repo, tg: new Telegram(env, cfg), job, user, lang: user.language, notify: settings?.notifications_enabled !== 0 };
  const name = escapeHtml(job.content_title ?? "file");

  try {
    if (!(await repo.sourceEnabled(SOURCE))) throw new LqtaError("E_UNSUPPORTED_SOURCE", "source disabled");
    await repo.touchSource(SOURCE);
    if (!job.chat_id) throw new LqtaError("E_INTERNAL", "job without chat");
    let sent: SentFile;
    let checksum: string | null = null;
    let finalName = job.content_title ?? "file";
    if (mode === "processor") {
      // First attempt tries the Actions runner; if the dispatch fails, or the runner never starts (the lease sweep
      // re-queues the job and the attempt count grows), the same job goes to the Render processor exactly as before.
      if (job.attempts <= 1 && await startActions(c)) return;
      await startProcessor(c);
      return; // whichever ran reports back through /internal/job-result
    }
    if (mode === "separate") {
      await startSeparator(c);
      return; // the separation service reports back through the same callback
    }
    if (mode === "url") {
      await repo.event(jobId, "started", "url mode");
      await status(c, t(c.lang, "working_url", { name }), undefined);
      try {
        sent = await sendByUrl(c);
      } catch (e) {
        if (e instanceof TelegramError && e.httpStatus === 400) {
          // Telegram could not fetch it (wrong mime type, blocked host, ...). Fall back to the Worker-side download.
          await repo.event(jobId, "fallback", "telegram could not fetch the url, switching to proxy", { reason: e.description });
          await repo.transition(jobId, ["uploading"], "downloading", { delivery_mode: "proxy", locked_at: now() });
          c.job.delivery_mode = "proxy";
          ({ sent, checksum, finalName } = await sendByProxy(c));
        } else throw e;
      }
    } else if (mode === "stream") {
      await repo.event(jobId, "started", "stream mode (no buffering)");
      await status(c, t(c.lang, "working_stream", { name }), undefined);
      ({ sent, checksum, finalName } = await sendByStream(c));
    } else {
      await repo.event(jobId, "started", "proxy mode");
      try {
        ({ sent, checksum, finalName } = await sendByProxy(c));
      } catch (e) {
        if (e instanceof LqtaError && e.code === "E_TOO_LARGE" && cfg.processorUrl && env.PROCESSOR_KEY) {
          await repo.event(jobId, "fallback", "too large for the worker, handing to the processor");
          await repo.transition(jobId, ["downloading"], "downloading", { delivery_mode: "processor", locked_at: now() });
          c.job.delivery_mode = "processor";
          await startProcessor(c);
          return;
        }
        throw e;
      }
    }
    await finish(c, sent, checksum, finalName);
  } catch (e) {
    await handleFailure(c, e, name);
  }
}

async function sendByUrl(c: Ctx): Promise<SentFile> {
  const url = c.job.canonical_url!;
  const res = await c.tg.call("sendDocument", {
    chat_id: c.job.chat_id, document: url, caption: truncate(`🔗 ${new URL(url).hostname}`, MAX_CAPTION),
  });
  const f = extractFile(res);
  if (!f) throw new LqtaError("E_TELEGRAM_REJECTED", "no file in telegram answer");
  return f;
}

function sourceError(status: number, host = ""): LqtaError {
  const where = host ? ` from ${host}` : "";
  return status === 404 || status === 410 ? new LqtaError("E_LINK_EXPIRED", `HTTP ${status}${where}`, false, { status })
    : status === 401 || status === 403 ? new LqtaError("E_NOT_DOWNLOADABLE", `HTTP ${status}${where}`, false, { status })
    : new LqtaError("E_SOURCE_HTTP_ERROR", `HTTP ${status}${where}`, status === 429 || status >= 500, { status });
}

/**
 * Stream the source straight into Telegram: no buffer, no disk, one Content-Length fixed before the first byte.
 * If the source's real length differs from what it declared (or from the analysis), the stream is restarted once
 * with the real number; a second mismatch is a hard error.
 */
async function sendByStream(c: Ctx): Promise<{ sent: SentFile; checksum: string; finalName: string }> {
  const { cfg, job, repo } = c;
  let declared = job.total_bytes ?? 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { response, finalUrl } = await safeFetchWithBrowserRetry(job.canonical_url!, { method: "GET" }, cfg);
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      throw sourceError(response.status, finalUrl.hostname);
    }
    if (!response.body) throw new LqtaError("E_FILE_EMPTY");
    const headerLen = Number(response.headers.get("content-length"));
    const size = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : declared;
    if (!size) { response.body.cancel().catch(() => {}); throw new LqtaError("E_TOO_LARGE", "unknown size for the streamed path"); }
    if (size > cfg.streamMax) { response.body.cancel().catch(() => {}); throw new LqtaError("E_TOO_LARGE", `size ${size}`, false, { limit: cfg.streamMax }); }
    const finalName = job.content_title ?? filenameFromHeaders(response.headers.get("content-disposition"), finalUrl);

    if (attempt === 0 && declared && size !== declared) {
      response.body.cancel().catch(() => {});
      await repo.event(job.id, "restart", "source length changed, restarting the stream once", { declared, size });
      declared = size;
      continue;
    }
    try {
      const res = await c.tg.sendStreamFile("sendDocument", "document",
        { stream: response.body, size, filename: finalName },
        { chat_id: String(job.chat_id), caption: truncate(`🔗 ${new URL(job.canonical_url!).hostname}`, MAX_CAPTION) });
      const f = extractFile(res);
      if (!f) throw new LqtaError("E_TELEGRAM_REJECTED", "no file in telegram answer");
      await repo.transition(job.id, ["downloading"], "downloading", { downloaded_bytes: size, total_bytes: size, progress: 0.5 });
      return { sent: f, checksum: "", finalName };
    } catch (e) {
      if (e instanceof LqtaError && e.code === "E_FILE_MISMATCH" && attempt === 0) {
        await repo.event(job.id, "restart", "byte count mismatch, restarting the stream once", { reason: e.message });
        declared = 0; // take the length from the source on the retry
        continue;
      }
      throw e;
    }
  }
  throw new LqtaError("E_FILE_MISMATCH", "the source kept sending a different number of bytes than it declared");
}

async function readWithTimeout(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new LqtaError("E_TIMEOUT", "stalled", true)), ms); });
  try { return await Promise.race([reader.read(), timeout]); } finally { clearTimeout(timer!); }
}

async function sendByProxy(c: Ctx): Promise<{ sent: SentFile; checksum: string; finalName: string }> {
  const { cfg, repo, job } = c;
  const dl = await downloadToMemory(job.canonical_url!, cfg, {
    limit: cfg.proxyMax,
    knownTotal: job.total_bytes ?? null,
    progressIntervalMs: cfg.progressIntervalMs,
    hooks: {
      onProgress: async (got: number, total: number | null, speed: number) => {
        await repo.progress(job.id, got, total ?? null, speed);
        const frac = total ? got / total : null;
        await status(c, t(c.lang, "progress", {
          name: escapeHtml(finalNameOf(job)), bar: progressBar(frac), percent: frac === null ? "?" : `${Math.floor(frac * 100)}%`,
          done: humanSize(got), total: humanSize(total ?? null), speed: `${humanSize(speed)}/s`,
          eta: total && speed > 0 ? humanEta((total - got) / speed) : "?",
        }), cancelKb(c.lang, job.id));
      },
      isCancelled: async () => { const cur = await repo.getJob(job.id); return !cur || cur.status === "cancelled"; },
    },
  }).catch((e: unknown) => { if (e instanceof DownloadCancelled) throw new Cancelled(); throw e; });
  if (dl.attempts > 1) await repo.event(job.id, "resume", `finished after ${dl.attempts} attempts`, { resumed: dl.resumed, bytes: dl.bytes.byteLength });

  const finalName = job.content_title ?? filenameFromHeaders(dl.contentDisposition, new URL(dl.finalUrl));
  const ext = extensionOf(finalName);
  if (contentMismatch(ext, dl.bytes.subarray(0, 512))) throw new LqtaError("E_FILE_MISMATCH", ext);

  const checksum = await sha256Hex(dl.bytes);
  const cur = await repo.getJob(job.id);
  if (!cur || cur.status === "cancelled") throw new Cancelled();
  await repo.progress(job.id, dl.bytes.byteLength, dl.bytes.byteLength, null);
  const moved = await repo.transition(job.id, ["downloading"], "uploading", { locked_at: now() });
  if (!moved) throw new Cancelled();
  await status(c, t(c.lang, "uploading", { name: escapeHtml(finalName) }));
  const sent = await uploadBytes(c, finalName, dl.bytes, dl.mime, detectCategory(finalName, dl.mime));
  return { sent, checksum, finalName };
}

const finalNameOf = (job: Job) => job.content_title ?? "file";

async function uploadBytes(c: Ctx, name: string, bytes: Uint8Array, mime: string | null, category: Category): Promise<SentFile> {
  const caption = truncate(`🔗 ${new URL(c.job.canonical_url!).hostname}`, MAX_CAPTION);
  const build = (method: string, field: string) => {
    const fd = new FormData();
    fd.append("chat_id", String(c.job.chat_id));
    fd.append("caption", caption);
    if (method === "sendVideo") fd.append("supports_streaming", "true");
    fd.append(field, new Blob([bytes], { type: mime ?? "application/octet-stream" }), sanitizeFilename(name));
    return fd;
  };
  const attempts: [string, string][] =
    category === "videos" ? [["sendVideo", "video"], ["sendDocument", "document"]]
    : category === "music" ? [["sendAudio", "audio"], ["sendDocument", "document"]]
    : [["sendDocument", "document"]];
  let lastErr: unknown;
  for (const [method, field] of attempts) {
    try {
      const res = await c.tg.call(method, build(method, field));
      const f = extractFile(res);
      if (!f) throw new LqtaError("E_TELEGRAM_REJECTED", "no file in telegram answer");
      return f;
    } catch (e) {
      lastErr = e;
      if (!(e instanceof TelegramError && e.httpStatus === 400)) throw e; // only a 400 justifies trying as plain document
    }
  }
  throw lastErr;
}

function classify(e: unknown): { code: string; message: string; transient: boolean; extra: Record<string, unknown> } {
  if (e instanceof LqtaError) return { code: e.code, message: e.message, transient: e.transient, extra: e.extra };
  if (e instanceof TelegramError) {
    const transient = e.httpStatus === 429 || e.httpStatus >= 500;
    return { code: transient ? "E_TELEGRAM_UNAVAILABLE" : "E_TELEGRAM_REJECTED", message: e.description, transient, extra: {} };
  }
  return { code: "E_INTERNAL", message: redact(String((e as Error)?.message ?? e)), transient: true, extra: {} };
}

async function handleFailure(c: Ctx, e: unknown, name: string) {
  const { repo, job, cfg } = c;
  if (e instanceof Cancelled) {
    await repo.event(job.id, "cancelled");
    await status(c, t(c.lang, "cancelled", { name }), undefined, true);
    return;
  }
  const f = classify(e);
  console.log(`job ${job.id} failed: ${f.code} ${redact(f.message)}`);
  const attempts = job.attempts;
  const active = ["downloading", "uploading", "processing", "analyzing"];
  const waking = f.code === "E_PROCESSOR_WAKING";
  const maxAttempts = waking ? cfg.maxAttempts + 4 : cfg.maxAttempts;
  if (f.transient && attempts < maxAttempts) {
    const delay = waking ? PROCESSOR_BUSY_DELAY_MS : cfg.retryDelayMs * 2 ** (attempts - 1);
    const ok = await repo.transition(job.id, active, "queued", { retry_at: now() + delay, error_code: f.code, error_message: f.message.slice(0, 500) });
    if (ok) {
      await repo.event(job.id, "retry_scheduled", f.code, { attempt: attempts, delay_ms: delay });
      await status(c, waking ? t(c.lang, "processor_waking", { name }) : t(c.lang, "retrying", { code: f.code, n: attempts + 1, max: cfg.maxAttempts, name }),
        waking ? cancelKb(c.lang, job.id) : undefined, true);
    }
    return;
  }
  const ok = await repo.transition(job.id, active, "failed", { completed_at: now(), error_code: f.code, error_message: f.message.slice(0, 500) });
  if (!ok) return; // cancelled or finished meanwhile
  await repo.event(job.id, "failed", f.code, { message: f.message.slice(0, 300) });
  const limit = humanSize((f.extra.limit as number) ?? cfg.proxyMax);
  await status(c, t(c.lang, "failed", { name, reason: errText(c.lang, f.code, { limit }), code: f.code }),
    f.transient ? [[{ text: t(c.lang, "btn_retry"), callback_data: `rt:${job.id}` }]] : undefined, true);
}

/** Cron: pick up retries and jobs whose worker died. */
export async function sweepJobs(env: Env, cfg: Config, run: (p: Promise<unknown>) => void): Promise<number> {
  const repo = new Repo(env.DB);
  const due = await repo.dueJobs(cfg.leaseMs, 5);
  let n = 0;
  for (const j of due) {
    if (j.status !== "queued") {
      // lease expired: worker died mid-run
      if (j.attempts >= cfg.maxAttempts + (j.delivery_mode === "processor" ? 4 : 0)) {
        if (await repo.transition(j.id, [j.status], "failed", { completed_at: now(), error_code: "E_TIMEOUT", error_message: "worker lease expired" })) {
          await repo.event(j.id, "failed", "E_TIMEOUT", { reason: "lease expired" });
        }
        continue;
      }
      if (!(await repo.transition(j.id, [j.status], "queued", { retry_at: null }))) continue;
      await repo.event(j.id, "recovered", `from ${j.status}`);
    }
    run(runJob(env, cfg, j.id));
    n++;
  }
  return n;
}

/** Everything the bot needs to enqueue a confirmed preview. */
export async function enqueueFromAnalysis(
  repo: Repo, user: User, chatId: number, messageId: number, a: Analysis, mode: "url" | "proxy" | "stream" | "processor", key: string, op = "none",
): Promise<{ job: Job; created: boolean }> {
  return repo.createJob({
    userId: user.id, sourceName: SOURCE, url: a.finalUrl, title: a.filename, contentType: a.mime ?? undefined,
    totalBytes: a.size, chatId, messageId, idempotencyKey: key, mode, status: "queued",
    sourceData: { host: a.host, category: a.category, original: a.url, operation: op, engine: a.adapter === "engine" },
  });
}

export async function finish(c: Ctx, sent: SentFile, checksum: string | null, finalName: string): Promise<void> {
  const { repo, job, user } = c;
  const name = escapeHtml(job.content_title ?? finalName);
  const settings = await repo.getSettings(user.id);
  const category: Category = detectCategory(finalName, sent.mime_type);
  let saved = false;
  if (settings?.auto_save !== 0) {
    await repo.addFile({
      userId: user.id, jobId: job.id, name: sent.file_name ?? finalName, mime: sent.mime_type ?? null, ext: extensionOf(finalName) || null,
      size: sent.file_size ?? job.total_bytes ?? null, checksum, duration: sent.duration ?? null, width: sent.width ?? null,
      height: sent.height ?? null, category, fileId: sent.file_id, uniqueId: sent.file_unique_id, kind: sent.kind,
    });
    saved = true;
  }
  const ok = await repo.transition(job.id, ["uploading", "downloading", "processing"], "completed",
    { completed_at: now(), progress: 1, error_code: null, error_message: null, content_type: sent.mime_type ?? job.content_type });
  if (!ok) return; // already completed (duplicate callback) or cancelled
  await repo.event(job.id, "completed", undefined, { saved });
  await status(c, t(c.lang, "done", { name, size: humanSize(sent.file_size ?? job.total_bytes), saved: saved ? t(c.lang, "done_saved") : "" }),
    saved ? [[{ text: t(c.lang, "btn_library"), callback_data: "lib" }]] : undefined, true);
}

/**
 * Hand one library file to the separation service. It is a separate machine on purpose: HTDemucs needs ~1.8 GB and
 * the free 512 MB box cannot hold it, so this path is only taken when SEPARATOR_URL and SEPARATOR_KEY are set.
 * Nothing here touches the download paths.
 */
async function startSeparator(c: Ctx): Promise<void> {
  const { cfg, env, job, repo } = c;
  const sd = JSON.parse(job.source_data || "{}");
  if (!cfg.separatorUrl || !env.SEPARATOR_KEY) throw new LqtaError("E_SEPARATION_UNAVAILABLE", "no separator configured");
  if (!cfg.publicUrl) throw new LqtaError("E_SEPARATION_UNAVAILABLE", "no public URL for the callback");
  if (!sd.file_id) throw new LqtaError("E_SEPARATION_FAILED", "job without a file id");
  const body = JSON.stringify({
    job_id: job.id, file_id: sd.file_id, mode: sd.mode ?? "vocals", chat_id: job.chat_id,
    title: job.content_title ?? "audio", callback_url: `${cfg.publicUrl}/internal/job-result`,
  });
  await status(c, t(c.lang, "separate_queued", { name: escapeHtml(job.content_title ?? "audio") }), cancelKb(c.lang, job.id));
  let res: Response;
  try {
    res = await fetch(`${cfg.separatorUrl}/v1/jobs`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env.SEPARATOR_KEY}` }, body,
      signal: AbortSignal.timeout(25_000),
    });
  } catch {
    throw new LqtaError("E_SEPARATION_UNAVAILABLE", "separator not reachable", true);
  }
  if (res.status === 202 || res.status === 409) {
    await repo.event(job.id, "separator_accepted", `HTTP ${res.status}`);
    await repo.progress(job.id, 0, job.total_bytes, null);
    return;
  }
  if (res.status === 401 || res.status === 403) throw new LqtaError("E_SEPARATION_UNAVAILABLE", "separator rejected the key");
  const text = (await res.text().catch(() => "")).slice(0, 200);
  throw new LqtaError("E_SEPARATION_FAILED", text || `separator HTTP ${res.status}`, res.status >= 500 || res.status === 429);
}

/** Several files came back from one job (the stems). Save them all, then close the job once. */
async function finishMany(c: Ctx, files: any[]): Promise<void> {
  const { repo, job, user } = c;
  const settings = await repo.getSettings(user.id);
  const saved: string[] = [];
  if (settings?.auto_save !== 0) {
    for (const f of files) {
      if (!f?.file_id) continue;
      const name = String(f.name ?? "stem");
      await repo.addFile({
        userId: user.id, jobId: job.id, name, mime: f.mime ?? null, ext: extensionOf(name) || null,
        size: f.size ?? null, checksum: null, duration: null, width: null, height: null,
        category: detectCategory(name, f.mime ?? null), fileId: String(f.file_id), uniqueId: f.file_unique_id ?? null,
        kind: f.mime && String(f.mime).startsWith("audio/") ? "audio" : "document",
      });
      saved.push(name);
    }
  }
  const ok = await repo.transition(job.id, ["uploading", "downloading", "processing"], "completed",
    { completed_at: now(), progress: 1, error_code: null, error_message: null });
  if (!ok) return;
  await repo.event(job.id, "completed", `stems: ${saved.length}`);
  await status(c, t(c.lang, "separate_done", { n: saved.length || files.length }),
    [[{ text: t(c.lang, "btn_library"), callback_data: "lib" }]], true);
}

async function ctxFor(env: Env, cfg: Config, job: Job): Promise<Ctx | null> {
  const repo = new Repo(env.DB);
  const user = await repo.userById(job.user_id);
  if (!user) return null;
  const settings = await repo.getSettings(user.id);
  return { env, cfg, repo, tg: new Telegram(env, cfg), job, user, lang: user.language, notify: settings?.notifications_enabled !== 0 };
}

/** Dispatch one job id to the GitHub Actions runner. The body never travels through GitHub: the runner fetches it
 * back from /internal/job/<id> with a signed request. Returns false when it did not dispatch, so the caller can fall
 * back to the Render processor. */
async function startActions(c: Ctx): Promise<boolean> {
  const { cfg, env, job, repo } = c;
  if (!cfg.actionsEnabled || !env.ACTIONS_TOKEN || !cfg.actionsRepo || !cfg.publicUrl) return false;
  const name = escapeHtml(job.content_title ?? "file");
  await status(c, t(c.lang, "processor_waking", { name }), cancelKb(c.lang, job.id));
  try {
    const res = await fetch(`https://api.github.com/repos/${cfg.actionsRepo}/actions/workflows/${cfg.actionsWorkflow}/dispatches`, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28", authorization: `Bearer ${env.ACTIONS_TOKEN}`,
      },
      body: JSON.stringify({ ref: cfg.actionsRef, inputs: { job_id: job.id, dry_run: "0" } }),
      signal: AbortSignal.timeout(20_000),
    });
    res.body?.cancel().catch(() => {});
    if (res.status !== 204) {
      await repo.event(job.id, "actions_dispatch_failed", `HTTP ${res.status}`);
      return false;
    }
  } catch (e) {
    await repo.event(job.id, "actions_dispatch_failed", redact(String((e as Error)?.message ?? e)).slice(0, 120));
    return false;
  }
  await repo.event(job.id, "actions_dispatched", "job id only");
  await repo.progress(job.id, 0, job.total_bytes, null);
  return true;
}

const PROCESSOR_BUSY_DELAY_MS = 20_000;

/** Hand the job to the Render processor. It may be asleep: connection failures and 5xx become a retry with a "preparing worker" message. */
async function startProcessor(c: Ctx): Promise<void> {
  const { cfg, env, job, repo } = c;
  if (!cfg.processorUrl || !env.PROCESSOR_KEY || !cfg.publicUrl) throw new LqtaError("E_TOO_LARGE", "no processor", false, { limit: cfg.proxyMax });
  const sd = JSON.parse(job.source_data || "{}");
  const body = JSON.stringify({
    job_id: job.id, url: job.canonical_url, chat_id: job.chat_id, filename: job.content_title, operation: sd.operation ?? "none",
    max_bytes: cfg.processorMax, callback_url: `${cfg.publicUrl}/internal/job-result`, category: sd.category ?? "other",
    caption: `🔗 ${new URL(job.canonical_url!).hostname}`,
    engine: sd.engine === true,
  });
  await status(c, t(c.lang, "processor_waking", { name: escapeHtml(job.content_title ?? "file") }), cancelKb(c.lang, job.id));
  let res: Response;
  try {
    res = await fetch(`${cfg.processorUrl}/v1/jobs`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env.PROCESSOR_KEY}` }, body,
      signal: AbortSignal.timeout(25_000),
    });
  } catch {
    throw new LqtaError("E_PROCESSOR_WAKING", "processor not reachable (asleep?)", true);
  }
  if (res.status === 202 || res.status === 409) { // 409: already running or done, it will call back
    await repo.event(job.id, "processor_accepted", `HTTP ${res.status}`);
    await repo.progress(job.id, 0, job.total_bytes, null);
    return;
  }
  const text = (await res.text().catch(() => "")).slice(0, 200);
  if (res.status === 401 || res.status === 403) throw new LqtaError("E_INTERNAL", "processor rejected the key");
  if (res.status === 413) throw new LqtaError("E_TOO_LARGE", text, false, { limit: cfg.processorMax });
  throw new LqtaError("E_PROCESSOR_WAKING", `processor HTTP ${res.status}`, res.status >= 500 || res.status === 429);
}

async function verifySignature(key: string, ts: string, body: string, sig: string): Promise<boolean> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${ts}.${body}`)));
  const expect = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  return timingSafeEqual(expect, sig);
}

import { timingSafeEqual } from "./security";

/** POST /internal/job-result: signed callbacks from the processor (progress, done, failed). */
export async function handleProcessorCallback(request: Request, env: Env, cfg: Config): Promise<Response> {
  const body = await request.text();
  const ts = request.headers.get("x-lqta-timestamp") ?? "";
  const sig = request.headers.get("x-lqta-signature") ?? "";
  // two services report here: the download processor and the separation service. Each signs with its own key.
  const keys = [env.PROCESSOR_KEY, env.SEPARATOR_KEY].filter(Boolean) as string[];
  const fresh = !!ts && !!sig && Math.abs(Date.now() - Number(ts)) <= 10 * 60_000;
  let verified = false;
  for (const k of keys) if (fresh && await verifySignature(k, ts, body, sig)) { verified = true; break; }
  if (!verified) return new Response("forbidden", { status: 403 });
  let msg: any;
  try { msg = JSON.parse(body); } catch { return new Response("bad request", { status: 400 }); }
  const repo = new Repo(env.DB);
  const job = await repo.getJob(String(msg.job_id));
  if (!job) return new Response("unknown job", { status: 404 });
  const c = await ctxFor(env, cfg, job);
  if (!c) return new Response("gone", { status: 410 });
  const name = escapeHtml(job.content_title ?? "file");

  if (msg.type === "progress") {
    const stage = msg.stage === "processing" ? "processing" : msg.stage === "uploading" ? "uploading" : "downloading";
    await repo.transition(job.id, ["downloading", "processing", "uploading"], stage, { locked_at: now() });
    if (stage === "downloading") await repo.progress(job.id, Number(msg.downloaded) || 0, msg.total ? Number(msg.total) : null, msg.speed ? Number(msg.speed) : null);
    const cur = await repo.getJob(job.id);
    if (cur?.status === "cancelled") return Response.json({ cancel: true }); // processor stops on this
    const total = msg.total ? Number(msg.total) : job.total_bytes;
    const got = Number(msg.downloaded) || 0;
    const frac = total ? got / total : null;
    if (stage === "downloading") {
      await status(c, t(c.lang, "progress", {
        name, bar: progressBar(frac), percent: frac === null ? "?" : `${Math.floor(frac * 100)}%`, done: humanSize(got),
        total: humanSize(total ?? null), speed: `${humanSize(Number(msg.speed) || 0)}/s`,
        eta: total && msg.speed > 0 ? humanEta((total - got) / msg.speed) : "?",
      }), cancelKb(c.lang, job.id));
    } else {
      await status(c, t(c.lang, stage === "processing" ? "processing" : "uploading", { name }));
    }
    return Response.json({ ok: true });
  }
  if (msg.type === "done" && Array.isArray(msg.files) && msg.files.length) {
    await finishMany(c, msg.files);
    return Response.json({ ok: true });
  }
  if (msg.type === "done" && msg.file?.file_id) {
    await finish(c, msg.file as SentFile, msg.checksum ?? null, String(msg.filename ?? job.content_title ?? "file"));
    return Response.json({ ok: true });
  }
  if (msg.type === "failed") {
    const code = String(msg.code ?? "E_INTERNAL");
    const known = ["E_INVALID_URL","E_BLOCKED_URL","E_NOT_DOWNLOADABLE","E_SOURCE_UNREACHABLE","E_SOURCE_HTTP_ERROR","E_LINK_EXPIRED","E_TOO_LARGE","E_TIMEOUT","E_FILE_MISMATCH","E_FILE_EMPTY","E_TELEGRAM_REJECTED","E_TELEGRAM_UNAVAILABLE","E_PROCESSING_FAILED","E_INTERNAL","E_ENGINE_FAILED","E_ENGINE_PENDING","E_TOO_LARGE_FOR_FREE_PLAN","E_SEPARATION_FAILED","E_SEPARATION_NO_RAM","E_SEPARATION_UNAVAILABLE"];
    // the processor names its own reason: keep it (and its kind) so the reply is about this file, not a generic error
    const reason = String(msg.message ?? "").slice(0, 300);
    const extra: Record<string, unknown> = { limit: cfg.processorMax };
    if (code === "E_ENGINE_FAILED") { extra.reason = reason; extra.reasonKind = classifyEngineReason(reason); }
    await handleFailure(c, new LqtaError((known.includes(code) ? code : "E_INTERNAL") as any, reason, !!msg.transient, extra), name);
    return Response.json({ ok: true });
  }
  return new Response("bad request", { status: 400 });
}

/** GET /internal/job/<id>: the runner's copy of the job body, signed with the processor key. The body is built from
 * the job row, so GitHub only ever sees the id. */
export async function handleJobFetch(request: Request, env: Env, cfg: Config): Promise<Response> {
  const ts = request.headers.get("x-lqta-timestamp") ?? "";
  const sig = request.headers.get("x-lqta-signature") ?? "";
  const fresh = !!ts && !!sig && Math.abs(Date.now() - Number(ts)) <= 10 * 60_000;
  const key = env.PROCESSOR_KEY;
  if (!key || !cfg.publicUrl) return new Response("not configured", { status: 503 });
  if (!fresh || !(await verifySignature(key, ts, "", sig))) return new Response("forbidden", { status: 403 });
  const id = new URL(request.url).pathname.split("/").filter(Boolean).pop() ?? "";
  const repo = new Repo(env.DB);
  const job = await repo.getJob(id);
  if (!job) return new Response("unknown job", { status: 404 });
  if (job.status !== "downloading" && job.status !== "queued") return new Response("not running", { status: 409 });
  const sd = JSON.parse(job.source_data || "{}");
  const host = (() => { try { return new URL(job.canonical_url!).hostname; } catch { return ""; } })();
  return Response.json({
    job_id: job.id, url: job.canonical_url, chat_id: job.chat_id, filename: job.content_title,
    operation: sd.operation ?? "none", max_bytes: cfg.processorMax,
    callback_url: `${cfg.publicUrl}/internal/job-result`, category: sd.category ?? "other",
    caption: host ? `\u{1F517} ${host}` : "", engine: sd.engine === true,
  });
}
