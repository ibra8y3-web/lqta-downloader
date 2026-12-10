import { Config, Env } from "./env";

export interface User {
  id: number; telegram_id: number; username: string | null; first_name: string | null; language: "ar" | "en";
  account_status: "active" | "suspended"; role: "user" | "admin"; privacy_accepted_at: number | null; created_at: number;
}
export interface Settings { user_id: number; notifications_enabled: number; auto_save: number }
export interface Job {
  id: string; user_id: number; original_url: string | null; canonical_url: string | null; content_title: string | null;
  content_type: string | null; status: string; progress: number; downloaded_bytes: number; total_bytes: number | null;
  speed: number | null; error_code: string | null; error_message: string | null; created_at: number; started_at: number | null;
  completed_at: number | null; idempotency_key: string | null; chat_id: number | null; message_id: number | null;
  delivery_mode: string | null; attempts: number; locked_at: number | null; retry_at: number | null; source_data: string;
}
export interface FileRow {
  id: number; user_id: number; job_id: string | null; original_name: string; stored_name: string | null; mime_type: string | null;
  extension: string | null; file_size: number | null; checksum: string | null; duration: number | null; width: number | null;
  height: number | null; created_at: number; category: string; folder_id: number | null; telegram_file_id: string;
  telegram_file_unique_id: string | null; telegram_kind: string;
}

export interface FolderRow { id: number; user_id: number; name: string; parent_id: number | null; created_at: number }

export const ACTIVE = ["pending", "analyzing", "queued", "downloading", "processing", "uploading"];
export const now = () => Date.now();

export class Repo {
  constructor(public db: D1Database) {}

  // ---------- updates / pending ----------
  async claimUpdate(updateId: number): Promise<boolean> {
    const r = await this.db.prepare("INSERT OR IGNORE INTO processed_updates (update_id) VALUES (?)").bind(updateId).run();
    return (r.meta.changes ?? 0) > 0;
  }
  async putPending(token: string, userId: number, chatId: number, payload: unknown) {
    await this.db.prepare("INSERT INTO pending_actions (token, user_id, chat_id, payload) VALUES (?,?,?,?)")
      .bind(token, userId, chatId, JSON.stringify(payload)).run();
  }
  async getPending<T>(token: string, userId: number): Promise<T | null> {
    const r = await this.db.prepare("SELECT payload FROM pending_actions WHERE token=? AND user_id=?").bind(token, userId).first<{ payload: string }>();
    return r ? (JSON.parse(r.payload) as T) : null;
  }
  async dropPending(token: string) { await this.db.prepare("DELETE FROM pending_actions WHERE token=?").bind(token).run(); }

  // ---------- users ----------
  async upsertUser(tg: { id: number; username?: string; first_name?: string; language_code?: string }, cfg: Config): Promise<User> {
    const lang = tg.language_code?.toLowerCase().startsWith("ar") ? "ar" : tg.language_code ? "en" : "ar";
    const role = cfg.adminIds.has(tg.id) ? "admin" : "user";
    await this.db.prepare(
      `INSERT INTO users (telegram_id, username, first_name, language, role) VALUES (?,?,?,?,?)
       ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username, first_name=excluded.first_name,
         role=excluded.role, updated_at=?`,
    ).bind(tg.id, tg.username ?? null, tg.first_name ?? null, lang, role, now()).run();
    const u = (await this.db.prepare("SELECT * FROM users WHERE telegram_id=?").bind(tg.id).first<User>())!;
    await this.db.prepare("INSERT OR IGNORE INTO user_settings (user_id) VALUES (?)").bind(u.id).run();
    return u;
  }
  userByTelegram(tid: number) { return this.db.prepare("SELECT * FROM users WHERE telegram_id=?").bind(tid).first<User>(); }
  userById(id: number) { return this.db.prepare("SELECT * FROM users WHERE id=?").bind(id).first<User>(); }
  async setLanguage(userId: number, lang: "ar" | "en") { await this.db.prepare("UPDATE users SET language=?, updated_at=? WHERE id=?").bind(lang, now(), userId).run(); }
  async acceptPrivacy(userId: number) { await this.db.prepare("UPDATE users SET privacy_accepted_at=?, updated_at=? WHERE id=? AND privacy_accepted_at IS NULL").bind(now(), now(), userId).run(); }
  async setAccountStatus(userId: number, s: "active" | "suspended") { await this.db.prepare("UPDATE users SET account_status=?, updated_at=? WHERE id=?").bind(s, now(), userId).run(); }
  async deleteUser(userId: number) { await this.db.prepare("DELETE FROM users WHERE id=?").bind(userId).run(); }
  getSettings(userId: number) { return this.db.prepare("SELECT * FROM user_settings WHERE user_id=?").bind(userId).first<Settings>(); }
  async toggleSetting(userId: number, key: "notifications_enabled" | "auto_save") {
    await this.db.prepare(`UPDATE user_settings SET ${key} = 1 - ${key}, updated_at=? WHERE user_id=?`).bind(now(), userId).run();
  }

  // ---------- sources ----------
  async sourceId(name: string): Promise<number | null> {
    const r = await this.db.prepare("SELECT id FROM sources WHERE name=?").bind(name).first<{ id: number }>();
    return r?.id ?? null;
  }
  async sourceEnabled(name: string): Promise<boolean> {
    const r = await this.db.prepare("SELECT enabled FROM sources WHERE name=?").bind(name).first<{ enabled: number }>();
    return !!r && r.enabled === 1;
  }
  listSources() { return this.db.prepare("SELECT * FROM sources ORDER BY id").all<any>().then((r) => r.results); }
  async setSourceEnabled(name: string, enabled: boolean) {
    const r = await this.db.prepare("UPDATE sources SET enabled=? WHERE name=?").bind(enabled ? 1 : 0, name).run();
    return (r.meta.changes ?? 0) > 0;
  }
  async touchSource(name: string) { await this.db.prepare("UPDATE sources SET last_checked_at=? WHERE name=?").bind(now(), name).run(); }

  // ---------- jobs ----------
  async createJob(j: {
    userId: number; sourceName: string; url?: string; title?: string; contentType?: string; totalBytes?: number | null;
    chatId: number; messageId?: number | null; idempotencyKey: string; mode: string; status?: string; sourceData?: unknown;
  }): Promise<{ job: Job; created: boolean }> {
    const id = crypto.randomUUID();
    const sid = await this.sourceId(j.sourceName);
    const r = await this.db.prepare(
      `INSERT OR IGNORE INTO download_jobs (id,user_id,source_id,original_url,canonical_url,content_title,content_type,total_bytes,
         chat_id,message_id,idempotency_key,delivery_mode,status,source_data)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(id, j.userId, sid, j.url ?? null, j.url ?? null, j.title ?? null, j.contentType ?? null, j.totalBytes ?? null,
      j.chatId, j.messageId ?? null, j.idempotencyKey, j.mode, j.status ?? "queued", JSON.stringify(j.sourceData ?? {})).run();
    const created = (r.meta.changes ?? 0) > 0;
    const job = (await this.db.prepare("SELECT * FROM download_jobs WHERE idempotency_key=?").bind(j.idempotencyKey).first<Job>())!;
    if (created) await this.event(job.id, "created", `mode=${j.mode}`);
    return { job, created };
  }
  getJob(id: string) { return this.db.prepare("SELECT * FROM download_jobs WHERE id=?").bind(id).first<Job>(); }
  getJobFor(userId: number, id: string) { return this.db.prepare("SELECT * FROM download_jobs WHERE id=? AND user_id=?").bind(id, userId).first<Job>(); }

  /** Atomic state change: succeeds only if the job is still in one of `from`. This is what stops a job running twice. */
  async transition(id: string, from: string[], to: string, fields: Record<string, unknown> = {}): Promise<boolean> {
    const keys = Object.keys(fields);
    const sets = ["status=?", ...keys.map((k) => `${k}=?`)].join(", ");
    const marks = from.map(() => "?").join(",");
    const r = await this.db.prepare(`UPDATE download_jobs SET ${sets} WHERE id=? AND status IN (${marks})`)
      .bind(to, ...keys.map((k) => fields[k] as any), id, ...from).run();
    return (r.meta.changes ?? 0) > 0;
  }
  async progress(id: string, downloaded: number, total: number | null, speed: number | null) {
    const frac = total ? Math.min(1, downloaded / total) : 0;
    await this.db.prepare("UPDATE download_jobs SET downloaded_bytes=?, total_bytes=COALESCE(?,total_bytes), progress=?, speed=?, locked_at=? WHERE id=? AND status IN ('downloading','uploading')")
      .bind(downloaded, total, frac, speed, now(), id).run();
  }
  async event(jobId: string, type: string, message?: string, meta: unknown = {}) {
    await this.db.prepare("INSERT INTO job_events (job_id,event_type,event_message,metadata) VALUES (?,?,?,?)")
      .bind(jobId, type, message ?? null, JSON.stringify(meta)).run();
  }
  jobEvents(jobId: string) { return this.db.prepare("SELECT * FROM job_events WHERE job_id=? ORDER BY id").bind(jobId).all<any>().then((r) => r.results); }
  listActive(userId: number) {
    return this.db.prepare(`SELECT * FROM download_jobs WHERE user_id=? AND status IN (${ACTIVE.map(() => "?").join(",")}) ORDER BY created_at`)
      .bind(userId, ...ACTIVE).all<Job>().then((r) => r.results);
  }
  listHistory(userId: number, limit: number, offset: number) {
    return this.db.prepare("SELECT * FROM download_jobs WHERE user_id=? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?")
      .bind(userId, limit, offset).all<Job>().then((r) => r.results);
  }
  async countJobs(userId: number) {
    return (await this.db.prepare("SELECT COUNT(*) c FROM download_jobs WHERE user_id=?").bind(userId).first<{ c: number }>())!.c;
  }
  async queuePosition(job: Job): Promise<number> {
    const r = await this.db.prepare("SELECT COUNT(*) c FROM download_jobs WHERE status IN ('queued','pending') AND (created_at < ? OR (created_at = ? AND rowid < (SELECT rowid FROM download_jobs WHERE id=?)))")
      .bind(job.created_at, job.created_at, job.id).first<{ c: number }>();
    return (r?.c ?? 0) + 1;
  }
  /** Jobs whose worker vanished (lease expired) and queued jobs whose retry time came. */
  async dueJobs(leaseMs: number, limit = 10): Promise<Job[]> {
    const t = now();
    const r = await this.db.prepare(
      `SELECT * FROM download_jobs WHERE
         (status='queued' AND ((retry_at IS NOT NULL AND retry_at <= ?) OR (retry_at IS NULL AND created_at <= ?)))
         OR (status IN ('downloading','uploading','processing','analyzing') AND COALESCE(locked_at, started_at, created_at) < ?)
       ORDER BY created_at LIMIT ?`,
    ).bind(t, t - 5000, t - leaseMs, limit).all<Job>();
    return r.results;
  }

  // ---------- files ----------
  async addFile(f: {
    userId: number; jobId?: string | null; name: string; mime?: string | null; ext?: string | null; size?: number | null;
    checksum?: string | null; duration?: number | null; width?: number | null; height?: number | null; category: string;
    fileId: string; uniqueId?: string | null; kind: string;
  }): Promise<{ id: number; created: boolean }> {
    const r = await this.db.prepare(
      `INSERT OR IGNORE INTO files (user_id,job_id,original_name,stored_name,mime_type,extension,file_size,checksum,duration,width,height,category,telegram_file_id,telegram_file_unique_id,telegram_kind)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(f.userId, f.jobId ?? null, f.name, f.name, f.mime ?? null, f.ext ?? null, f.size ?? null, f.checksum ?? null,
      f.duration ?? null, f.width ?? null, f.height ?? null, f.category, f.fileId, f.uniqueId ?? null, f.kind).run();
    if ((r.meta.changes ?? 0) > 0) return { id: r.meta.last_row_id as number, created: true };
    const ex = await this.db.prepare("SELECT id FROM files WHERE user_id=? AND telegram_file_unique_id=?").bind(f.userId, f.uniqueId ?? null).first<{ id: number }>();
    return { id: ex!.id, created: false };
  }
  getFile(userId: number, id: number) { return this.db.prepare("SELECT * FROM files WHERE id=? AND user_id=?").bind(id, userId).first<FileRow>(); }
  listFiles(userId: number, category: string | null, limit: number, offset: number) {
    const q = category
      ? this.db.prepare("SELECT * FROM files WHERE user_id=? AND category=? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?").bind(userId, category, limit, offset)
      : this.db.prepare("SELECT * FROM files WHERE user_id=? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?").bind(userId, limit, offset);
    return q.all<FileRow>().then((r) => r.results);
  }
  categoryCounts(userId: number) {
    return this.db.prepare("SELECT category, COUNT(*) c, COALESCE(SUM(file_size),0) bytes FROM files WHERE user_id=? GROUP BY category")
      .bind(userId).all<{ category: string; c: number; bytes: number }>().then((r) => r.results);
  }
  async deleteFile(userId: number, id: number): Promise<boolean> {
    const r = await this.db.prepare("DELETE FROM files WHERE id=? AND user_id=?").bind(id, userId).run();
    return (r.meta.changes ?? 0) > 0;
  }

  // ---------- analysis log: every link the bot looked at, including the ones that never became a job ----------
  private analysisLogReady = false;
  async logAnalysis(a: { userId: number; chatId: number; url: string; host: string | null; adapter: string | null;
    outcome: "ok" | "error"; errorCode: string | null; reason: string | null }): Promise<void> {
    try {
      if (!this.analysisLogReady) {
        await this.db.prepare(`CREATE TABLE IF NOT EXISTS analysis_attempts (
          id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, chat_id INTEGER, url TEXT NOT NULL, host TEXT,
          adapter TEXT, outcome TEXT NOT NULL, error_code TEXT, reason TEXT, created_at INTEGER NOT NULL)`).run();
        await this.db.prepare("CREATE INDEX IF NOT EXISTS idx_analysis_attempts_created ON analysis_attempts(created_at DESC)").run();
        this.analysisLogReady = true;
      }
      await this.db.prepare("INSERT INTO analysis_attempts (user_id,chat_id,url,host,adapter,outcome,error_code,reason,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .bind(a.userId, a.chatId, a.url.slice(0, 1000), a.host, a.adapter, a.outcome, a.errorCode, (a.reason ?? "").slice(0, 400), now()).run();
    } catch {
      // diagnostics must never break the bot: a missing table or a full DB is not the user's problem
    }
  }
  recentAnalyses(limit = 25) {
    return this.db.prepare("SELECT * FROM analysis_attempts ORDER BY id DESC LIMIT ?").bind(limit)
      .all<{ id: number; user_id: number; url: string; host: string | null; adapter: string | null; outcome: string; error_code: string | null; reason: string | null; created_at: number }>()
      .then((r) => r.results).catch(() => []);
  }

  // ---------- library: search, folders, duplicates ----------
  searchFiles(userId: number, q: string, limit = 20) {
    const like = `%${q.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
    return this.db.prepare("SELECT * FROM files WHERE user_id=? AND original_name LIKE ? ESCAPE '\\' ORDER BY created_at DESC, id DESC LIMIT ?")
      .bind(userId, like, limit).all<FileRow>().then((r) => r.results);
  }
  /** A completed job for the same source URL means the file is already in the library. */
  findFileByUrl(userId: number, urls: string[]) {
    const list = [...new Set(urls.filter((u) => !!u))];
    if (!list.length) return Promise.resolve<FileRow | null>(null);
    const marks = list.map(() => "?").join(",");
    return this.db.prepare(
      `SELECT f.* FROM files f JOIN download_jobs j ON j.id = f.job_id
       WHERE f.user_id = ? AND (j.original_url IN (${marks}) OR j.canonical_url IN (${marks}))
       ORDER BY f.id DESC LIMIT 1`,
    ).bind(userId, ...list, ...list).first<FileRow>();
  }
  async createFolder(userId: number, name: string): Promise<{ id: number; created: boolean }> {
    const ex = await this.db.prepare("SELECT id FROM folders WHERE user_id=? AND name=?").bind(userId, name).first<{ id: number }>();
    if (ex) return { id: ex.id, created: false };
    const r = await this.db.prepare("INSERT INTO folders (user_id,name) VALUES (?,?)").bind(userId, name).run();
    return { id: r.meta.last_row_id as number, created: true };
  }
  listFolders(userId: number) {
    return this.db.prepare(
      `SELECT fo.*, (SELECT COUNT(*) FROM files WHERE folder_id = fo.id AND user_id = fo.user_id) AS file_count
       FROM folders fo WHERE fo.user_id = ? ORDER BY fo.name COLLATE NOCASE`,
    ).bind(userId).all<FolderRow & { file_count: number }>().then((r) => r.results);
  }
  getFolder(userId: number, id: number) {
    return this.db.prepare("SELECT * FROM folders WHERE id=? AND user_id=?").bind(id, userId).first<FolderRow>();
  }
  listFolderFiles(userId: number, folderId: number, limit: number, offset: number) {
    return this.db.prepare("SELECT * FROM files WHERE user_id=? AND folder_id=? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?")
      .bind(userId, folderId, limit, offset).all<FileRow>().then((r) => r.results);
  }
  async moveFile(userId: number, fileId: number, folderId: number | null): Promise<boolean> {
    if (folderId !== null && !(await this.getFolder(userId, folderId))) return false; // ownership of the target folder
    const r = await this.db.prepare("UPDATE files SET folder_id=? WHERE id=? AND user_id=?").bind(folderId, fileId, userId).run();
    return (r.meta.changes ?? 0) > 0;
  }

  // ---------- state / admin ----------
  async getState(key: string): Promise<string | null> {
    return (await this.db.prepare("SELECT value FROM system_state WHERE key=?").bind(key).first<{ value: string }>())?.value ?? null;
  }
  async setState(key: string, value: string) {
    await this.db.prepare("INSERT INTO system_state (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").bind(key, value, now()).run();
  }
  async audit(adminId: number | null, action: string, targetType?: string, targetId?: string | number, meta: unknown = {}) {
    await this.db.prepare("INSERT INTO audit_logs (administrator_id,action,target_type,target_id,metadata) VALUES (?,?,?,?,?)")
      .bind(adminId, action, targetType ?? null, targetId === undefined ? null : String(targetId), JSON.stringify(meta)).run();
  }
  async stats() {
    const one = async (sql: string, ...b: unknown[]) => (await this.db.prepare(sql).bind(...(b as any[])).first<{ c: number }>())!.c;
    const day = now() - 86400_000;
    return {
      users: await one("SELECT COUNT(*) c FROM users"),
      activeUsers24h: await one("SELECT COUNT(DISTINCT user_id) c FROM download_jobs WHERE created_at > ?", day),
      jobsTotal: await one("SELECT COUNT(*) c FROM download_jobs"),
      jobsCompleted: await one("SELECT COUNT(*) c FROM download_jobs WHERE status='completed'"),
      jobsFailed: await one("SELECT COUNT(*) c FROM download_jobs WHERE status='failed'"),
      jobsActive: await one(`SELECT COUNT(*) c FROM download_jobs WHERE status IN (${ACTIVE.map(() => "?").join(",")})`, ...ACTIVE),
      files: await one("SELECT COUNT(*) c FROM files"),
      fileBytes: await one("SELECT COALESCE(SUM(file_size),0) c FROM files"),
    };
  }
  recentUsers(limit = 50) { return this.db.prepare("SELECT * FROM users ORDER BY id DESC LIMIT ?").bind(limit).all<User>().then((r) => r.results); }
  recentJobs(limit = 50, status?: string) {
    const q = status
      ? this.db.prepare("SELECT * FROM download_jobs WHERE status=? ORDER BY created_at DESC LIMIT ?").bind(status, limit)
      : this.db.prepare("SELECT * FROM download_jobs ORDER BY created_at DESC LIMIT ?").bind(limit);
    return q.all<Job>().then((r) => r.results);
  }
  recentAudit(limit = 30) { return this.db.prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?").bind(limit).all<any>().then((r) => r.results); }

  /** Housekeeping: old updates, stale previews, and finished jobs past retention. */
  async cleanup(cfg: Config) {
    const t = now();
    await this.db.prepare("DELETE FROM processed_updates WHERE created_at < ?").bind(t - 3 * 86400_000).run();
    await this.db.prepare("DELETE FROM pending_actions WHERE created_at < ?").bind(t - 3600_000).run();
    if (cfg.retentionDays > 0) {
      await this.db.prepare("DELETE FROM download_jobs WHERE status IN ('completed','failed','cancelled') AND created_at < ?")
        .bind(t - cfg.retentionDays * 86400_000).run();
    }
  }
}

export const repo = (env: Env) => new Repo(env.DB);
