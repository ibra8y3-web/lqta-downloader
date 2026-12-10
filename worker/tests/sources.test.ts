// Every source path the bot claims to handle, one test each: direct file, page with media, site that refuses
// servers, page with nothing in it, and a batch message with several links.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeNet, callbackQuery, chatMessage, fileResponse, findButton, one, onboard, pdfBytes, q, resetDb, sendUpdate, zipBytes } from "./helpers";

const U = 111;
let net: FakeNet;

beforeEach(async () => {
  vi.unstubAllGlobals();
  net = new FakeNet(); net.install();
  await resetDb();
});

const html = (body: string) => () => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
const jpegBytes = () => { const b = new Uint8Array(3000); b.set([0xff, 0xd8, 0xff, 0xe0]); return b; };
const link = async (url: string, lang = "ar-EG") => { net.clear(); await sendUpdate(chatMessage(U, url, {}, lang)); return net.texts().join("\n"); };
const confirm = async (op = "n") => {
  const btn = findButton(net, new RegExp(`^go:\\w+:${op}$`))!;
  expect(btn).toBeTruthy();
  net.clear();
  await sendUpdate(callbackQuery(U, btn, 777));
};

describe("link analyser: one honest answer per kind of source", () => {
  beforeEach(async () => { await onboard(U, {}, "ar-EG"); });

  it("direct file: says it is a direct file and offers the download", async () => {
    net.origin["HEAD files.example.com/doc.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    net.origin["GET files.example.com/doc.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    await link("https://files.example.com/doc.pdf");
    expect(net.texts().join("\n")).toContain("ملف مباشر");
    expect(net.texts().join("\n")).toContain("doc.pdf");
    await confirm();
    expect(net.sent("sendDocument").length).toBe(1);
  });

  it("page with media: finds the real file inside the page and says so", async () => {
    net.origin["HEAD blog.example.com/post"] = html("<html><head><title>post</title></head><body>hi</body></html>");
    net.origin["GET blog.example.com/post"] = html(`<html><head><meta property="og:video" content="https://cdn.example.com/clip.mp4"></head></html>`);
    net.origin["HEAD cdn.example.com/clip.mp4"] = fileResponse(zipBytes(5000), "video/mp4");
    net.origin["GET cdn.example.com/clip.mp4"] = fileResponse(zipBytes(5000), "video/mp4");
    await link("https://blog.example.com/post");
    expect(net.texts().join("\n")).toContain("ميديا جوه صفحة");
    expect(net.texts().join("\n")).toContain("clip.mp4");
  });

  it("a page with nothing in it is refused with the real alternative", async () => {
    net.origin["HEAD blog.example.com/empty"] = html("<html><body>just text</body></html>");
    net.origin["GET blog.example.com/empty"] = html("<html><body>just text</body></html>");
    await link("https://blog.example.com/empty");
    expect(net.texts().join("\n")).toContain("نزّله من التطبيق");
    expect(net.texts().join("\n")).toContain("E_NOT_DOWNLOADABLE");
    expect(await q("SELECT id FROM download_jobs")).toEqual([]);
  });

  it("facebook: routes to the yt-dlp engine, says so honestly, and still offers the cover image", async () => {
    net.origin["GET www.facebook.com/reel/123"] = html(
      `<html><head><meta property="og:image" content="https://scontent.example.com/cover.jpg"></head></html>`);
    net.origin["HEAD scontent.example.com/cover.jpg"] = fileResponse(jpegBytes(), "image/jpeg");
    net.origin["GET scontent.example.com/cover.jpg"] = fileResponse(jpegBytes(), "image/jpeg");
    await link("https://www.facebook.com/reel/123");
    expect(net.texts().join("\n")).toContain("E_ENGINE_PENDING");
    expect(net.texts().join("\n")).toContain("نزّله من التطبيق");
    expect(net.texts().join("\n")).toContain("صورة الغلاف");
    expect(await q("SELECT id FROM download_jobs")).toEqual([]);   // nothing is queued behind the user's back
    await confirm();
    const file = await one("SELECT * FROM files");
    expect(file.category).toBe("images");
    expect(net.sent("sendDocument")[0].file).toMatchObject({ name: "cover.jpg", size: 3000 });
  });

  it("instagram, youtube and tiktok point at the engine and carry the real alternative", async () => {
    for (const url of ["https://www.instagram.com/reel/abc/", "https://www.youtube.com/watch?v=abc", "https://vm.tiktok.com/abc/"]) {
      const reply = await link(url);
      expect(reply, url).toContain("نزّله من التطبيق");
      expect(reply, url).toContain("E_ENGINE_PENDING");
    }
    expect(await q("SELECT id FROM download_jobs")).toEqual([]);
  });
});

describe("batch links in one message", () => {
  beforeEach(async () => { await onboard(U, {}, "ar-EG"); });

  it("queues every good link, skips a page with nothing in it, and reports the count", async () => {
    net.origin["HEAD files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    net.origin["GET files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    net.origin["HEAD files.example.com/b.zip"] = fileResponse(zipBytes(4000), "application/zip");
    net.origin["GET files.example.com/b.zip"] = fileResponse(zipBytes(4000), "application/zip");
    net.origin["HEAD blog.example.com/empty"] = html("<html><body>text</body></html>");
    net.origin["GET blog.example.com/empty"] = html("<html><body>text</body></html>");

    net.clear();
    await sendUpdate(chatMessage(U, "https://files.example.com/a.pdf https://files.example.com/b.zip https://blog.example.com/empty"));
    const reply = net.texts().join("\n");
    expect(reply).toContain("اتضاف 2 من 3");
    expect(reply).toContain("blog.example.com");
    expect(await q("SELECT id FROM download_jobs WHERE status='completed'")).toHaveLength(2);
    expect(await q("SELECT id FROM files")).toHaveLength(2);
    expect(findButton(net, /^go:/)).toBeUndefined();   // a batch does not ask for a confirm per link
  });

  it("skips a link that is already in the library instead of downloading it twice", async () => {
    net.origin["HEAD files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    net.origin["GET files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    await link("https://files.example.com/a.pdf");
    await confirm();
    expect(await q("SELECT id FROM files")).toHaveLength(1);

    net.origin["HEAD files.example.com/c.zip"] = fileResponse(zipBytes(4000), "application/zip");
    net.origin["GET files.example.com/c.zip"] = fileResponse(zipBytes(4000), "application/zip");
    net.clear();
    await sendUpdate(chatMessage(U, "https://files.example.com/a.pdf https://files.example.com/c.zip"));
    const reply = net.texts().join("\n");
    expect(reply).toContain("اتضاف 1 من 2");
    expect(reply).toContain("محفوظ في مكتبتك");
    expect(await q("SELECT id FROM files")).toHaveLength(2);
  });

  it("says how many links it will take when the message has more than ten", async () => {
    const urls = Array.from({ length: 12 }, (_, i) => `https://files.example.com/f${i}.pdf`).join(" ");
    for (let i = 0; i < 12; i++) {
      net.origin[`HEAD files.example.com/f${i}.pdf`] = fileResponse(pdfBytes(), "application/pdf");
      net.origin[`GET files.example.com/f${i}.pdf`] = fileResponse(pdfBytes(), "application/pdf");
    }
    net.clear();
    await sendUpdate(chatMessage(U, urls));
    const reply = net.texts().join("\n");
    expect(reply).toContain("أول 10 روابط");
    expect(reply).toContain("اتضاف 10 من 10");
  });
});

describe("file vault: the same file sent twice is stored once", () => {
  beforeEach(async () => { await onboard(U, {}, "ar-EG"); });

  const sendFile = (id: string, extra: object, messageId: number) =>
    sendUpdate({ update_id: messageId, message: { message_id: messageId, from: { id: U, is_bot: false }, chat: { id: U, type: "private" }, ...extra } });

  it.each([
    ["document", { document: { file_id: "F1", file_unique_id: "U1", file_name: "notes.pdf", mime_type: "application/pdf", file_size: 1234 } }],
    ["photo", { photo: [{ file_id: "F2", file_unique_id: "U2", file_size: 2048, width: 800, height: 600 }] }],
    ["video", { video: { file_id: "F3", file_unique_id: "U3", file_name: "clip.mp4", mime_type: "video/mp4", file_size: 5000, duration: 3, width: 10, height: 10 } }],
    ["audio", { audio: { file_id: "F4", file_unique_id: "U4", file_name: "song.mp3", mime_type: "audio/mpeg", file_size: 6000, duration: 90 } }],
    ["animation", { animation: { file_id: "F5", file_unique_id: "U5", file_name: "loop.mp4", mime_type: "video/mp4", file_size: 7000 } }],
  ])("%s: two sends, one row, second says already saved", async (_kind, extra) => {
    net.clear();
    await sendFile("a", extra, 900);
    expect(await q("SELECT id FROM files")).toHaveLength(1);
    net.clear();
    await sendFile("b", extra, 901);
    expect(await q("SELECT id FROM files")).toHaveLength(1);
    expect(net.texts().join("\n")).toContain("محفوظ");
  });
});
