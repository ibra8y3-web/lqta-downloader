import { beforeEach, describe, expect, it, vi } from "vitest";
import { DB, FakeNet, callbackQuery, chatMessage, fileResponse, findButton, one, onboard, request, resetDb, runCron, sendUpdate, zipBytes, q } from "./helpers";

const U = 111;
const PROC = { PROCESSOR_URL: "https://proc.example.com", PROCESSOR_KEY: "k".repeat(32), PUBLIC_URL: "https://lqta.test" } as any;
let net: FakeNet;

async function signed(body: object, key = PROC.PROCESSOR_KEY, ts = String(Date.now())) {
  const raw = JSON.stringify(body);
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${ts}.${raw}`)));
  return { raw, headers: { "x-lqta-timestamp": ts, "x-lqta-signature": [...mac].map((b) => b.toString(16).padStart(2, "0")).join("") } };
}
const callback = async (body: object, key?: string, ts?: string) => {
  const s = await signed(body, key, ts);
  return request("/internal/job-result", { method: "POST", body: s.raw, headers: s.headers }, PROC);
};

beforeEach(async () => {
  vi.unstubAllGlobals(); net = new FakeNet(); net.install(); await resetDb(); await onboard(U, PROC);
});

async function startBigJob(extraHead: Record<string, string> = {}) {
  net.origin["HEAD files.example.com/big.apk"] = fileResponse(zipBytes(), "application/octet-stream", { "content-length": String(35 * 1024 ** 2), ...extraHead });
  net.clear(); await sendUpdate(chatMessage(U, "https://files.example.com/big.apk"), PROC);
}

describe("processor hand-off (files between 20 and 50 MB, ffmpeg)", () => {
  it("accepts 35 MB when the processor is configured and refuses 51 MB", async () => {
    await startBigJob();
    expect(net.lastText()).toContain("big.apk"); expect(findButton(net, /^go:/)).toBeTruthy();
    net.origin["HEAD files.example.com/huge.apk"] = fileResponse(zipBytes(), "application/octet-stream", { "content-length": String(51 * 1024 ** 2) });
    net.clear(); await sendUpdate(chatMessage(U, "https://files.example.com/huge.apk"), PROC);
    expect(net.lastText()).toContain("E_TOO_LARGE"); expect(net.lastText()).toContain("50.0 MB");
  });

  it("cold start: tells the user the worker is being prepared, retries, then hands over", async () => {
    await startBigJob();
    net.procHandler = () => { throw new TypeError("connection refused"); }; // Render service asleep
    const btn = findButton(net, /^go:/)!; net.clear();
    await sendUpdate(callbackQuery(U, btn, 7), PROC);
    expect(net.texts().join("\n")).toContain("Preparing the worker");
    expect(await one("SELECT status, attempts, delivery_mode FROM download_jobs")).toMatchObject({ status: "queued", attempts: 1, delivery_mode: "processor" });
    net.procHandler = () => new Response("starting", { status: 503 });
    await DB.prepare("UPDATE download_jobs SET retry_at=1").run(); await runCron(PROC);
    expect((await one("SELECT status, attempts FROM download_jobs")).attempts).toBe(2); // still waking, retried again
    net.procHandler = null;
    await DB.prepare("UPDATE download_jobs SET retry_at=1").run(); await runCron(PROC);
    expect(net.procCalls.at(-1)!.auth).toBe(`Bearer ${PROC.PROCESSOR_KEY}`);
    expect(net.procCalls.at(-1)!.body).toMatchObject({ url: "https://files.example.com/big.apk", operation: "none", max_bytes: 50 * 1024 ** 2, callback_url: "https://lqta.test/internal/job-result" });
    expect(await one("SELECT status FROM download_jobs")).toMatchObject({ status: "downloading" });
  });

  it("progress and completion callbacks update the job, message and library", async () => {
    await startBigJob(); const btn = findButton(net, /^go:/)!; await sendUpdate(callbackQuery(U, btn, 7), PROC);
    const job = await one("SELECT id FROM download_jobs");
    let r = await callback({ type: "progress", job_id: job.id, stage: "downloading", downloaded: 10 * 1024 ** 2, total: 35 * 1024 ** 2, speed: 2 * 1024 ** 2 });
    expect(r.status).toBe(200);
    expect(net.texts().some((t) => t.includes("Downloading") && t.includes("28%"))).toBe(true);
    await callback({ type: "progress", job_id: job.id, stage: "processing" });
    expect((await one("SELECT status FROM download_jobs")).status).toBe("processing");
    r = await callback({ type: "done", job_id: job.id, filename: "big.apk", checksum: "a".repeat(64), file: { kind: "document", file_id: "BIG-1", file_unique_id: "BU1", file_name: "big.apk", file_size: 35 * 1024 ** 2 } });
    expect(r.status).toBe(200);
    expect(await one("SELECT status, progress FROM download_jobs")).toMatchObject({ status: "completed", progress: 1 });
    expect(await one("SELECT telegram_file_id, file_size FROM files")).toMatchObject({ telegram_file_id: "BIG-1", file_size: 35 * 1024 ** 2 });
    expect(net.lastText()).toContain("Done");
    await callback({ type: "done", job_id: job.id, filename: "big.apk", file: { kind: "document", file_id: "BIG-1", file_unique_id: "BU1" } }); // duplicate callback
    expect(await one("SELECT COUNT(*) c FROM files")).toMatchObject({ c: 1 });
  });

  it("rejects unsigned, wrongly signed and stale callbacks", async () => {
    await startBigJob(); await sendUpdate(callbackQuery(U, findButton(net, /^go:/)!, 7), PROC);
    const job = await one("SELECT id FROM download_jobs");
    const body = { type: "done", job_id: job.id, filename: "x", file: { kind: "document", file_id: "EVIL", file_unique_id: "E" } };
    expect((await request("/internal/job-result", { method: "POST", body: JSON.stringify(body) }, PROC)).status).toBe(403);
    expect((await callback(body, "wrong".repeat(8))).status).toBe(403);
    expect((await callback(body, undefined, String(Date.now() - 3600_000))).status).toBe(403);
    expect((await request("/internal/job-result", { method: "POST", body: JSON.stringify(body), headers: { "x-lqta-timestamp": String(Date.now()), "x-lqta-signature": "00" } })).status).toBe(403); // no key configured
    expect(await one("SELECT COUNT(*) c FROM files")).toMatchObject({ c: 0 });
    expect((await one("SELECT status FROM download_jobs")).status).not.toBe("completed");
  });

  it("failure callbacks: permanent shows the code, transient retries", async () => {
    await startBigJob(); await sendUpdate(callbackQuery(U, findButton(net, /^go:/)!, 7), PROC);
    const job = await one("SELECT id FROM download_jobs");
    await callback({ type: "failed", job_id: job.id, code: "E_SOURCE_UNREACHABLE", message: "x", transient: true });
    expect((await one("SELECT status FROM download_jobs")).status).toBe("queued");
    await DB.prepare("UPDATE download_jobs SET retry_at=1").run(); await runCron(PROC);
    await callback({ type: "failed", job_id: job.id, code: "E_FILE_MISMATCH", message: "x", transient: false });
    expect(await one("SELECT status, error_code FROM download_jobs")).toMatchObject({ status: "failed", error_code: "E_FILE_MISMATCH" });
    expect(net.lastText()).toContain("E_FILE_MISMATCH");
  });

  it("a processor failure keeps its own code: the free-plan refusal and the engine's reason", async () => {
    await startBigJob(); await sendUpdate(callbackQuery(U, findButton(net, /^go:/)!, 7), PROC);
    const job = await one("SELECT id FROM download_jobs");
    await callback({ type: "failed", job_id: job.id, code: "E_TOO_LARGE_FOR_FREE_PLAN", message: "too long for the free plan", transient: false });
    expect(await one("SELECT status, error_code FROM download_jobs")).toMatchObject({ status: "failed", error_code: "E_TOO_LARGE_FOR_FREE_PLAN" });
    expect(net.lastText()).toContain("E_TOO_LARGE_FOR_FREE_PLAN");
    expect(net.lastText()).toMatch(/10 minutes|١٠ دقايق/);   // the real message, not a generic internal error
  });

  it("an engine failure from the processor becomes the bot-check message, not E_INTERNAL", async () => {
    await startBigJob(); await sendUpdate(callbackQuery(U, findButton(net, /^go:/)!, 7), PROC);
    const job = await one("SELECT id FROM download_jobs");
    await callback({ type: "failed", job_id: job.id, code: "E_ENGINE_FAILED", message: "yt-dlp: ERROR: [youtube] x: Sign in to confirm you are not a bot", transient: false });
    expect(await one("SELECT status, error_code FROM download_jobs")).toMatchObject({ status: "failed", error_code: "E_ENGINE_FAILED" });
    expect(net.lastText()).toContain("E_ENGINE_FAILED");
    expect(net.lastText()).not.toContain("E_INTERNAL");
  });

  it("cancel during processor download is signalled back through the progress reply", async () => {
    await startBigJob(); await sendUpdate(callbackQuery(U, findButton(net, /^go:/)!, 7), PROC);
    const job = await one("SELECT id FROM download_jobs");
    await callback({ type: "progress", job_id: job.id, stage: "downloading", downloaded: 1, total: 100 });
    await sendUpdate(callbackQuery(U, `cx:${job.id}`), PROC);
    expect((await one("SELECT status FROM download_jobs")).status).toBe("cancelled");
    const r = await callback({ type: "progress", job_id: job.id, stage: "downloading", downloaded: 2, total: 100 });
    expect(await r.json()).toMatchObject({ cancel: true });
  });

  it("ffmpeg options appear only when a processor exists, and run through it", async () => {
    net.origin["HEAD files.example.com/clip.mkv"] = fileResponse(zipBytes(), "video/x-matroska", { "content-length": "5000000" });
    net.clear(); await sendUpdate(chatMessage(U, "https://files.example.com/clip.mkv")); // no processor configured
    expect(findButton(net, /^go:\w+:a$/)).toBeUndefined();
    net.clear(); await sendUpdate(chatMessage(U, "https://files.example.com/clip.mkv"), PROC);
    expect(findButton(net, /^go:\w+:a$/)).toBeTruthy(); expect(findButton(net, /^go:\w+:m$/)).toBeTruthy();
    await sendUpdate(callbackQuery(U, findButton(net, /^go:\w+:a$/)!, 8), PROC);
    expect(net.procCalls.at(-1)!.body).toMatchObject({ operation: "extract_audio", filename: "clip.mkv" });
  });

  it("a worker that dies mid-job is recovered by the lease sweep and re-sent", async () => {
    await startBigJob(); await sendUpdate(callbackQuery(U, findButton(net, /^go:/)!, 7), PROC);
    await DB.prepare("UPDATE download_jobs SET locked_at=?").bind(Date.now() - 10 * 60_000).run();
    const n = net.procCalls.length; await runCron(PROC);
    expect(net.procCalls.length).toBe(n + 1);
    expect((await q("SELECT event_type FROM job_events")).map((e) => e.event_type)).toContain("recovered");
  });
});
