import { Config, Env } from "./env";
import { TelegramError, redact } from "./errors";
import { LqtaError } from "./errors";

export interface InlineButton { text: string; callback_data?: string; url?: string }
export type Keyboard = InlineButton[][];

export const MAX_MESSAGE = 4096;
export const MAX_CAPTION = 1024;
export const MAX_CALLBACK_DATA = 64;

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Split text into Telegram-sized messages, preferring newline boundaries. */
export function splitMessage(text: string, limit = MAX_MESSAGE): string[] {
  if (text.length <= limit) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.5) cut = limit;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) out.push(rest);
  return out;
}

export function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

export class Telegram {
  constructor(private env: Env, private cfg: Config) {}

  async call<T = any>(method: string, params: Record<string, unknown> | FormData, retried = false): Promise<T> {
    const isForm = params instanceof FormData;
    const res = await fetch(`${this.cfg.tgBase}/bot${this.env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: isForm ? undefined : { "content-type": "application/json" },
      body: isForm ? params : JSON.stringify(params),
    });
    let body: any;
    try { body = await res.json(); } catch { body = { ok: false, description: `HTTP ${res.status}` }; }
    if (body.ok) return body.result as T;
    const retryAfter = body.parameters?.retry_after as number | undefined;
    if (res.status === 429 && retryAfter !== undefined && retryAfter <= 3 && !retried && !isForm) {
      await new Promise((r) => setTimeout(r, retryAfter * 1000));
      return this.call(method, params, true);
    }
    throw new TelegramError(method, res.status, redact(String(body.description ?? "unknown")), retryAfter);
  }

  /**
   * Upload a file straight from a source stream. The multipart body is a FixedLengthStream whose length is known
   * before the first byte, so the request carries a real Content-Length (Workers ignores a hand-set one on a plain
   * stream) and the Worker never holds the file in memory. Throws E_FILE_MISMATCH when the source sends a different
   * number of bytes than it declared, so the caller can restart the stream once.
   */
  async sendStreamFile(
    method: string, field: string,
    file: { stream: ReadableStream<Uint8Array>; size: number; filename: string },
    params: Record<string, string>,
  ): Promise<any> {
    const boundary = "----lqta" + crypto.randomUUID().replace(/-/g, "");
    const enc = new TextEncoder();
    let fields = "";
    for (const [k, v] of Object.entries(params)) fields += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
    const safeName = file.filename.replace(/["\r\n]/g, "_").slice(0, 120);
    const head = enc.encode(`${fields}--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${safeName}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    const tail = enc.encode(`\r\n--${boundary}--\r\n`);
    const fls = new FixedLengthStream(head.length + file.size + tail.length);
    const writer = fls.writable.getWriter();
    let pumpError: unknown = null;
    const pump = (async () => {
      await writer.write(head);
      const reader = file.stream.getReader();
      let sent = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          sent += value.byteLength;
          if (sent > file.size) throw new LqtaError("E_FILE_MISMATCH", `source sent more than the declared ${file.size} bytes`);
          await writer.write(value);
        }
      }
      if (sent !== file.size) throw new LqtaError("E_FILE_MISMATCH", `source sent ${sent} of the declared ${file.size} bytes`);
      await writer.write(tail);
      await writer.close();
    })().catch(async (e) => { pumpError = e; try { await writer.abort(e); } catch { /* already closed */ } });

    let res: Response;
    try {
      res = await fetch(`${this.cfg.tgBase}/bot${this.env.BOT_TOKEN}/${method}`, {
        method: "POST", body: fls.readable, headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      });
    } catch (e) {
      await pump;
      if (pumpError) throw pumpError;
      throw new TelegramError(method, 0, redact(String((e as Error).message ?? e)));
    }
    await pump;
    let body: any;
    try { body = await res.json(); } catch { body = { ok: false, description: `HTTP ${res.status}` }; }
    if (body.ok) return body.result;
    if (pumpError) throw pumpError;
    throw new TelegramError(method, res.status, redact(String(body.description ?? "unknown")), body.parameters?.retry_after);
  }

  async sendMessage(chatId: number, text: string, keyboard?: Keyboard): Promise<any> {
    const parts = splitMessage(text);
    let last: any;
    for (let i = 0; i < parts.length; i++) {
      last = await this.call("sendMessage", {
        chat_id: chatId, text: parts[i], parse_mode: "HTML", link_preview_options: { is_disabled: true },
        ...(keyboard && i === parts.length - 1 ? { reply_markup: { inline_keyboard: keyboard } } : {}),
      });
    }
    return last;
  }

  /** Edit in place. A "message is not modified" answer is not an error. Returns false if the edit could not be applied. */
  async editMessage(chatId: number, messageId: number, text: string, keyboard?: Keyboard): Promise<boolean> {
    try {
      await this.call("editMessageText", {
        chat_id: chatId, message_id: messageId, text: truncate(text, MAX_MESSAGE), parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: keyboard ?? [] },
      });
      return true;
    } catch (e) {
      if (e instanceof TelegramError && /not modified/i.test(e.description)) return true;
      if (e instanceof TelegramError && (e.httpStatus === 429 || /message to edit not found|can't be edited/i.test(e.description))) return false;
      throw e;
    }
  }

  answerCallback(id: string, text?: string, alert = false) {
    return this.call("answerCallbackQuery", { callback_query_id: id, ...(text ? { text: truncate(text, 200), show_alert: alert } : {}) }).catch(() => {});
  }

  setCommands(commands: { command: string; description: string }[], language?: string) {
    return this.call("setMyCommands", { commands, ...(language ? { language_code: language } : {}) });
  }
}

export interface SentFile {
  kind: "document" | "video" | "audio" | "photo" | "voice" | "animation" | "video_note";
  file_id: string; file_unique_id: string; file_name?: string; mime_type?: string; file_size?: number;
  duration?: number; width?: number; height?: number;
}

/** Pull the file object out of a Telegram message, in the order Telegram itself prefers. */
export function extractFile(msg: any): SentFile | null {
  if (!msg) return null;
  if (msg.animation) return { kind: "animation", ...pick(msg.animation) };
  if (msg.document) return { kind: "document", ...pick(msg.document) };
  if (msg.video) return { kind: "video", ...pick(msg.video) };
  if (msg.audio) return { kind: "audio", ...pick(msg.audio) };
  if (msg.voice) return { kind: "voice", ...pick(msg.voice) };
  if (msg.video_note) return { kind: "video_note", ...pick(msg.video_note) };
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const p = msg.photo[msg.photo.length - 1];
    return { kind: "photo", file_id: p.file_id, file_unique_id: p.file_unique_id, file_size: p.file_size, width: p.width, height: p.height };
  }
  return null;
}

function pick(o: any) {
  return {
    file_id: o.file_id as string, file_unique_id: o.file_unique_id as string, file_name: o.file_name as string | undefined,
    mime_type: o.mime_type as string | undefined, file_size: o.file_size as number | undefined,
    duration: o.duration as number | undefined, width: o.width as number | undefined, height: o.height as number | undefined,
  };
}

const SEND_METHOD: Record<SentFile["kind"], [string, string]> = {
  document: ["sendDocument", "document"], video: ["sendVideo", "video"], audio: ["sendAudio", "audio"],
  photo: ["sendPhoto", "photo"], voice: ["sendVoice", "voice"], animation: ["sendAnimation", "animation"],
  video_note: ["sendVideoNote", "video_note"],
};

/** Resend a stored file by file_id. Telegram does not allow changing the type, so we use the original kind. */
export function resendByFileId(tg: Telegram, chatId: number, kind: SentFile["kind"], fileId: string, caption?: string) {
  const [method, field] = SEND_METHOD[kind];
  return tg.call(method, { chat_id: chatId, [field]: fileId, ...(caption && kind !== "video_note" ? { caption: truncate(caption, MAX_CAPTION) } : {}) });
}
