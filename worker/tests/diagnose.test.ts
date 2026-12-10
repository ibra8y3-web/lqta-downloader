// A link the bot refuses must leave a trace, and the message must say the real reason instead of "a web page".
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeNet, chatMessage, one, onboard, pdfBytes, fileResponse, q, resetDb, sendUpdate } from "./helpers";

const U = 111;
const ENGINE_ENV = { PROCESSOR_URL: "https://engine.example.com", PROCESSOR_KEY: "K", PUBLIC_URL: "https://lqta.test" } as any;
let net: FakeNet;

beforeEach(async () => {
  vi.unstubAllGlobals();
  net = new FakeNet(); net.install();
  await resetDb();
});

describe("a refused link is diagnosable", () => {
  it("records the raw URL and the real reason when the engine cannot read a Facebook post", async () => {
    await onboard(U, ENGINE_ENV, "ar-EG");
    net.origin["POST engine.example.com/ytdlp/info"] = () => Response.json(
      { code: "E_NOT_DOWNLOADABLE", message: "yt-dlp: Unsupported URL: https://www.facebook.com/share/p/1ABC/?_fb_noscript=1" },
      { status: 422 });
    net.clear();
    const url = "https://www.facebook.com/share/p/1ABC/";
    await sendUpdate(chatMessage(U, url, {}, "ar-EG"), ENGINE_ENV);

    const reply = net.texts().join("\n");
    expect(reply).toContain("بوست");                    // the real reason, in plain words
    expect(reply).toContain("نزّله من التطبيق");         // one practical step
    expect(reply).toContain("E_ENGINE_FAILED");
    expect(reply).not.toContain("صفحة ويب مش ملف");      // not the old misleading sentence

    const row = await one("SELECT url, host, outcome, error_code, reason FROM analysis_attempts ORDER BY id DESC LIMIT 1");
    expect(row).toMatchObject({ outcome: "error", error_code: "E_ENGINE_FAILED", host: "www.facebook.com" });
    expect(row.url).toBe(url);
    expect(row.reason).toContain("Unsupported URL");
  });

  it("records the URL of a link that worked too", async () => {
    await onboard(U, {}, "ar-EG");
    net.origin["HEAD files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    net.origin["GET files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    net.clear();
    await sendUpdate(chatMessage(U, "https://files.example.com/a.pdf", {}, "ar-EG"));
    const rows = await q("SELECT url, adapter, outcome, error_code, reason FROM analysis_attempts");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ url: "https://files.example.com/a.pdf", adapter: "http", outcome: "ok", error_code: null });
  });

  it("logs a plain page with no media as a failure with its code", async () => {
    await onboard(U, {}, "ar-EG");
    const html = () => new Response("<html><body>text only</body></html>", { headers: { "content-type": "text/html" } });
    net.origin["HEAD blog.example.com/empty"] = html;
    net.origin["GET blog.example.com/empty"] = html;
    net.clear();
    await sendUpdate(chatMessage(U, "https://blog.example.com/empty", {}, "ar-EG"));
    const row = await one("SELECT error_code, outcome FROM analysis_attempts ORDER BY id DESC LIMIT 1");
    expect(row).toMatchObject({ outcome: "error", error_code: "E_NOT_DOWNLOADABLE" });
  });
});
