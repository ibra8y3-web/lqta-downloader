import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { vi } from "vitest";
import worker from "../src/index";
import { Env } from "../src/env";

export const TOKEN = (env as any).BOT_TOKEN as string;
export const DB = (env as any).DB as D1Database;

export interface TgCall { method: string; json?: any; fields?: Record<string, string>; file?: { field: string; name: string; size: number } }

export class FakeNet {
  tg: TgCall[] = [];
  origin: Record<string, (req: Request) => Response | Promise<Response>> = {}; // key: "METHOD host/path"
  dns: Record<string, string[]> = {}; // host -> A records (default: a public address)
  tgFail: Record<string, { status: number; description: string }[]> = {}; // method -> queued failures
  procCalls: { url: string; body: any; auth: string | null }[] = [];
  procHandler: (() => Response | Promise<Response>) | null = null;
  nextId = 100;
  seen: string[] = [];

  install() {
    vi.stubGlobal("fetch", async (input: any, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      this.seen.push(`${req.method} ${url.host}${url.pathname}`);
      if (url.host === "api.telegram.org") return this.handleTg(req, url);
      if (url.host === "cloudflare-dns.com") {
        const name = url.searchParams.get("name")!, type = url.searchParams.get("type");
        const recs = this.dns[name] ?? ["93.184.216.34"];
        const Answer = type === "A" ? recs.filter((r) => !r.includes(":")).map((data) => ({ type: 1, data })) : recs.filter((r) => r.includes(":")).map((data) => ({ type: 28, data }));
        return Response.json({ Answer });
      }
      if (url.host === "proc.example.com") {
        if (url.pathname === "/health") return new Response("{}");
        const body = JSON.parse(await req.text());
        this.procCalls.push({ url: req.url, body, auth: req.headers.get("authorization") });
        if (this.procHandler) return this.procHandler();
        return Response.json({ accepted: true }, { status: 202 });
      }
      const h = this.origin[`${req.method} ${url.host}${url.pathname}`];
      if (h) return h(req);
      return new Response("not found", { status: 404 });
    });
  }

  private async handleTg(req: Request, url: URL): Promise<Response> {
    const method = url.pathname.split("/").pop()!;
    if (!url.pathname.startsWith(`/bot${TOKEN}/`)) return Response.json({ ok: false, description: "Unauthorized" }, { status: 401 });
    const call: TgCall = { method };
    if ((req.headers.get("content-type") ?? "").startsWith("multipart")) {
      const fd = await req.formData();
      call.fields = {};
      for (const [k, v] of fd.entries()) {
        if (typeof v === "string") call.fields[k] = v;
        else call.file = { field: k, name: (v as File).name, size: (v as File).size };
      }
    } else call.json = await req.json();
    this.tg.push(call);
    const q = this.tgFail[method];
    if (q?.length) { const f = q.shift()!; return Response.json({ ok: false, description: f.description }, { status: f.status }); }
    const id = ++this.nextId;
    const mk = (extra: object = {}) => ({ file_id: `FILE-${id}`, file_unique_id: `UNQ-${id}`, ...extra });
    if (method === "sendDocument") {
      const name = call.file?.name ?? String(call.json?.document).split("/").pop();
      return Response.json({ ok: true, result: { message_id: id, document: mk({ file_name: name, mime_type: "application/octet-stream", file_size: call.file?.size ?? 12345 }) } });
    }
    if (method === "sendVideo") return Response.json({ ok: true, result: { message_id: id, video: mk({ file_name: call.file?.name, file_size: call.file?.size, duration: 3, width: 10, height: 10 }) } });
    if (method === "sendAudio") return Response.json({ ok: true, result: { message_id: id, audio: mk({ file_name: call.file?.name, file_size: call.file?.size }) } });
    if (/^send/.test(method)) return Response.json({ ok: true, result: { message_id: id } });
    return Response.json({ ok: true, result: { message_id: id } });
  }

  sent(method: string) { return this.tg.filter((c) => c.method === method); }
  texts(): string[] { return this.tg.filter((c) => c.method === "sendMessage" || c.method === "editMessageText").map((c) => String(c.json.text)); }
  lastText() { const t = this.texts(); return t[t.length - 1] ?? ""; }
  clear() { this.tg = []; this.procCalls = []; }
}

let updateId = 1000;
export const chatMessage = (uid: number, text: string, extra: object = {}, lang = "en") => ({
  update_id: ++updateId,
  message: { message_id: ++updateId, from: { id: uid, is_bot: false, first_name: `U${uid}`, language_code: lang }, chat: { id: uid, type: "private" }, text, ...extra },
});
export const callbackQuery = (uid: number, data: string, messageId = 5000) => ({
  update_id: ++updateId,
  callback_query: { id: `cb${updateId}`, from: { id: uid, is_bot: false, first_name: `U${uid}`, language_code: "en" }, data, message: { message_id: messageId, chat: { id: uid, type: "private" } } },
});

export async function sendUpdate(update: object, e: Partial<Env> = {}, secret = "whsec-test"): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request("https://lqta.test/webhook", {
    method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(update),
  }), { ...(env as any), ...e } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export async function request(path: string, init: RequestInit = {}, e: Partial<Env> = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://lqta.test${path}`, init), { ...(env as any), ...e } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export async function runCron(e: Partial<Env> = {}) {
  const ctx = createExecutionContext();
  await worker.scheduled({ cron: "* * * * *", scheduledTime: Date.now(), noRetry() {} } as any, { ...(env as any), ...e } as Env, ctx);
  await waitOnExecutionContext(ctx);
}

/** Onboard a user: /start then accept the privacy notice. */
export async function onboard(uid: number, e: Partial<Env> = {}, lang = "en") {
  await sendUpdate(chatMessage(uid, "/start", {}, lang), e);
  await sendUpdate(callbackQuery(uid, "pv:ok"), e);
}

export async function resetDb() {
  for (const t of ["analysis_attempts", "pending_actions", "job_events", "files", "folders", "download_jobs", "subscriptions", "audit_logs", "user_settings", "users", "processed_updates", "system_state"]) {
    await DB.prepare(`DELETE FROM ${t}`).run().catch(() => {});   // a table the migration has not created yet is fine
  }
  await DB.prepare("UPDATE sources SET enabled=1").run();
}

export const q = <T = any>(sql: string, ...b: any[]) => DB.prepare(sql).bind(...b).all<T>().then((r) => r.results);
export const one = <T = any>(sql: string, ...b: any[]) => DB.prepare(sql).bind(...b).first<T>();

export function lastKeyboard(net: FakeNet): { text: string; callback_data?: string }[][] {
  const withKb = net.tg.filter((c) => c.json?.reply_markup?.inline_keyboard?.length);
  return withKb[withKb.length - 1]?.json.reply_markup.inline_keyboard ?? [];
}
export function findButton(net: FakeNet, pattern: RegExp): string | undefined {
  for (const c of [...net.tg].reverse()) for (const row of c.json?.reply_markup?.inline_keyboard ?? []) for (const b of row) if (b.callback_data && pattern.test(b.callback_data)) return b.callback_data;
}

export const pdfBytes = () => new TextEncoder().encode("%PDF-1.4\n" + "x".repeat(2000));
export const zipBytes = (n = 3000) => { const b = new Uint8Array(n); b.set([0x50, 0x4b, 3, 4]); return b; };
export function fileResponse(body: Uint8Array | string, type: string, extra: Record<string, string> = {}) {
  return (req: Request) => {
    const b = typeof body === "string" ? new TextEncoder().encode(body) : body;
    return new Response(req.method === "HEAD" ? null : b, { headers: { "content-type": type, "content-length": String(b.byteLength), ...extra } });
  };
}
