import { Analysis, analyzeUrl, deliveryMode, extractUrls, planDelivery, Operation } from "./analyze";
import { CATEGORIES, detectCategory, extensionOf, sanitizeFilename } from "./detect";
import { ACTIVE, FileRow, Job, Repo, User } from "./db";
import { Config, Env, TG_UPLOAD_LIMIT } from "./env";
import { LqtaError, redact } from "./errors";
import { humanSize } from "./format";
import { Lang, errText, t } from "./i18n";
import { enqueueFromAnalysis, runJob } from "./jobs";
import { Keyboard, Telegram, escapeHtml, extractFile, resendByFileId, truncate } from "./telegram";

const PAGE = 8;
export const COMMANDS = ["start", "help", "download", "library", "search", "folders", "queue", "active", "history", "cancel", "settings", "language", "storage", "privacy", "delete_me"];
const ADMIN_COMMANDS = ["admin", "stats", "users", "jobs", "sources", "workers", "maintenance"];

interface Ctx { env: Env; cfg: Config; repo: Repo; tg: Telegram; user: User; lang: Lang; chatId: number; waitUntil: (p: Promise<unknown>) => void }

const EMOJI: Record<string, string> = { pending: "🕓", analyzing: "🔎", queued: "⏳", downloading: "⬇️", processing: "⚙️", uploading: "📤", completed: "✅", failed: "❌", cancelled: "🚫" };

function mainMenu(lang: Lang): Keyboard {
  return [
    [{ text: t(lang, "btn_download"), callback_data: "menu:dl" }, { text: t(lang, "btn_library"), callback_data: "lib" }],
    [{ text: t(lang, "btn_active"), callback_data: "menu:act" }, { text: t(lang, "btn_history"), callback_data: "hs:0" }],
    [{ text: t(lang, "btn_settings"), callback_data: "menu:set" }, { text: t(lang, "btn_help"), callback_data: "menu:help" }],
  ];
}
const menuBtn = (lang: Lang) => [{ text: t(lang, "btn_menu"), callback_data: "menu:home" }];
const catName = (lang: Lang, c: string) => t(lang, `cat_${c}`);
const isAdmin = (c: Ctx) => c.user.role === "admin" && c.cfg.adminIds.has(c.user.telegram_id);
const token = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

export async function handleUpdate(update: any, env: Env, cfg: Config, repo: Repo, waitUntil: (p: Promise<unknown>) => void): Promise<void> {
  if (typeof update?.update_id !== "number") return;
  if (!(await repo.claimUpdate(update.update_id))) return; // Telegram retried a delivery we already processed
  const tg = new Telegram(env, cfg);
  const from = update.message?.from ?? update.callback_query?.from;
  const chatId: number | undefined = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
  if (!from || !chatId || from.is_bot) return;
  if ((update.message?.chat?.type ?? update.callback_query?.message?.chat?.type) !== "private") return; // private chats only
  const user = await repo.upsertUser(from, cfg);
  const c: Ctx = { env, cfg, repo, tg, user, lang: user.language, chatId, waitUntil };
  try {
    if (update.callback_query) await onCallback(c, update.callback_query);
    else if (update.message) await onMessage(c, update.message);
  } catch (e) {
    console.log("update failed:", redact(String((e as Error)?.stack ?? e)));
    await tg.sendMessage(chatId, errText(c.lang, "E_INTERNAL")).catch(() => {});
  }
}

async function gate(c: Ctx, isStartOrPrivacy: boolean): Promise<boolean> {
  if (c.user.account_status === "suspended") { await c.tg.sendMessage(c.chatId, t(c.lang, "suspended")); return false; }
  if (!isAdmin(c) && (await c.repo.getState("maintenance")) === "on") { await c.tg.sendMessage(c.chatId, t(c.lang, "maintenance")); return false; }
  if (!c.user.privacy_accepted_at && !isStartOrPrivacy) { await c.tg.sendMessage(c.chatId, t(c.lang, "privacy_required")); return false; }
  return true;
}

// ------------------------------------------------------------------ messages
async function onMessage(c: Ctx, m: any) {
  const text: string = (m.text ?? m.caption ?? "").trim();
  const cmd = text.startsWith("/") ? text.split(/\s+/)[0].slice(1).split("@")[0].toLowerCase() : null;
  const arg = cmd ? text.slice(text.indexOf(cmd) + cmd.length).replace(/^@\S+/, "").trim() : "";
  if (!(await gate(c, cmd === "start" || cmd === "privacy"))) return;

  if (cmd) {
    if (ADMIN_COMMANDS.includes(cmd)) return adminCommand(c, cmd, arg);
    switch (cmd) {
      case "start": return cmdStart(c);
      case "help": return help(c);
      case "download": return arg ? handleLinks(c, arg, m.message_id) : void (await c.tg.sendMessage(c.chatId, t(c.lang, "send_link")));
      case "library": return libraryRoot(c);
      case "search": return arg ? runSearch(c, arg) : startSearch(c);
      case "folders": return folderList(c);
      case "queue": return queueList(c);
      case "active": return activeList(c);
      case "history": return historyPage(c, 0);
      case "cancel": return cancelList(c, arg);
      case "settings": return settingsView(c);
      case "language": return void (await c.tg.sendMessage(c.chatId, t(c.lang, "language_pick"), [[{ text: "العربية", callback_data: "lg:ar" }, { text: "English", callback_data: "lg:en" }]]));
      case "storage": return storageView(c);
      case "privacy": return void (await c.tg.sendMessage(c.chatId, t(c.lang, "privacy_text"), c.user.privacy_accepted_at ? undefined : [[{ text: t(c.lang, "privacy_accept"), callback_data: "pv:ok" }]]));
      case "delete_me": return void (await c.tg.sendMessage(c.chatId, t(c.lang, "delete_me_confirm"), [[{ text: t(c.lang, "btn_yes_delete"), callback_data: "dm:y" }, { text: t(c.lang, "btn_cancel"), callback_data: "menu:home" }]]));
      default: return void (await c.tg.sendMessage(c.chatId, t(c.lang, "help", { limit: humanSize(Math.max(c.cfg.streamMax, c.cfg.proxyMax)) })));
    }
  }
  const file = extractFile(m);
  if (file) return receiveFile(c, m, file);
  if (text && !extractUrls(text).length) {
    const input = await takeInput(c);
    if (input) return handleInput(c, input, text);
  }
  if (text) {
    const urls = extractUrls(text);
    if (urls.length) return handleLinks(c, text, m.message_id);
  }
  await c.tg.sendMessage(c.chatId, t(c.lang, "unsupported_msg"));
}

async function cmdStart(c: Ctx) {
  if (!c.user.privacy_accepted_at) {
    await c.tg.sendMessage(c.chatId, t(c.lang, "privacy_text"), [[{ text: t(c.lang, "privacy_accept"), callback_data: "pv:ok" }]]);
    return;
  }
  await c.tg.sendMessage(c.chatId, t(c.lang, "welcome"), mainMenu(c.lang));
}

async function help(c: Ctx) {
  await c.tg.sendMessage(c.chatId, t(c.lang, "help", { limit: humanSize(Math.max(c.cfg.streamMax, c.cfg.proxyMax)) }), [menuBtn(c.lang)]);
}

// ------------------------------------------------------------------ links
const processorOn = (c: Ctx) => !!(c.cfg.processorUrl && c.env.PROCESSOR_KEY && c.cfg.publicUrl);

async function handleLinks(c: Ctx, text: string, messageId: number) {
  const urls = extractUrls(text, 10);
  if (!urls.length) return void (await c.tg.sendMessage(c.chatId, errText(c.lang, "E_INVALID_URL")));
  if (!(await c.repo.sourceEnabled("direct_http"))) return void (await c.tg.sendMessage(c.chatId, t(c.lang, "source_disabled")));
  const all = text.match(/[a-z][a-z0-9+.-]{1,15}:\/\/\S+/gi) ?? [];
  if (all.length > urls.length) await c.tg.sendMessage(c.chatId, t(c.lang, "too_many_links", { n: urls.length }));
  if (urls.length > 1) return handleBatch(c, urls, messageId);

  const url = urls[0];
  try {
    const a = await analyzeAttempt(c, url);
    deliveryMode(a, c.cfg, { processor: processorOn(c) }); // pre-flight: refuses anything Telegram could never accept
    const mode = deliveryMode(a, c.cfg, { processor: processorOn(c) });
    const dup = await c.repo.findFileByUrl(c.user.id, [a.url, a.finalUrl]); // same source already in the library
    const tok = token();
    await c.repo.putPending(tok, c.user.id, c.chatId, { a });
    const kb: Keyboard = [[{ text: t(c.lang, "btn_confirm"), callback_data: `go:${tok}:n` }]];
    if (dup) kb.push([{ text: t(c.lang, "btn_resend_saved"), callback_data: `ls:${dup.id}` }]);
    if (processorOn(c)) {
      const extra = [];
      if (a.category === "videos") extra.push({ text: "🎵 MP3", callback_data: `go:${tok}:a` });
      if (a.category === "videos" && a.ext !== "mp4") extra.push({ text: "🎬 MP4", callback_data: `go:${tok}:m` });
      if (a.category === "music" && a.ext !== "mp3") extra.push({ text: "🎵 MP3", callback_data: `go:${tok}:a` });
      if (extra.length) kb.push(extra);
    }
    kb.push([{ text: t(c.lang, "btn_cancel"), callback_data: `no:${tok}` }]);
    if (processorOn(c) && mode === "processor" && c.cfg.publicUrl) c.waitUntil(warmProcessor(c)); // wake the Render service while the user reads the preview
    if (dup) await c.tg.sendMessage(c.chatId, t(c.lang, "dup_notice", { name: escapeHtml(dup.original_name), size: humanSize(dup.file_size) }));
    await c.tg.sendMessage(c.chatId, t(c.lang, "preview", {
      name: escapeHtml(truncate(a.filename, 200)), category: catName(c.lang, a.category), size: humanSize(a.size), host: escapeHtml(a.host),
      kind: a.viaPage ? t(c.lang, "kind_page") : t(c.lang, "kind_direct"),
      note: (mode === "url" ? t(c.lang, "note_url") : mode === "stream" ? t(c.lang, "note_stream") : t(c.lang, "note_proxy"))
        + (a.viaPage ? "\n" + t(c.lang, "note_from_page", { page: escapeHtml(a.host) }) : "")
        + (a.viaPage && a.category === "images" ? "\n" + t(c.lang, "note_cover_image") : ""),
    }), kb);
  } catch (e) {
    await sendRefusal(c, e);
  }
}

/**
 * Analyse a link and keep a record of the attempt, success or failure. A failure used to leave nothing behind, which
 * made a link the bot refused impossible to diagnose afterwards.
 */
async function analyzeAttempt(c: Ctx, url: string): Promise<Analysis> {
  try {
    const a = await analyzeUrl(url, c.cfg, c.env);
    c.waitUntil(c.repo.logAnalysis({ userId: c.user.id, chatId: c.chatId, url, host: a.host, adapter: a.adapter ?? null,
      outcome: "ok", errorCode: null, reason: `${a.category} ${a.size ?? "?"}` }));
    return a;
  } catch (e) {
    const code = e instanceof LqtaError ? e.code : "E_INTERNAL";
    const reason = e instanceof LqtaError ? String(e.extra.reason ?? e.message ?? "") : String((e as Error)?.message ?? e);
    c.waitUntil(c.repo.logAnalysis({ userId: c.user.id, chatId: c.chatId, url, host: hostOf(url), adapter: null,
      outcome: "error", errorCode: code, reason }));
    throw e;
  }
}

const hostOf = (url: string) => { try { return new URL(url).hostname; } catch { return null; } };

/** Explain a refusal, and when the site still hands over its cover image, offer that as a last resort. */
async function sendRefusal(c: Ctx, e: unknown) {
  const cover = e instanceof LqtaError && (e.code === "E_ENGINE_PENDING" || e.code === "E_ENGINE_FAILED") ? (e.extra.cover as Analysis | undefined) : undefined;
  if (!cover) return void (await c.tg.sendMessage(c.chatId, explain(c, e)));
  const tok = token();
  await c.repo.putPending(tok, c.user.id, c.chatId, { a: cover });
  await c.tg.sendMessage(c.chatId, `${explain(c, e)}\n\n${t(c.lang, "note_cover_image")}`, [[{ text: t(c.lang, "btn_cover_only"), callback_data: `go:${tok}:n` }]]);
}

/** More than one link in one message: analyse them all, queue the good ones without a per-link confirm, report the count. */
async function handleBatch(c: Ctx, urls: string[], messageId: number) {
  let added = 0;
  const failures: string[] = [];
  for (const url of urls) {
    try {
      const a = await analyzeAttempt(c, url);
      const mode = deliveryMode(a, c.cfg, { processor: processorOn(c) });
      const dup = await c.repo.findFileByUrl(c.user.id, [a.url, a.finalUrl]);
      if (dup) { failures.push(`↩️ ${truncate(a.filename, 60)} — ${t(c.lang, "batch_dup")}`); continue; }
      const { job, created } = await enqueueFromAnalysis(c.repo, c.user, c.chatId, messageId, a, mode, `batch:${a.url}:${a.size ?? 0}`, "none");
      if (!created) { failures.push(`↩️ ${truncate(a.filename, 60)} — ${t(c.lang, "link_in_flight")}`); continue; }
      added++;
      c.waitUntil(runJob(c.env, c.cfg, job.id).catch(() => {}));
    } catch (e) {
      const reason = e instanceof LqtaError ? errText(c.lang, e.code, { limit: humanSize((e.extra.limit as number) ?? c.cfg.proxyMax) }) : t(c.lang, "err_E_INTERNAL");
      failures.push(`❌ ${truncate(new URL(url).hostname, 40)} — ${reason}`);
    }
  }
  const lines = [t(c.lang, "batch_summary", { n: added, total: urls.length })];
  if (failures.length) lines.push("", ...failures.slice(0, 8));
  await c.tg.sendMessage(c.chatId, lines.join("\n"), [[{ text: t(c.lang, "btn_active"), callback_data: "menu:act" }], menuBtn(c.lang)]);
}

const REFUSAL_CODES = new Set(["E_ENGINE_PENDING", "E_ENGINE_FAILED", "E_UNSUPPORTED_SOURCE", "E_NOT_DOWNLOADABLE", "E_SOURCE_HTTP_ERROR", "E_BLOCKED_URL", "E_HLS_UNSUPPORTED"]);

function explain(c: Ctx, e: unknown): string {
  if (e instanceof LqtaError) {
    const reason = String(e.extra.reason ?? "");
    const body = e.code === "E_ENGINE_FAILED"
      ? t(c.lang, `engine_fail_${String(e.extra.reasonKind ?? "other")}`, { reason })
      : errText(c.lang, e.code, { limit: humanSize((e.extra.limit as number) ?? c.cfg.proxyMax), reason });
    const text = `⚠️ ${body}\n<code>${e.code}${e.code === "E_ENGINE_FAILED" && reason ? `: ${escapeHtml(reason)}` : ""}</code>`;
    return REFUSAL_CODES.has(e.code) ? `${text}\n\n${t(c.lang, "alt_send_here")}` : text;
  }
  console.log("unexpected:", redact(String((e as Error)?.message ?? e)));
  return `⚠️ ${errText(c.lang, "E_INTERNAL")}\n<code>E_INTERNAL</code>`;
}

async function warmProcessor(c: Ctx) {
  try { await fetch(`${c.cfg.processorUrl}/health`, { signal: AbortSignal.timeout(20_000) }); } catch { /* it will retry when the job runs */ }
}

/** The mode menu for one library file. The suggestion is the user's call: all four options are real. */
async function separateMenu(c: Ctx, fileId: number, cb: any) {
  const f = await c.repo.getFile(c.user.id, fileId);
  await c.tg.answerCallback(cb.id);
  if (!f) return void (await c.tg.sendMessage(c.chatId, t(c.lang, "not_found"), [menuBtn(c.lang)]));
  const kb: Keyboard = [
    [{ text: t(c.lang, "btn_sep_vocals"), callback_data: `sm:vocals:${fileId}` }],
    [{ text: t(c.lang, "btn_sep_instrumental"), callback_data: `sm:instrumental:${fileId}` }],
    [{ text: t(c.lang, "btn_sep_speech"), callback_data: `sm:speech:${fileId}` }],
    [{ text: t(c.lang, "btn_sep_all"), callback_data: `sm:all:${fileId}` }],
    [{ text: t(c.lang, "btn_cancel"), callback_data: "menu" }],
  ];
  await c.tg.sendMessage(c.chatId, t(c.lang, "separate_title", { name: escapeHtml(f.original_name ?? "file") }), kb);
}

/** Queue one separation. It is its own job and its own mode: the download paths never see it. */
async function startSeparation(c: Ctx, mode: string, fileId: number, cb: any) {
  const f = await c.repo.getFile(c.user.id, fileId);
  if (!f) return void (await c.tg.answerCallback(cb.id, t(c.lang, "not_found"), true));
  if (!c.cfg.separatorUrl) {
    await c.tg.answerCallback(cb.id);
    return void (await c.tg.sendMessage(c.chatId, `⚠️ ${errText(c.lang, "E_SEPARATION_UNAVAILABLE")}\n<code>E_SEPARATION_UNAVAILABLE</code>`, [menuBtn(c.lang)]));
  }
  const { job, created } = await c.repo.createJob({
    userId: c.user.id, sourceName: "separator", title: f.original_name ?? "audio", contentType: f.mime_type ?? undefined,
    totalBytes: f.file_size ?? null, chatId: c.chatId, messageId: cb.message.message_id,
    idempotencyKey: `sep:${f.id}:${mode}:${cb.message.message_id}`, mode: "separator",
    sourceData: { file_id: f.telegram_file_id, mode, category: f.category ?? undefined },
  });
  await c.tg.answerCallback(cb.id, created ? undefined : t(c.lang, "link_in_flight"));
  if (!created) return;
  c.waitUntil(runJob(c.env, c.cfg, job.id));
}

async function confirmLink(c: Ctx, tok: string, opCode: string, cb: any) {
  const pending = await c.repo.getPending<{ a: Analysis }>(tok, c.user.id);
  if (!pending) return void (await c.tg.answerCallback(cb.id, t(c.lang, "preview_expired"), true));
  const op: Operation = opCode === "a" ? "extract_audio" : opCode === "m" ? "to_mp4" : "none";
  let mode;
  try { mode = deliveryMode(pending.a, c.cfg, { processor: processorOn(c), operation: op }); } catch (e) { return void (await c.tg.answerCallback(cb.id, explain(c, e).replace(/<[^>]+>/g, ""), true)); }
  const messageId: number = cb.message.message_id;
  const { job, created } = await enqueueFromAnalysis(c.repo, c.user, c.chatId, messageId, pending.a, mode, `go:${tok}:${opCode}`, op);
  await c.tg.answerCallback(cb.id, created ? undefined : t(c.lang, "link_in_flight"));
  if (!created) return;
  await c.repo.dropPending(tok);
  await c.tg.editMessage(c.chatId, messageId, t(c.lang, "queued", { name: escapeHtml(job.content_title ?? "") }), [[{ text: t(c.lang, "btn_cancel"), callback_data: `cx:${job.id}` }]]);
  c.waitUntil(runJob(c.env, c.cfg, job.id));
}

// ------------------------------------------------------------------ telegram files -> library
async function receiveFile(c: Ctx, m: any, f: NonNullable<ReturnType<typeof extractFile>>) {
  const name = sanitizeFilename(f.file_name ?? `${f.kind}_${f.file_unique_id}${f.kind === "photo" ? ".jpg" : ""}`);
  const category = f.kind === "photo" || f.kind === "animation" && false ? "images" : f.kind === "video" || f.kind === "video_note" || f.kind === "animation" ? "videos"
    : f.kind === "audio" || f.kind === "voice" ? "music" : detectCategory(name, f.mime_type);
  const key = `tg:${c.user.id}:${f.file_unique_id}`;
  const { job } = await c.repo.createJob({
    userId: c.user.id, sourceName: "telegram_file", title: name, contentType: f.mime_type, totalBytes: f.file_size ?? null, chatId: c.chatId,
    messageId: m.message_id, idempotencyKey: `${key}:${m.message_id}`, mode: "telegram_file", status: "uploading", sourceData: { kind: f.kind },
  });
  const r = await c.repo.addFile({
    userId: c.user.id, jobId: job.id, name, mime: f.mime_type, ext: extensionOf(name) || null, size: f.file_size, category, fileId: f.file_id,
    uniqueId: f.file_unique_id, kind: f.kind, duration: f.duration, width: f.width, height: f.height,
  });
  await c.repo.transition(job.id, ["uploading"], "completed", { completed_at: Date.now(), progress: 1 });
  await c.repo.event(job.id, "completed", r.created ? "saved" : "duplicate");
  const canSeparate = ["music", "videos"].includes(category);
  const kb: Keyboard = [
    ...(canSeparate ? [[{ text: t(c.lang, "btn_separate"), callback_data: `sp:${r.id}` }]] : []),
    [{ text: t(c.lang, "btn_send"), callback_data: `ls:${r.id}` }, { text: t(c.lang, "btn_library"), callback_data: "lib" }],
  ];
  await c.tg.sendMessage(c.chatId, t(c.lang, r.created ? "saved_file" : "already_saved", { name: escapeHtml(name), size: humanSize(f.file_size) }) +
    (f.file_size && f.file_size > c.cfg.tgDownloadLimit ? `\n${t(c.lang, "tg_file_big")}` : ""), kb);
}

// ------------------------------------------------------------------ lists
function jobLine(lang: Lang, j: Job) {
  return `${EMOJI[j.status] ?? "•"} ${escapeHtml(truncate(j.content_title ?? j.original_url ?? "?", 60))}${j.total_bytes ? ` · ${humanSize(j.total_bytes)}` : ""}${j.status === "downloading" ? ` · ${Math.floor(j.progress * 100)}%` : ""}`;
}

async function activeList(c: Ctx) {
  const jobs = await c.repo.listActive(c.user.id);
  if (!jobs.length) return void (await c.tg.sendMessage(c.chatId, t(c.lang, "active_none"), [menuBtn(c.lang)]));
  const kb: Keyboard = jobs.slice(0, 10).map((j) => [{ text: `${t(c.lang, "btn_cancel")} ${truncate(j.content_title ?? "", 30)}`, callback_data: `cx:${j.id}` }]);
  await c.tg.sendMessage(c.chatId, `${t(c.lang, "active_title")}\n\n${jobs.map((j) => jobLine(c.lang, j)).join("\n")}`, [...kb, menuBtn(c.lang)]);
}

async function queueList(c: Ctx) {
  const jobs = (await c.repo.listActive(c.user.id)).filter((j) => j.status === "queued" || j.status === "pending");
  if (!jobs.length) return void (await c.tg.sendMessage(c.chatId, t(c.lang, "queue_none"), [menuBtn(c.lang)]));
  const lines = [];
  for (const j of jobs) lines.push(`#${await c.repo.queuePosition(j)} ${jobLine(c.lang, j)}`);
  await c.tg.sendMessage(c.chatId, `${t(c.lang, "queue_title")}\n\n${lines.join("\n")}`, [menuBtn(c.lang)]);
}

async function historyPage(c: Ctx, page: number, edit?: number) {
  const total = await c.repo.countJobs(c.user.id);
  const jobs = await c.repo.listHistory(c.user.id, PAGE, page * PAGE);
  if (!jobs.length && page === 0) return void (await c.tg.sendMessage(c.chatId, t(c.lang, "history_none"), [menuBtn(c.lang)]));
  const nav = [];
  if (page > 0) nav.push({ text: t(c.lang, "btn_prev"), callback_data: `hs:${page - 1}` });
  if ((page + 1) * PAGE < total) nav.push({ text: t(c.lang, "btn_next"), callback_data: `hs:${page + 1}` });
  const kb: Keyboard = [...(nav.length ? [nav] : []), menuBtn(c.lang)];
  const text = `${t(c.lang, "history_title", { page: page + 1 })}\n\n${jobs.map((j) => jobLine(c.lang, j)).join("\n")}`;
  if (edit) await c.tg.editMessage(c.chatId, edit, text, kb); else await c.tg.sendMessage(c.chatId, text, kb);
}

async function cancelList(c: Ctx, arg: string) {
  const jobs = await c.repo.listActive(c.user.id);
  if (arg) {
    const j = jobs.find((x) => x.id === arg || x.id.startsWith(arg));
    if (j) return cancelJob(c, j.id);
  }
  if (!jobs.length) return void (await c.tg.sendMessage(c.chatId, t(c.lang, "cancel_none")));
  await c.tg.sendMessage(c.chatId, t(c.lang, "cancel_pick"), jobs.slice(0, 10).map((j) => [{ text: `✖️ ${truncate(j.content_title ?? "", 40)}`, callback_data: `cx:${j.id}` }]));
}

async function cancelJob(c: Ctx, id: string, cb?: any) {
  const job = await c.repo.getJobFor(c.user.id, id); // ownership check
  if (!job) return void (cb ? c.tg.answerCallback(cb.id, t(c.lang, "file_gone")) : c.tg.sendMessage(c.chatId, t(c.lang, "file_gone")));
  const ok = await c.repo.transition(id, ["pending", "analyzing", "queued", "downloading"], "cancelled", { completed_at: Date.now() });
  if (!ok) return void (cb ? c.tg.answerCallback(cb.id, t(c.lang, job.status === "uploading" || job.status === "processing" ? "cancel_too_late" : "cancel_none"), true) : c.tg.sendMessage(c.chatId, t(c.lang, "cancel_too_late")));
  await c.repo.event(id, "cancelled", "by user");
  if (cb) await c.tg.answerCallback(cb.id);
  if (job.chat_id && job.message_id) await c.tg.editMessage(job.chat_id, job.message_id, t(c.lang, "cancelled", { name: escapeHtml(job.content_title ?? "") }), [menuBtn(c.lang)]);
  else await c.tg.sendMessage(c.chatId, t(c.lang, "cancelled", { name: escapeHtml(job.content_title ?? "") }));
}

// ------------------------------------------------------------------ library
async function libraryRoot(c: Ctx, edit?: number) {
  const counts = await c.repo.categoryCounts(c.user.id);
  const total = counts.reduce((s, x) => s + x.c, 0);
  if (!total) {
    const kb: Keyboard = [[{ text: t(c.lang, "btn_search"), callback_data: "sq" }, { text: t(c.lang, "btn_folders"), callback_data: "fld" }], menuBtn(c.lang)];
    if (edit) return void (await c.tg.editMessage(c.chatId, edit, t(c.lang, "library_empty"), kb));
    return void (await c.tg.sendMessage(c.chatId, t(c.lang, "library_empty"), kb));
  }
  const by = new Map(counts.map((x) => [x.category, x.c]));
  const kb: Keyboard = CATEGORIES.filter((k) => by.get(k)).map((k) => [{ text: `${catName(c.lang, k)} (${by.get(k)})`, callback_data: `lc:${k}:0` }]);
  kb.push([{ text: t(c.lang, "btn_search"), callback_data: "sq" }, { text: t(c.lang, "btn_folders"), callback_data: "fld" }]);
  kb.push(menuBtn(c.lang));
  const text = t(c.lang, "library_title", { n: total });
  if (edit) await c.tg.editMessage(c.chatId, edit, text, kb); else await c.tg.sendMessage(c.chatId, text, kb);
}

async function libraryCategory(c: Ctx, cat: string, page: number, edit: number) {
  if (!CATEGORIES.includes(cat as any)) return;
  const files = await c.repo.listFiles(c.user.id, cat, PAGE + 1, page * PAGE);
  if (!files.length) return libraryRoot(c, edit);
  const more = files.length > PAGE;
  const kb: Keyboard = files.slice(0, PAGE).map((f) => [{ text: truncate(`${f.original_name} · ${humanSize(f.file_size)}`, 60), callback_data: `lf:${f.id}` }]);
  const nav = [];
  if (page > 0) nav.push({ text: t(c.lang, "btn_prev"), callback_data: `lc:${cat}:${page - 1}` });
  if (more) nav.push({ text: t(c.lang, "btn_next"), callback_data: `lc:${cat}:${page + 1}` });
  if (nav.length) kb.push(nav);
  kb.push([{ text: t(c.lang, "btn_back"), callback_data: "lib" }]);
  await c.tg.editMessage(c.chatId, edit, t(c.lang, "library_cat", { category: catName(c.lang, cat), page: page + 1 }), kb);
}

async function fileDetail(c: Ctx, f: FileRow, edit: number) {
  await c.tg.editMessage(c.chatId, edit, t(c.lang, "file_detail", {
    name: escapeHtml(f.original_name), category: catName(c.lang, f.category), size: humanSize(f.file_size),
    date: new Date(f.created_at).toISOString().slice(0, 10), mime: escapeHtml(f.mime_type ?? "?"),
  }), [[{ text: t(c.lang, "btn_send"), callback_data: `ls:${f.id}` }, { text: t(c.lang, "btn_delete"), callback_data: `ld:${f.id}` }],
    [{ text: t(c.lang, "btn_move"), callback_data: `fm:${f.id}` }],
    [{ text: t(c.lang, "btn_back"), callback_data: f.folder_id ? `fd:${f.folder_id}:0` : `lc:${f.category}:0` }]]);
}

async function storageView(c: Ctx) {
  const counts = await c.repo.categoryCounts(c.user.id);
  const n = counts.reduce((s, x) => s + x.c, 0), bytes = counts.reduce((s, x) => s + x.bytes, 0);
  await c.tg.sendMessage(c.chatId, t(c.lang, "storage", { n, size: humanSize(bytes) }), [menuBtn(c.lang)]);
}

// ------------------------------------------------------------------ search / folders
type InputState = { kind: "search" } | { kind: "folder_new" } | { kind: "move"; fileId: number };

const inputKey = (c: Ctx) => `in:${c.user.id}`;
const INPUT_TTL = 10 * 60_000;

async function askInput(c: Ctx, state: InputState, prompt: string, edit?: number) {
  await c.repo.dropPending(inputKey(c));
  await c.repo.putPending(inputKey(c), c.user.id, c.chatId, { ...state, ts: Date.now() });
  if (edit) await c.tg.editMessage(c.chatId, edit, prompt, [[{ text: t(c.lang, "btn_cancel"), callback_data: "lib" }]]);
  else await c.tg.sendMessage(c.chatId, prompt, [[{ text: t(c.lang, "btn_cancel"), callback_data: "lib" }]]);
}

/** Reads and clears the user's one-line answer slot. Expired or foreign states are dropped, never reused. */
async function takeInput(c: Ctx): Promise<InputState | null> {
  const st = await c.repo.getPending<InputState & { ts: number }>(inputKey(c), c.user.id);
  if (!st) return null;
  await c.repo.dropPending(inputKey(c));
  if (!st.ts || Date.now() - st.ts > INPUT_TTL) return null;
  return st;
}

async function handleInput(c: Ctx, st: InputState, text: string) {
  const clean = text.trim().slice(0, 120);
  if (st.kind === "search") return runSearch(c, clean);
  if (st.kind === "folder_new") {
    if (clean.length < 1 || clean.length > 40) return void (await c.tg.sendMessage(c.chatId, t(c.lang, "folder_name_invalid")));
    const { id, created } = await c.repo.createFolder(c.user.id, clean);
    await c.tg.sendMessage(c.chatId, t(c.lang, created ? "folder_created" : "folder_exists", { name: escapeHtml(clean) }));
    return folderList(c);
  }
  const f = await c.repo.getFile(c.user.id, st.fileId);
  if (!f) return void (await c.tg.sendMessage(c.chatId, t(c.lang, "file_gone")));
  if (await c.repo.moveFile(c.user.id, f.id, null)) return void (await c.tg.sendMessage(c.chatId, t(c.lang, "moved_none", { name: escapeHtml(f.original_name) })));
  await c.tg.sendMessage(c.chatId, t(c.lang, "file_gone"));
}

async function startSearch(c: Ctx, edit?: number) {
  await askInput(c, { kind: "search" }, t(c.lang, "search_prompt"), edit);
}

async function runSearch(c: Ctx, q: string) {
  if (!q) return startSearch(c);
  const files = await c.repo.searchFiles(c.user.id, q);
  if (!files.length) return void (await c.tg.sendMessage(c.chatId, t(c.lang, "search_empty", { q: escapeHtml(q) }), [[{ text: t(c.lang, "btn_search"), callback_data: "sq" }], menuBtn(c.lang)]));
  const kb: Keyboard = files.map((f) => [{ text: truncate(`${f.original_name} · ${humanSize(f.file_size)}`, 60), callback_data: `lf:${f.id}` }]);
  kb.push([{ text: t(c.lang, "btn_back"), callback_data: "lib" }]);
  await c.tg.sendMessage(c.chatId, t(c.lang, "search_results", { q: escapeHtml(q), n: files.length }), kb);
}

async function folderList(c: Ctx, edit?: number) {
  const folders = await c.repo.listFolders(c.user.id);
  const kb: Keyboard = folders.map((f) => [{ text: `📁 ${truncate(f.name, 40)} (${f.file_count})`, callback_data: `fd:${f.id}:0` }]);
  kb.push([{ text: t(c.lang, "btn_new_folder"), callback_data: "fn" }]);
  kb.push([{ text: t(c.lang, "btn_back"), callback_data: "lib" }]);
  const text = folders.length ? t(c.lang, "folders_title", { n: folders.length }) : t(c.lang, "folders_empty");
  if (edit) await c.tg.editMessage(c.chatId, edit, text, kb); else await c.tg.sendMessage(c.chatId, text, kb);
}

async function folderFiles(c: Ctx, folderId: number, page: number, edit: number) {
  const folder = await c.repo.getFolder(c.user.id, folderId);
  if (!folder) return void (await libraryRoot(c, edit));
  const files = await c.repo.listFolderFiles(c.user.id, folderId, PAGE + 1, page * PAGE);
  const more = files.length > PAGE;
  const kb: Keyboard = files.slice(0, PAGE).map((f) => [{ text: truncate(`${f.original_name} · ${humanSize(f.file_size)}`, 60), callback_data: `lf:${f.id}` }]);
  const nav = [];
  if (page > 0) nav.push({ text: t(c.lang, "btn_prev"), callback_data: `fd:${folderId}:${page - 1}` });
  if (more) nav.push({ text: t(c.lang, "btn_next"), callback_data: `fd:${folderId}:${page + 1}` });
  if (nav.length) kb.push(nav);
  kb.push([{ text: t(c.lang, "btn_back"), callback_data: "fld" }]);
  await c.tg.editMessage(c.chatId, edit, t(c.lang, "folder_files", { name: escapeHtml(folder.name), page: page + 1 }), kb);
}

async function movePicker(c: Ctx, fileId: number, edit: number) {
  const f = await c.repo.getFile(c.user.id, fileId);
  if (!f) return;
  const folders = await c.repo.listFolders(c.user.id);
  const kb: Keyboard = folders.map((x) => [{ text: `📁 ${truncate(x.name, 40)}`, callback_data: `mv:${f.id}:${x.id}` }]);
  if (f.folder_id) kb.push([{ text: t(c.lang, "btn_no_folder"), callback_data: `mv:${f.id}:0` }]);
  kb.push([{ text: t(c.lang, "btn_new_folder"), callback_data: "fn" }]);
  kb.push([{ text: t(c.lang, "btn_back"), callback_data: `lf:${f.id}` }]);
  await c.tg.editMessage(c.chatId, edit, t(c.lang, "move_prompt", { name: escapeHtml(f.original_name) }), kb);
}

// ------------------------------------------------------------------ settings
async function settingsView(c: Ctx, edit?: number) {
  const s = (await c.repo.getSettings(c.user.id))!;
  const text = t(c.lang, "settings", { lang: c.lang === "ar" ? "العربية" : "English", notif: t(c.lang, s.notifications_enabled ? "on" : "off"), auto: t(c.lang, s.auto_save ? "on" : "off") });
  const kb: Keyboard = [[{ text: t(c.lang, "tg_lang"), callback_data: "st:lang" }], [{ text: t(c.lang, "tg_notif"), callback_data: "st:notifications_enabled" }], [{ text: t(c.lang, "tg_auto"), callback_data: "st:auto_save" }], menuBtn(c.lang)];
  if (edit) await c.tg.editMessage(c.chatId, edit, text, kb); else await c.tg.sendMessage(c.chatId, text, kb);
}

// ------------------------------------------------------------------ callbacks
async function onCallback(c: Ctx, cb: any) {
  const data: string = cb.data ?? "";
  const mid: number = cb.message.message_id;
  const [kind, a, b] = data.split(":");
  if (!(await gate(c, kind === "pv"))) return void (await c.tg.answerCallback(cb.id));
  switch (kind) {
    case "pv":
      await c.repo.acceptPrivacy(c.user.id);
      await c.tg.answerCallback(cb.id);
      return void (await c.tg.editMessage(c.chatId, mid, t(c.lang, "accepted") + "\n\n" + t(c.lang, "welcome"), mainMenu(c.lang)));
    case "menu":
      await c.tg.answerCallback(cb.id);
      if (a === "dl") return void (await c.tg.sendMessage(c.chatId, t(c.lang, "send_link")));
      if (a === "act") return activeList(c);
      if (a === "set") return settingsView(c);
      if (a === "help") return help(c);
      return void (await c.tg.editMessage(c.chatId, mid, t(c.lang, "welcome"), mainMenu(c.lang)));
    case "go": return confirmLink(c, a, b ?? "n", cb);
    case "sp": return separateMenu(c, Number(data.slice(3)), cb);
    case "sm": return startSeparation(c, a as string, Number(b), cb);
    case "no":
      await c.repo.dropPending(a);
      await c.tg.answerCallback(cb.id);
      return void (await c.tg.editMessage(c.chatId, mid, "🚫", [menuBtn(c.lang)]));
    case "cx": return cancelJob(c, data.slice(3), cb);
    case "rt": {
      const job = await c.repo.getJobFor(c.user.id, data.slice(3));
      await c.tg.answerCallback(cb.id);
      if (job && (await c.repo.transition(job.id, ["failed"], "queued", { attempts: 0, retry_at: null, error_code: null, error_message: null, completed_at: null }))) {
        await c.repo.event(job.id, "manual_retry");
        c.waitUntil(runJob(c.env, c.cfg, job.id));
      }
      return;
    }
    case "lib": await c.tg.answerCallback(cb.id); return libraryRoot(c, mid);
    case "lc": await c.tg.answerCallback(cb.id); return libraryCategory(c, a, Number(b) || 0, mid);
    case "sq": await c.tg.answerCallback(cb.id); return startSearch(c, mid);
    case "fld": await c.tg.answerCallback(cb.id); return folderList(c, mid);
    case "fn": await c.tg.answerCallback(cb.id); return askInput(c, { kind: "folder_new" }, t(c.lang, "folder_new_prompt"), mid);
    case "fd": await c.tg.answerCallback(cb.id); return folderFiles(c, Number(a), Math.max(0, Number(b) || 0), mid);
    case "fm": await c.tg.answerCallback(cb.id); return movePicker(c, Number(a), mid);
    case "mv": {
      const fileId = Number(a), folderId = Number(b) || null;
      const okMove = await c.repo.moveFile(c.user.id, fileId, folderId);
      const folder = folderId ? await c.repo.getFolder(c.user.id, folderId) : null;
      await c.tg.answerCallback(cb.id, okMove ? t(c.lang, "moved_to", { name: escapeHtml(folder?.name ?? "") }) : t(c.lang, "file_gone"), !okMove);
      const f = await c.repo.getFile(c.user.id, fileId);
      return f ? void (await fileDetail(c, f, mid)) : void (await libraryRoot(c, mid));
    }
    case "hs": await c.tg.answerCallback(cb.id); return historyPage(c, Math.max(0, Number(a) || 0), mid);
    case "lf": case "ls": case "ld": case "ly": {
      const f = await c.repo.getFile(c.user.id, Number(a)); // ownership check: user_id in the query
      if (!f) return void (await c.tg.answerCallback(cb.id, t(c.lang, "file_gone"), true));
      if (kind === "lf") { await c.tg.answerCallback(cb.id); return fileDetail(c, f, mid); }
      if (kind === "ls") {
        await c.tg.answerCallback(cb.id);
        try { await resendByFileId(c.tg, c.chatId, f.telegram_kind as any, f.telegram_file_id, f.original_name); }
        catch (e) { console.log("resend failed", redact(String((e as Error).message))); await c.tg.sendMessage(c.chatId, t(c.lang, "file_send_failed")); }
        return;
      }
      if (kind === "ld") {
        await c.tg.answerCallback(cb.id);
        return void (await c.tg.editMessage(c.chatId, mid, t(c.lang, "file_confirm_delete", { name: escapeHtml(f.original_name) }), [[{ text: t(c.lang, "btn_yes_delete"), callback_data: `ly:${f.id}` }, { text: t(c.lang, "btn_cancel"), callback_data: `lf:${f.id}` }]]));
      }
      await c.repo.deleteFile(c.user.id, f.id);
      await c.tg.answerCallback(cb.id, t(c.lang, "file_deleted"));
      return libraryRoot(c, mid);
    }
    case "st":
      if (a === "lang") { await c.tg.answerCallback(cb.id); return void (await c.tg.editMessage(c.chatId, mid, t(c.lang, "language_pick"), [[{ text: "العربية", callback_data: "lg:ar" }, { text: "English", callback_data: "lg:en" }]])); }
      if (a === "notifications_enabled" || a === "auto_save") await c.repo.toggleSetting(c.user.id, a);
      await c.tg.answerCallback(cb.id);
      return settingsView(c, mid);
    case "lg":
      if (a === "ar" || a === "en") { await c.repo.setLanguage(c.user.id, a); c.lang = a; }
      await c.tg.answerCallback(cb.id, t(c.lang, "language_set"));
      return settingsView(c, mid);
    case "dm":
      await c.tg.answerCallback(cb.id);
      await c.repo.deleteUser(c.user.id);
      return void (await c.tg.editMessage(c.chatId, mid, t(c.lang, "delete_me_done")));
    default: return void (await c.tg.answerCallback(cb.id));
  }
}

// ------------------------------------------------------------------ admin (server-side check on every call)
async function adminCommand(c: Ctx, cmd: string, arg: string) {
  if (!isAdmin(c)) return void (await c.tg.sendMessage(c.chatId, t(c.lang, "not_admin")));
  const send = (s: string) => c.tg.sendMessage(c.chatId, s);
  await c.repo.audit(c.user.id, `tg:${cmd}`, undefined, undefined, { arg });
  if (cmd === "admin") return void (await send(t(c.lang, "admin_help")));
  if (cmd === "stats") {
    const s = await c.repo.stats();
    return void (await send(`<b>Stats</b>\nusers: ${s.users} (active 24h: ${s.activeUsers24h})\njobs: ${s.jobsTotal} · ok ${s.jobsCompleted} · failed ${s.jobsFailed} · active ${s.jobsActive}\nfiles: ${s.files} · ${humanSize(s.fileBytes)}`));
  }
  if (cmd === "users") {
    const us = await c.repo.recentUsers(20);
    return void (await send(us.map((u) => `${u.id} · ${u.telegram_id} · ${escapeHtml(u.username ?? u.first_name ?? "")} · ${u.account_status}`).join("\n") || t(c.lang, "admin_none")));
  }
  if (cmd === "jobs") {
    const js = await c.repo.recentJobs(15, arg || undefined);
    return void (await send(js.map((j) => `${EMOJI[j.status]} ${j.id.slice(0, 8)} u${j.user_id} ${escapeHtml(truncate(j.content_title ?? "", 40))} ${j.error_code ?? ""}`).join("\n") || t(c.lang, "admin_none")));
  }
  if (cmd === "sources") {
    const m = arg.match(/^(enable|disable)\s+(\S+)$/);
    if (m) { const ok = await c.repo.setSourceEnabled(m[2], m[1] === "enable"); await c.repo.audit(c.user.id, `source_${m[1]}`, "source", m[2]); if (!ok) return void (await send("unknown source")); }
    const ss = await c.repo.listSources();
    return void (await send(ss.map((s: any) => `${s.enabled ? "✅" : "⛔"} ${s.name}`).join("\n")));
  }
  if (cmd === "workers") {
    const last = await c.repo.getState("last_sweep");
    return void (await send(`Cloudflare Worker: serverless (no worker processes)\nlast cron sweep: ${last ? new Date(Number(last)).toISOString() : "never"}\nprocessor: ${processorOn(c) ? c.cfg.processorUrl : "not configured"}`));
  }
  if (cmd === "maintenance") {
    if (arg === "on" || arg === "off") { await c.repo.setState("maintenance", arg); await c.repo.audit(c.user.id, `maintenance_${arg}`); }
    return void (await send(`maintenance: ${(await c.repo.getState("maintenance")) ?? "off"}`));
  }
}
