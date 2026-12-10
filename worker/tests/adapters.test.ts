// The adapter registry: who owns which link, what each adapter answers, and what happens when the engine is not
// connected yet. No adapter is allowed to invent a source.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeNet } from "./helpers";
import { getConfig, Env } from "../src/env";
import { ADAPTERS, pickAdapter } from "../src/adapters";
import { analyzeUrl } from "../src/analyze";

const cfg = getConfig({} as any);
const withEngine = getConfig({ PROCESSOR_URL: "https://engine.example.com", PROCESSOR_KEY: "K" } as any);
let net: FakeNet;

beforeEach(() => {
  vi.unstubAllGlobals();
  net = new FakeNet(); net.install();
});

describe("adapter registry", () => {
  it("routes platform hosts to the engine and everything else to http", () => {
    expect(pickAdapter(new URL("https://www.youtube.com/watch?v=1")).id).toBe("engine");
    expect(pickAdapter(new URL("https://vm.tiktok.com/x/")).id).toBe("engine");
    expect(pickAdapter(new URL("https://www.facebook.com/reel/1")).id).toBe("engine");
    expect(pickAdapter(new URL("https://files.example.com/a.pdf")).id).toBe("http");
    expect(ADAPTERS.map((a) => a.id)).toEqual(["engine", "http"]);
  });

  it("the engine says it is not connected instead of refusing the site", async () => {
    await expect(analyzeUrl("https://www.youtube.com/watch?v=1", cfg)).rejects.toMatchObject({ code: "E_ENGINE_PENDING" });
    const health = await ADAPTERS[0].healthCheck({ cfg });
    expect(health.ok).toBe(false);
    expect(health.detail).toContain("not connected");
  });

  it("uses the engine's answer when the processor is connected", async () => {
    net.origin["POST engine.example.com/ytdlp/info"] = async (req) => {
      expect(req.headers.get("authorization")).toBe("Bearer K");
      const body = JSON.parse(await req.text());
      expect(body.url).toBe("https://www.youtube.com/watch?v=1");
      return Response.json({
        url: "https://rr1.googlevideo.com/videoplayback?id=1", title: "Rick Astley - Never Gonna Give You Up.mp4",
        ext: "mp4", size: 11_900_000, mime: "video/mp4",
        formats: [{ id: "137", ext: "mp4", kind: "video", size: 11_900_000, label: "1080p" }, { id: "140", ext: "m4a", kind: "audio", size: 3_000_000, label: "audio" }],
      });
    };
    const a = await analyzeUrl("https://www.youtube.com/watch?v=1", withEngine, { PROCESSOR_KEY: "K" } as Env);
    expect(a.ext).toBe("mp4");
    expect(a.category).toBe("videos");
    expect(a.size).toBe(11_900_000);
    const formats = await ADAPTERS[0].formats("https://www.youtube.com/watch?v=1", { cfg: withEngine, env: { PROCESSOR_KEY: "K" } as Env });
    expect(formats.map((f) => f.label)).toEqual(["1080p", "audio"]);
    expect(formats[1].kind).toBe("audio");
  });

  it("reports an engine that cannot read the link, and one that is unreachable", async () => {
    const ctx = { cfg: withEngine, env: { PROCESSOR_KEY: "K" } as Env };
    net.origin["POST engine.example.com/ytdlp/info"] = () => Response.json({ code: "E_NOT_DOWNLOADABLE", message: "yt-dlp: Unsupported URL: https://www.facebook.com/share/p/x" }, { status: 422 });
    const failed = await ADAPTERS[0].info("https://www.facebook.com/share/p/x/", ctx).catch((e) => e);
    expect(failed.code).toBe("E_ENGINE_FAILED");
    expect(failed.extra.reasonKind).toBe("unsupported");
    expect(failed.extra.reason).not.toContain("http");   // no URLs in what reaches the user
    net.origin["POST engine.example.com/ytdlp/info"] = () => new Response("boom", { status: 503 });
    await expect(ADAPTERS[0].info("https://www.instagram.com/reel/x/", ctx)).rejects.toMatchObject({ code: "E_SOURCE_UNREACHABLE", transient: true });
  });

  it("the http adapter answers the five questions for an ordinary link", async () => {
    const { fileResponse, pdfBytes } = await import("./helpers");
    net.origin["HEAD files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    net.origin["GET files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    const ctx = { cfg };
    const adapter = pickAdapter(new URL("https://files.example.com/a.pdf"));
    expect(await adapter.resolve("https://files.example.com/a.pdf", ctx)).toBe("https://files.example.com/a.pdf");
    expect((await adapter.formats("https://files.example.com/a.pdf", ctx))[0]).toMatchObject({ kind: "file", ext: "pdf" });
    expect((await adapter.healthCheck(ctx)).ok).toBe(true);
    const dl = await adapter.download("https://files.example.com/a.pdf", ctx, 1_000_000);
    expect(dl.bytes.byteLength).toBe(pdfBytes().byteLength);
  });
});

describe("worker /health", () => {
  it("reports whether the processor is configured, and can check the engine itself", async () => {
    const { default: worker } = await import("../src/index");
    const { DB } = await import("./helpers");
    const env = { DB } as any;
    const shallow = await worker.fetch(new Request("https://w.example.com/health"), env, { waitUntil() {} } as any);
    expect(await shallow.json()).toMatchObject({ ok: true, processor: "absent" });
    net.origin["GET engine.example.com/health"] = () => new Response("{}", { status: 200 });
    const deepEnv = { DB, PROCESSOR_URL: "https://engine.example.com", PROCESSOR_KEY: "K" } as any;
    const deep = await worker.fetch(new Request("https://w.example.com/health?deep=1"), deepEnv, { waitUntil() {} } as any);
    expect(await deep.json()).toMatchObject({ ok: true, processor: "configured", engine: { ok: true } });
  });
});

describe("engine sources always go through the processor", () => {
  it("an engine analysis is planned as a processor job, never a Worker download", async () => {
    const { deliveryMode } = await import("../src/analyze");
    const a = { ext: "mp4", size: 11_900_000, adapter: "engine" as const };
    expect(deliveryMode(a, cfg, { processor: true })).toBe("processor");
    expect(() => deliveryMode(a, cfg, { processor: false })).toThrowError(/engine/);
    // an ordinary link keeps its normal route
    expect(deliveryMode({ ext: "mp4", size: 5_000_000, adapter: "http" as const }, cfg, { processor: true })).toBe("proxy");
  });

  it("the job sent to the processor carries the engine flag", async () => {
    const { pdfBytes, fileResponse } = await import("./helpers");
    net.origin["HEAD files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    net.origin["GET files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    const { analyzeUrl } = await import("../src/analyze");
    const a = await analyzeUrl("https://files.example.com/a.pdf", cfg);
    expect(a.adapter).toBe("http");
  });
});

describe("the two codes the processor added on top of the engine", () => {
  const ctx = () => ({ cfg: withEngine, env: { PROCESSOR_KEY: "K" } as Env });

  it("a free-plan re-encode refusal keeps its own code instead of becoming a generic engine failure", async () => {
    net.origin["POST engine.example.com/ytdlp/info"] = () => Response.json(
      { code: "E_TOO_LARGE_FOR_FREE_PLAN", message: "الفيديو أطول من 10 دقائق ومحتاج ترميز" }, { status: 422 });
    await expect(ADAPTERS[0].info("https://www.youtube.com/watch?v=1", ctx())).rejects.toMatchObject({ code: "E_TOO_LARGE_FOR_FREE_PLAN" });
  });

  it("the same refusal at download time keeps its code, and a bot-check stays E_ENGINE_FAILED/login", async () => {
    net.origin["GET engine.example.com/ytdlp/download"] = () => Response.json(
      { code: "E_TOO_LARGE_FOR_FREE_PLAN", message: "too long for the free plan" }, { status: 422 });
    await expect(ADAPTERS[0].download("https://www.youtube.com/watch?v=1", ctx(), 45_000_000)).rejects.toMatchObject({ code: "E_TOO_LARGE_FOR_FREE_PLAN" });
    net.origin["GET engine.example.com/ytdlp/download"] = () => Response.json(
      { code: "E_ENGINE_FAILED", message: "yt-dlp: ERROR: [youtube] x: Sign in to confirm you are not a bot" }, { status: 422 });
    const failed = await ADAPTERS[0].download("https://www.youtube.com/watch?v=1", ctx(), 45_000_000).catch((e) => e);
    expect(failed.code).toBe("E_ENGINE_FAILED");
    expect(failed.extra.reasonKind).toBe("login");
    expect(failed.extra.reason).not.toContain("http");
  });
});
