import { describe, expect, it } from "vitest";
import { extractUrls, isPlatformHost, planDelivery } from "../src/analyze";
import { extractMediaCandidates } from "../src/extract";
import { contentMismatch, detectCategory, filenameFromHeaders, sanitizeFilename, sniffMagic } from "../src/detect";
import { getConfig } from "../src/env";
import { redact } from "../src/errors";
import { humanSize, progressBar } from "../src/format";
import { dictKeys } from "../src/i18n";
import { validateUrl } from "../src/security";
import { MAX_MESSAGE, splitMessage } from "../src/telegram";

const cfg = getConfig({} as any);

describe("url security", () => {
  it.each([
    "http://127.0.0.1/a", "http://localhost/a", "https://10.1.2.3/a", "http://192.168.0.1/", "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/", "http://[::ffff:7f00:1]/", "file:///etc/passwd", "ftp://example.com/x", "https://u:p@example.com/", "https://example.com:8080/x",
    "http://intranet/", "http://nas.local/x", "http://metadata.google.internal/", "http://0x7f.0.0.1/", "http://2130706433/", "http://100.64.0.1/", "javascript:alert(1)",
  ])("blocks %s", (u) => { expect(() => validateUrl(u, cfg)).toThrow(); });
  it("allows public https", () => { expect(validateUrl("https://example.com/a.pdf", cfg).hostname).toBe("example.com"); });
  it("extracts urls and trims punctuation", () => {
    expect(extractUrls("see https://a.com/x.pdf, and (https://b.com/y.zip).")).toEqual(["https://a.com/x.pdf", "https://b.com/y.zip"]);
    expect(extractUrls("x https://a.com https://a.com https://b.com https://c.com https://d.com https://e.com https://f.com")).toHaveLength(5);
  });
});

describe("file detection", () => {
  it("categorises", () => {
    expect(detectCategory("a.pdf")).toBe("documents"); expect(detectCategory("a.apk")).toBe("applications"); expect(detectCategory("a.7z")).toBe("archives");
    expect(detectCategory("x", "video/mp4")).toBe("videos"); expect(detectCategory("x", "application/octet-stream")).toBe("other");
  });
  it("sniffs content, not extensions", () => {
    expect(sniffMagic(new TextEncoder().encode("%PDF-1.7 ..."))).toBe("pdf");
    expect(sniffMagic(new TextEncoder().encode("<!DOCTYPE html><html>"))).toBe("html");
    expect(contentMismatch("pdf", new TextEncoder().encode("<html>error</html>"))).toBe(true);
    expect(contentMismatch("pdf", new TextEncoder().encode("%PDF-1.4"))).toBe(false);
    expect(contentMismatch("apk", new Uint8Array([0x50, 0x4b, 3, 4, 0]))).toBe(false);
    expect(contentMismatch("zip", new TextEncoder().encode("hello world"))).toBe(true);
    expect(contentMismatch("iso", new TextEncoder().encode("whatever"))).toBe(false);
  });
  it("sanitises names", () => {
    expect(sanitizeFilename("../../etc/passwd")).toBe(".._.._etc_passwd".replace(/^\.+/, ""));
    expect(sanitizeFilename("a\u0000b/c.pdf")).not.toMatch(/[\/\u0000]/);
    expect(new TextEncoder().encode(sanitizeFilename("ع".repeat(200) + ".pdf")).length).toBeLessThanOrEqual(120);
    expect(filenameFromHeaders('attachment; filename="r p.pdf"', new URL("https://a.com/x"))).toBe("r p.pdf");
    expect(filenameFromHeaders("attachment; filename*=UTF-8''%D9%83%D8%AA%D8%A7%D8%A8.pdf", new URL("https://a.com/x"))).toBe("كتاب.pdf");
  });
});

describe("page media extraction", () => {
  const base = new URL("https://www.facebook.com/reel/123");
  it("reads og:video first, then twitter player, then video/source tags, then ld+json, then inline urls", () => {
    const html = `
      <meta property="og:image" content="https://cdn.example.com/thumb.jpg">
      <meta property="og:video:secure_url" content="https://cdn.example.com/v.mp4?x=1&amp;y=2">
      <meta name="twitter:player:stream" content="https://cdn.example.com/tw.mp4">
      <video src="/v/local.mp4"><source src="/v/source.webm"></video>
      <script type="application/ld+json">{"contentUrl":"https:\/\/cdn.example.com\/ld.mp4"}</script>
      <script>var u="https:\/\/cdn.example.com\/inline.mp4";</script>`;
    const c = extractMediaCandidates(html, base);
    expect(c[0]).toMatchObject({ url: "https://cdn.example.com/v.mp4?x=1&y=2", kind: "video" });
    expect(c.map((x) => x.url)).toContain("https://cdn.example.com/tw.mp4");
    expect(c.map((x) => x.url)).toContain("https://www.facebook.com/v/local.mp4");
    expect(c.map((x) => x.url)).toContain("https://cdn.example.com/ld.mp4");
    expect(c.map((x) => x.url)).toContain("https://cdn.example.com/inline.mp4");
    expect(c[c.length - 1].url).toBe("https://cdn.example.com/thumb.jpg"); // a thumbnail is always last
  });
  it("keeps hls manifests as candidates and marks audio", () => {
    const html = `<meta property="og:video" content="https://cdn.example.com/s.m3u8"><meta property="og:audio" content="https://cdn.example.com/a.mp3">`;
    const c = extractMediaCandidates(html, base);
    expect(c.some((x) => x.url.endsWith(".m3u8"))).toBe(true);
    expect(c.some((x) => x.kind === "audio")).toBe(true);
  });
  it("never returns data: or blob: urls, and dedupes", () => {
    const html = `<video src="data:video/mp4;base64,AAA"></video><meta property="og:video" content="https://a.example.com/x.mp4"><meta property="og:video" content="https://a.example.com/x.mp4">`;
    expect(extractMediaCandidates(html, base)).toEqual([{ url: "https://a.example.com/x.mp4", kind: "video" }]);
  });
  it("knows the hard-blocked sites", () => {
    expect(isPlatformHost("www.youtube.com")).toBe(true);
    expect(isPlatformHost("vm.tiktok.com")).toBe(true);
    expect(isPlatformHost("instagram.com")).toBe(true);   // handled by the yt-dlp engine, not the direct fetcher
    expect(isPlatformHost("www.facebook.com")).toBe(true); // handled by the yt-dlp engine, not the direct fetcher
    expect(isPlatformHost("vimeo.com")).toBe(false);
  });
});

describe("telegram limits and delivery planning", () => {
  const c = { urlSendMax: 20 * 1024 ** 2, proxyMax: 20 * 1024 ** 2, streamMax: 45 * 1024 ** 2, processorMax: 50 * 1024 ** 2 };
  it("pdf/zip under 20MB go by URL, the rest through the worker", () => {
    expect(planDelivery({ ext: "pdf", size: 1000 }, c)).toBe("url");
    expect(planDelivery({ ext: "zip", size: null }, c)).toBe("url");
    expect(planDelivery({ ext: "apk", size: 1000 }, c)).toBe("proxy");
    expect(planDelivery({ ext: "mp4", size: null }, c)).toBe("proxy");
  });
  it("refuses above the limit before any upload", () => {
    expect(planDelivery({ ext: "apk", size: 25 * 1024 ** 2 }, c)).toBe("stream"); // 20-45 MB streams straight through
    expect(planDelivery({ ext: "apk", size: 45 * 1024 ** 2 }, c)).toBe("stream");
    expect(() => planDelivery({ ext: "apk", size: 46 * 1024 ** 2 }, c)).toThrow(/size/); // above the stream ceiling, no processor
    expect(planDelivery({ ext: "apk", size: 25 * 1024 ** 2 }, c, { processor: true })).toBe("processor");
    expect(planDelivery({ ext: "pdf", size: 25 * 1024 ** 2 }, c, { processor: true })).toBe("processor");
    expect(planDelivery({ ext: "apk", size: 46 * 1024 ** 2 }, c, { processor: true })).toBe("processor");
    expect(() => planDelivery({ ext: "apk", size: 51 * 1024 ** 2 }, c, { processor: true })).toThrow();
    expect(() => planDelivery({ ext: "mp4", size: 100 }, c, { processor: false, operation: "to_mp4" })).toThrow();
    expect(planDelivery({ ext: "mkv", size: 100 }, c, { processor: true, operation: "extract_audio" })).toBe("processor");
  });
  it("config clamps to Telegram's hard limits", () => {
    const k = getConfig({ URL_SEND_MAX_BYTES: String(999 * 1024 ** 2), PROXY_MAX_BYTES: String(999 * 1024 ** 2) } as any);
    expect(k.urlSendMax).toBe(20 * 1024 ** 2); expect(k.proxyMax).toBe(50 * 1024 ** 2);
  });
  it("splits long messages under 4096", () => {
    const parts = splitMessage(("line " + "x".repeat(100) + "\n").repeat(200));
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(MAX_MESSAGE);
    expect(parts.join("\n").replace(/\n+/g, "\n")).toContain("line");
  });
});

describe("misc", () => {
  it("redacts bot tokens", () => { expect(redact("fail https://api.telegram.org/bot123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/x")).not.toMatch(/AAAAAAAA/); });
  it("formats", () => { expect(humanSize(1536)).toBe("1.5 KB"); expect(progressBar(0.5, 10)).toBe("█████░░░░░"); expect(progressBar(null, 4)).toBe("░░░░"); });
  it("ar and en dictionaries have the same keys", () => { expect(dictKeys("ar").sort()).toEqual(dictKeys("en").sort()); });
});
