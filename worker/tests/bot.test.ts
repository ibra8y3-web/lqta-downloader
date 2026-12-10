import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeNet, callbackQuery, chatMessage, fileResponse, findButton, one, onboard, pdfBytes, q, resetDb, runCron, sendUpdate, zipBytes, request, DB } from "./helpers";

const U = 111, V = 222;
let net: FakeNet;

beforeEach(async () => {
  vi.unstubAllGlobals();
  net = new FakeNet(); net.install();
  await resetDb();
});

const link = async (uid: number, url: string) => { net.clear(); await sendUpdate(chatMessage(uid, url)); };
const confirm = async (uid: number, op = "n") => {
  const btn = findButton(net, new RegExp(`^go:\\w+:${op}$`))!; expect(btn).toBeTruthy();
  net.clear();
  await sendUpdate(callbackQuery(uid, btn, 777));
};

describe("webhook and onboarding", () => {
  it("rejects a wrong or missing secret and runs nothing", async () => {
    expect((await sendUpdate(chatMessage(U, "/start"), {}, "wrong")).status).toBe(403);
    expect((await sendUpdate(chatMessage(U, "/start"), {}, "")).status).toBe(403);
    expect(net.tg.length).toBe(0);
  });
  it("processes a retried update once", async () => {
    const u = chatMessage(U, "/start");
    await sendUpdate(u); const n = net.tg.length; await sendUpdate(u);
    expect(net.tg.length).toBe(n);
  });
  it("shows the privacy notice first and blocks services until accepted", async () => {
    await sendUpdate(chatMessage(U, "/start"));
    expect(net.lastText()).toContain("Privacy");
    net.clear(); await sendUpdate(chatMessage(U, "https://files.example.com/a.pdf"));
    expect(net.lastText()).toContain("accept the privacy policy");
    expect(net.sent("sendDocument").length).toBe(0);
    await sendUpdate(callbackQuery(U, "pv:ok"));
    expect(await one("SELECT privacy_accepted_at FROM users WHERE telegram_id=?", U)).toMatchObject({ privacy_accepted_at: expect.any(Number) });
  });
  it("answers in Arabic for Arabic users and ignores groups", async () => {
    await sendUpdate(chatMessage(U, "/start", {}, "ar-EG"));
    expect(net.lastText()).toContain("الخصوصية");
    net.clear();
    await sendUpdate({ update_id: 5, message: { message_id: 1, from: { id: 5, is_bot: false }, chat: { id: -5, type: "group" }, text: "/start" } });
    expect(net.tg.length).toBe(0);
  });
  it("all documented commands answer", async () => {
    await onboard(U);
    for (const c of ["help", "download", "library", "queue", "active", "history", "cancel", "settings", "language", "storage", "privacy", "delete_me"]) {
      net.clear(); await sendUpdate(chatMessage(U, `/${c}`));
      expect(net.tg.some((x) => x.method === "sendMessage"), c).toBe(true);
    }
  });
});

describe("library: search, folders, duplicates", () => {
  beforeEach(async () => { await onboard(U, {}, "ar-EG"); });

  const uploadPdf = async (name: string) => {
    net.origin[`HEAD files.example.com/${name}`] = fileResponse(pdfBytes(), "application/pdf");
    await link(U, `https://files.example.com/${name}`);
    await confirm(U);
    return (await one("SELECT id FROM files ORDER BY id DESC LIMIT 1")).id as number;
  };

  it("search finds a file by name and opens its detail", async () => {
    await uploadPdf("report.pdf");
    net.clear();
    await sendUpdate(chatMessage(U, "/search report"));
    expect(net.lastText()).toContain("report");
    const btn = findButton(net, /^lf:\d+$/)!;
    expect(btn).toBeTruthy();
    net.clear();
    await sendUpdate(callbackQuery(U, btn, 777));
    expect(net.lastText()).toContain("report.pdf");
  });

  it("search asks for a query when it gets none, and says so when nothing matches", async () => {
    await uploadPdf("report.pdf");
    net.clear(); await sendUpdate(chatMessage(U, "/search"));
    expect(net.lastText()).toContain("اسم الملف");
    net.clear(); await sendUpdate(chatMessage(U, "zzz-nothing"));
    expect(net.lastText()).toContain("zzz-nothing");
  });

  it("folders: create one, move a file into it, open it", async () => {
    const fileId = await uploadPdf("book.pdf");
    net.clear(); await sendUpdate(chatMessage(U, "/folders"));
    expect(findButton(net, /^fn$/)).toBeTruthy();
    net.clear(); await sendUpdate(callbackQuery(U, "fn", 777));
    net.clear(); await sendUpdate(chatMessage(U, "دراسة"));
    expect(await one("SELECT name FROM folders WHERE user_id=(SELECT id FROM users WHERE telegram_id=?)", U)).toMatchObject({ name: "دراسة" });
    const fd = findButton(net, /^fd:\d+:0$/)!;
    expect(fd).toBeTruthy();
    const folderId = Number(fd.split(":")[1]);

    net.clear(); await sendUpdate(callbackQuery(U, `fm:${fileId}`, 777));
    const mv = findButton(net, new RegExp(`^mv:${fileId}:${folderId}$`))!;
    expect(mv).toBeTruthy();
    net.clear(); await sendUpdate(callbackQuery(U, mv, 777));
    expect(await one("SELECT folder_id FROM files WHERE id=?", fileId)).toMatchObject({ folder_id: folderId });

    net.clear(); await sendUpdate(callbackQuery(U, fd, 777));
    expect(net.lastText()).toContain("دراسة");
    expect(findButton(net, new RegExp(`^lf:${fileId}$`))).toBeTruthy(); // the moved file is listed inside the folder
  });

  it("sending the same link again says it is already saved and offers the saved copy", async () => {
    await uploadPdf("dup.pdf");
    net.clear(); await link(U, "https://files.example.com/dup.pdf");
    const texts = net.sent("sendMessage").map((x) => String(x.json?.text ?? ""));
    expect(texts.some((x) => x.includes("مكتبة") && x.includes("dup.pdf"))).toBe(true);
    expect(findButton(net, /^ls:\d+$/)).toBeTruthy();
  });
});

describe("direct links", () => {
  beforeEach(async () => { await onboard(U); });

  it("pdf: preview, confirm, Telegram fetches by URL, file_id saved, library resends it", async () => {
    net.origin["HEAD files.example.com/book.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    await link(U, "please get https://files.example.com/book.pdf");
    expect(net.lastText()).toContain("book.pdf");
    expect(net.lastText()).toContain("Telegram will fetch");
    await confirm(U);
    const doc = net.sent("sendDocument");
    expect(doc.length).toBe(1);
    expect(doc[0].json.document).toBe("https://files.example.com/book.pdf"); // by URL, no download in the worker
    const job = await one("SELECT * FROM download_jobs");
    expect(job).toMatchObject({ status: "completed", delivery_mode: "url", progress: 1 });
    const file = await one("SELECT * FROM files");
    expect(file).toMatchObject({ original_name: "book.pdf", category: "documents", telegram_kind: "document" });
    expect(file.telegram_file_id).toMatch(/^FILE-/);
    // library -> category -> file -> send
    net.clear(); await sendUpdate(callbackQuery(U, "lib"));
    const cat = findButton(net, /^lc:documents:0$/)!; expect(cat).toBeTruthy();
    await sendUpdate(callbackQuery(U, cat));
    const f = findButton(net, /^lf:\d+$/)!; await sendUpdate(callbackQuery(U, f));
    net.clear(); await sendUpdate(callbackQuery(U, f.replace("lf:", "ls:")));
    expect(net.sent("sendDocument")[0].json.document).toBe(file.telegram_file_id); // resent by file_id, nothing stored by us
    const events = await q("SELECT event_type FROM job_events ORDER BY id");
    expect(events.map((e) => e.event_type)).toEqual(["created", "started", "completed"]);
  });

  it("double tap on Download creates one job", async () => {
    net.origin["HEAD files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    await link(U, "https://files.example.com/a.pdf");
    const btn = findButton(net, /^go:/)!;
    await sendUpdate(callbackQuery(U, btn, 9)); await sendUpdate(callbackQuery(U, btn, 9));
    expect((await q("SELECT id FROM download_jobs")).length).toBe(1);
    expect(net.sent("sendDocument").length).toBe(1);
  });

  it("apk goes through the worker as a real download and upload with progress state", async () => {
    const apk = zipBytes(4000);
    net.origin["HEAD files.example.com/app.apk"] = fileResponse(apk, "application/vnd.android.package-archive");
    net.origin["GET files.example.com/app.apk"] = fileResponse(apk, "application/vnd.android.package-archive");
    await link(U, "https://files.example.com/app.apk");
    expect(net.lastText()).toContain("downloaded, then uploaded");
    await confirm(U);
    const up = net.sent("sendDocument")[0];
    expect(up.file).toMatchObject({ name: "app.apk", size: 4000 });
    const file = await one("SELECT * FROM files");
    expect(file.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(file.category).toBe("applications");
    expect(await one("SELECT status, downloaded_bytes, total_bytes FROM download_jobs")).toMatchObject({ status: "completed" });
  });

  it("an html error page posing as a file is rejected, nothing is sent", async () => {
    net.origin["HEAD files.example.com/x.apk"] = fileResponse(zipBytes(), "application/octet-stream");
    net.origin["GET files.example.com/x.apk"] = fileResponse("<html>Access denied</html>", "application/octet-stream");
    await link(U, "https://files.example.com/x.apk"); await confirm(U);
    expect(net.sent("sendDocument").length).toBe(0);
    expect(await one("SELECT status, error_code FROM download_jobs")).toMatchObject({ status: "failed", error_code: "E_FILE_MISMATCH" });
    expect(net.lastText()).toContain("E_FILE_MISMATCH");
    expect(await one("SELECT COUNT(*) c FROM files")).toMatchObject({ c: 0 });
  });

  it("web pages, video platforms and bad links get clear errors", async () => {
    net.origin["HEAD files.example.com/page"] = fileResponse("<html></html>", "text/html");
    net.origin["GET files.example.com/page"] = fileResponse("<html><body>nothing here</body></html>", "text/html");
    await link(U, "https://files.example.com/page"); expect(net.lastText()).toContain("E_NOT_DOWNLOADABLE");
    await link(U, "https://www.youtube.com/watch?v=abc"); expect(net.lastText()).toContain("E_ENGINE_PENDING");
    net.origin["HEAD files.example.com/gone.pdf"] = () => new Response(null, { status: 404 });
    await link(U, "https://files.example.com/gone.pdf"); expect(net.lastText()).toContain("E_LINK_EXPIRED");
    expect((await q("SELECT id FROM download_jobs")).length).toBe(0);
  });

  it("a pdf/zip host that blocks our probe still reaches Telegram by url", async () => {
    // real case: w3.org answers our Worker's HEAD/GET with 403 (bot protection) but serves the file to Telegram
    net.origin["HEAD files.example.com/blocked.pdf"] = () => new Response("forbidden", { status: 403 });
    net.origin["GET files.example.com/blocked.pdf"] = () => new Response("forbidden", { status: 403 });
    await link(U, "https://files.example.com/blocked.pdf");
    expect(net.sent("sendMessage").some((x) => String(x.json?.text ?? "").includes("blocked.pdf"))).toBe(true);
    await confirm(U);
    const doc = net.sent("sendDocument")[0];
    expect(doc?.json?.document).toBe("https://files.example.com/blocked.pdf");
    expect(await one("SELECT status FROM download_jobs ORDER BY id DESC LIMIT 1")).toMatchObject({ status: "completed" });
    // same rule for a 200 that is really a bot-challenge page
    net.origin["HEAD files.example.com/challenge.zip"] = fileResponse("<html>checking your browser</html>", "text/html");
    await link(U, "https://files.example.com/challenge.zip");
    expect(net.sent("sendMessage").some((x) => String(x.json?.text ?? "").includes("challenge.zip"))).toBe(true);
    // but a real web page is still refused
    net.origin["HEAD files.example.com/article"] = fileResponse("<html>hi</html>", "text/html");
    net.origin["GET files.example.com/article"] = fileResponse("<html>hi</html>", "text/html");
    await link(U, "https://files.example.com/article"); expect(net.lastText()).toContain("E_NOT_DOWNLOADABLE");
  });

  it("blocks internal addresses, hostile DNS and redirects into private ranges", async () => {
    for (const u of ["http://127.0.0.1/a.pdf", "http://169.254.169.254/latest/meta-data/x.zip", "http://localhost/a.pdf", "http://[::1]/a.pdf", "ftp://files.example.com/a.pdf"]) {
      await link(U, u); expect(net.lastText(), u).toMatch(/E_BLOCKED_URL|E_INVALID_URL/);
    }
    net.dns["evil.example.com"] = ["10.0.0.7"]; // public name that resolves to a private address
    net.origin["HEAD evil.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    await link(U, "https://evil.example.com/a.pdf"); expect(net.lastText()).toContain("E_BLOCKED_URL");
    net.origin["HEAD files.example.com/r.pdf"] = () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    await link(U, "https://files.example.com/r.pdf"); expect(net.lastText()).toContain("E_BLOCKED_URL");
    expect(net.seen.some((s) => s.includes("169.254.169.254") || s.includes("127.0.0.1"))).toBe(false); // never even contacted
    expect((await q("SELECT id FROM download_jobs")).length).toBe(0);
  });

  const MB = 1024 ** 2;
  const streamed = (bytes: number, declared = bytes) => () =>
    new Response(new ReadableStream({
      start(c) {
        const chunk = new Uint8Array(64 * 1024).fill(7);
        let sent = 0;
        while (sent < bytes) { const n = Math.min(chunk.length, bytes - sent); c.enqueue(n === chunk.length ? chunk : chunk.slice(0, n)); sent += n; }
        c.close();
      },
    }), { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(declared) } });

  it("streams 20-45 MB straight to Telegram without buffering", async () => {
    const size = 21 * MB;
    net.origin["HEAD files.example.com/mid.apk"] = fileResponse(zipBytes(), "application/octet-stream", { "content-length": String(size) });
    net.origin["GET files.example.com/mid.apk"] = streamed(size);
    await link(U, "https://files.example.com/mid.apk");
    expect(net.lastText()).toContain("mid.apk");            // a preview, not a refusal
    await confirm(U);
    const up = net.sent("sendDocument")[0];
    expect(up?.file?.size).toBe(size);                       // the multipart body really carried 21 MB
    expect(await one("SELECT status, delivery_mode FROM download_jobs ORDER BY rowid DESC LIMIT 1")).toMatchObject({ status: "completed", delivery_mode: "stream" });
    expect(await one("SELECT file_size FROM files ORDER BY id DESC LIMIT 1")).toMatchObject({ file_size: size });
  });

  it("restarts the stream once when the source sends a different length than it declared", async () => {
    const real = 20 * MB;
    net.origin["HEAD files.example.com/shifty.apk"] = fileResponse(zipBytes(), "application/octet-stream", { "content-length": String(21 * MB) });
    let call = 0;
    net.origin["GET files.example.com/shifty.apk"] = () => (call++ === 0 ? streamed(real, 21 * MB)() : streamed(real)());
    await link(U, "https://files.example.com/shifty.apk");
    await confirm(U);
    expect(call).toBe(2); // one restart, no more
    expect(await one("SELECT status FROM download_jobs ORDER BY rowid DESC LIMIT 1")).toMatchObject({ status: "completed" });
  });

  it("refuses above the stream ceiling before uploading anything", async () => {
    net.origin["HEAD files.example.com/huge.apk"] = fileResponse(zipBytes(), "application/octet-stream", { "content-length": String(46 * MB) });
    await link(U, "https://files.example.com/huge.apk");
    expect(net.lastText()).toContain("E_TOO_LARGE"); expect(net.lastText()).toContain("45.0 MB");
    expect(net.sent("sendDocument").length).toBe(0);
  });

  it("transient Telegram failure is retried by the cron sweep and then succeeds", async () => {
    net.origin["HEAD files.example.com/r.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    net.tgFail["sendDocument"] = [{ status: 502, description: "Bad Gateway" }];
    await link(U, "https://files.example.com/r.pdf"); await confirm(U);
    expect(await one("SELECT status, attempts, error_code FROM download_jobs")).toMatchObject({ status: "queued", attempts: 1, error_code: "E_TELEGRAM_UNAVAILABLE" });
    expect(net.texts().join("\n")).toContain("Retrying automatically");
    await runCron(); // retry_at is still in the future: nothing runs
    expect((await one("SELECT status FROM download_jobs")).status).toBe("queued");
    await DB.prepare("UPDATE download_jobs SET retry_at = 1").run();
    await runCron();
    expect(await one("SELECT status, attempts FROM download_jobs")).toMatchObject({ status: "completed", attempts: 2 });
  });

  it("stops retrying after the attempt limit and offers a manual retry", async () => {
    net.origin["HEAD files.example.com/r.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    net.origin["GET files.example.com/r.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    net.tgFail["sendDocument"] = Array.from({ length: 10 }, () => ({ status: 500, description: "oops" }));
    await link(U, "https://files.example.com/r.pdf"); await confirm(U);
    for (let i = 0; i < 4; i++) { await DB.prepare("UPDATE download_jobs SET retry_at = 1").run(); await runCron(); }
    expect(await one("SELECT status, attempts FROM download_jobs")).toMatchObject({ status: "failed", attempts: 3 });
    const retry = findButton(net, /^rt:/)!; expect(retry).toBeTruthy();
    net.tgFail["sendDocument"] = [];
    await sendUpdate(callbackQuery(U, retry));
    expect((await one("SELECT status FROM download_jobs")).status).toBe("completed");
  });

  it("recovers a job whose worker died mid-download", async () => {
    net.origin["HEAD files.example.com/s.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    await link(U, "https://files.example.com/s.pdf");
    const tok = findButton(net, /^go:/)!;
    // simulate a crash: job claimed and abandoned long ago
    const user = await one("SELECT id FROM users WHERE telegram_id=?", U);
    await DB.prepare("INSERT INTO download_jobs (id,user_id,original_url,canonical_url,content_title,status,delivery_mode,chat_id,message_id,idempotency_key,attempts,locked_at,source_data) VALUES ('dead-job',?,?,?,?,'uploading','url',?,1,'k-dead',1,?,'{}')")
      .bind(user.id, "https://files.example.com/s.pdf", "https://files.example.com/s.pdf", "s.pdf", U, Date.now() - 10 * 60_000).run();
    expect(tok).toBeTruthy();
    await runCron();
    expect(await one("SELECT status, attempts FROM download_jobs WHERE id='dead-job'")).toMatchObject({ status: "completed", attempts: 2 });
  });

  it("cancel works while queued and is limited to the owner", async () => {
    await onboard(V);
    const user = await one("SELECT id FROM users WHERE telegram_id=?", U);
    await DB.prepare("INSERT INTO download_jobs (id,user_id,content_title,status,delivery_mode,chat_id,idempotency_key,retry_at,source_data) VALUES ('job-a',?,'a.apk','queued','proxy',?,'k1',?,'{}')").bind(user.id, U, Date.now() + 3600_000).run();
    net.clear(); await sendUpdate(callbackQuery(V, "cx:job-a"));
    expect((await one("SELECT status FROM download_jobs WHERE id='job-a'")).status).toBe("queued"); // another user cannot cancel it
    await sendUpdate(callbackQuery(U, "cx:job-a"));
    expect((await one("SELECT status FROM download_jobs WHERE id='job-a'")).status).toBe("cancelled");
  });

  it("disabled source (admin switch) blocks new links", async () => {
    await DB.prepare("UPDATE sources SET enabled=0 WHERE name='direct_http'").run();
    await link(U, "https://files.example.com/a.pdf");
    expect(net.lastText()).toContain("temporarily disabled");
  });

  it("auto-save off delivers the file without adding it to the library", async () => {
    await sendUpdate(callbackQuery(U, "st:auto_save"));
    net.origin["HEAD files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    await link(U, "https://files.example.com/a.pdf"); await confirm(U);
    expect(net.sent("sendDocument").length).toBe(1);
    expect(await one("SELECT COUNT(*) c FROM files")).toMatchObject({ c: 0 });
  });
});

describe("telegram files and the library", () => {
  beforeEach(async () => { await onboard(U); await onboard(V); });
  const doc = (uid: number, id = "AAA") => chatMessage(uid, "", { text: undefined, document: { file_id: `FID-${id}`, file_unique_id: `UNQ-${id}`, file_name: "notes.pdf", mime_type: "application/pdf", file_size: 1234 } });

  it("saves a received file by file_id and dedupes it", async () => {
    net.clear(); await sendUpdate(doc(U));
    expect(net.lastText()).toContain("Saved to your library");
    expect(await one("SELECT telegram_file_id, category, file_size FROM files")).toMatchObject({ telegram_file_id: "FID-AAA", category: "documents", file_size: 1234 });
    net.clear(); await sendUpdate(doc(U));
    expect(net.lastText()).toContain("already in your library");
    expect(await one("SELECT COUNT(*) c FROM files")).toMatchObject({ c: 1 });
  });

  it("a photo and a big file are saved too (reference only)", async () => {
    await sendUpdate(chatMessage(U, "", { text: undefined, photo: [{ file_id: "P1", file_unique_id: "PU1", width: 90, height: 90 }, { file_id: "P2", file_unique_id: "PU2", width: 800, height: 800, file_size: 90000 }] }));
    expect(await one("SELECT telegram_file_id, category, telegram_kind FROM files")).toMatchObject({ telegram_file_id: "P2", category: "images", telegram_kind: "photo" });
    net.clear();
    await sendUpdate(chatMessage(U, "", { text: undefined, video: { file_id: "V9", file_unique_id: "VU9", file_name: "big.mp4", file_size: 45 * 1024 ** 2, duration: 60, width: 1280, height: 720 } }));
    expect(net.lastText()).toContain("20 MB");
  });

  it("users cannot see, send or delete each other's files", async () => {
    await sendUpdate(doc(U));
    const f = await one("SELECT id FROM files");
    net.clear();
    await sendUpdate(callbackQuery(V, `lf:${f.id}`)); await sendUpdate(callbackQuery(V, `ls:${f.id}`)); await sendUpdate(callbackQuery(V, `ly:${f.id}`));
    expect(net.sent("sendDocument").length).toBe(0);
    expect(await one("SELECT COUNT(*) c FROM files")).toMatchObject({ c: 1 });
    await sendUpdate(callbackQuery(V, "lib")); expect(net.lastText()).toContain("empty");
  });

  it("delete asks first, then removes only that file", async () => {
    await sendUpdate(doc(U, "1")); await sendUpdate(doc(U, "2"));
    const f = await one("SELECT id FROM files ORDER BY id");
    net.clear(); await sendUpdate(callbackQuery(U, `ld:${f.id}`));
    expect(net.lastText()).toContain("Delete"); expect(await one("SELECT COUNT(*) c FROM files")).toMatchObject({ c: 2 });
    await sendUpdate(callbackQuery(U, `ly:${f.id}`));
    expect(await one("SELECT COUNT(*) c FROM files")).toMatchObject({ c: 1 });
  });

  it("/delete_me removes the account and all rows", async () => {
    await sendUpdate(doc(U));
    await sendUpdate(callbackQuery(U, "dm:y"));
    expect(await one("SELECT COUNT(*) c FROM users WHERE telegram_id=?", U)).toMatchObject({ c: 0 });
    expect(await one("SELECT COUNT(*) c FROM files")).toMatchObject({ c: 0 });
    expect(await one("SELECT COUNT(*) c FROM users WHERE telegram_id=?", V)).toMatchObject({ c: 1 });
  });

  it("the database refuses a file that points at another user's folder", async () => {
    const a = await one("SELECT id FROM users WHERE telegram_id=?", U), b = await one("SELECT id FROM users WHERE telegram_id=?", V);
    const fol = await DB.prepare("INSERT INTO folders (user_id,name) VALUES (?, 'x')").bind(a.id).run();
    await expect(DB.prepare("INSERT INTO files (user_id,folder_id,original_name,telegram_file_id) VALUES (?,?, 'f', 'id')").bind(b.id, fol.meta.last_row_id).run()).rejects.toThrow();
  });

  it("pagination, settings toggles and language switch work", async () => {
    for (let i = 0; i < 10; i++) await sendUpdate(doc(U, String(i)));
    await sendUpdate(callbackQuery(U, "lc:documents:0"));
    expect(findButton(net, /^lc:documents:1$/)).toBeTruthy();
    await sendUpdate(callbackQuery(U, "st:notifications_enabled"));
    expect(await one("SELECT notifications_enabled n FROM user_settings WHERE user_id=(SELECT id FROM users WHERE telegram_id=?)", U)).toMatchObject({ n: 0 });
    await sendUpdate(callbackQuery(U, "lg:ar"));
    expect(net.lastText()).toContain("الإعدادات");
  });
});

describe("admin", () => {
  it("admin commands are refused for non-admins and work for admins", async () => {
    await onboard(U); await onboard(900);
    net.clear(); await sendUpdate(chatMessage(U, "/stats")); expect(net.lastText()).toContain("administrators only");
    net.clear(); await sendUpdate(chatMessage(900, "/stats")); expect(net.lastText()).toContain("users:");
    await sendUpdate(chatMessage(900, "/maintenance on"));
    net.clear(); await sendUpdate(chatMessage(U, "/help")); expect(net.lastText()).toContain("maintenance");
    net.clear(); await sendUpdate(chatMessage(900, "/help")); expect(net.lastText()).toContain("How to use");
    await sendUpdate(chatMessage(900, "/sources disable direct_http"));
    expect(await one("SELECT enabled FROM sources WHERE name='direct_http'")).toMatchObject({ enabled: 0 });
    expect((await q("SELECT action FROM audit_logs")).length).toBeGreaterThan(2);
  });
  it("a user cannot grant themselves admin through ADMIN ids they do not hold", async () => {
    await onboard(U);
    expect(await one("SELECT role FROM users WHERE telegram_id=?", U)).toMatchObject({ role: "user" });
  });
});
