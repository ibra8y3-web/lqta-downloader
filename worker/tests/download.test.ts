// The direct downloader on its own: redirects, browser retry, Range resume after a dropped connection,
// a source that ignores Range, the size limit, and cancelling mid-transfer.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeNet } from "./helpers";
import { getConfig } from "../src/env";
import { downloadToMemory, DownloadCancelled } from "../src/download";

const cfg = getConfig({} as any);
const bin = (n: number) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = i % 251; return b; };
const full = bin(1000);
let net: FakeNet;

beforeEach(() => {
  vi.unstubAllGlobals();
  net = new FakeNet(); net.install();
});

describe("direct downloader", () => {
  it("resumes from the last byte when the connection drops, and reports the real total", async () => {
    net.origin["GET files.example.com/big.bin"] = (req) => {
      const range = req.headers.get("range");
      if (!range) {
        let sent = 0;   // first read hands over 400 bytes, the second drops the connection
        const stream = new ReadableStream<Uint8Array>({
          pull(c) { if (sent++ === 0) c.enqueue(full.slice(0, 400)); else c.error(new Error("connection reset")); },
        });
        return new Response(stream, { headers: { "content-type": "application/octet-stream", "content-length": "1000" } });
      }
      const from = Number(range.match(/bytes=(\d+)-/)![1]);
      return new Response(full.slice(from), {
        status: 206,
        headers: { "content-type": "application/octet-stream", "content-range": `bytes ${from}-999/1000`, "content-length": String(1000 - from) },
      });
    };
    const dl = await downloadToMemory("https://files.example.com/big.bin", cfg, { limit: 10_000 });
    expect(dl.attempts).toBe(2);
    expect(dl.resumed).toBe(true);
    expect(dl.total).toBe(1000);
    expect(Array.from(dl.bytes)).toEqual(Array.from(full));
  });

  it("retries once with a same-origin referer when the host refuses the first request", async () => {
    const seen: (string | null)[] = [];
    net.origin["GET cdn.example.com/file.zip"] = (req) => {
      seen.push(req.headers.get("referer"));
      if (!req.headers.get("referer")) return new Response("no hotlinking", { status: 403 });
      return new Response(bin(500), { headers: { "content-type": "application/zip", "content-length": "500" } });
    };
    const dl = await downloadToMemory("https://cdn.example.com/file.zip", cfg, { limit: 10_000 });
    expect(dl.bytes.byteLength).toBe(500);
    expect(seen).toEqual([null, "https://cdn.example.com/"]);
  });

  it("starts over when the source answers 416 to a resume", async () => {
    let call = 0;
    net.origin["GET files.example.com/odd.bin"] = (req) => {
      call++;
      if (call === 1) {
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(c) { if (sent++ === 0) c.enqueue(full.slice(0, 100)); else c.error(new Error("reset")); },
        });
        return new Response(stream, { headers: { "content-length": "1000", "content-type": "application/octet-stream" } });
      }
      if (req.headers.get("range")) return new Response("range not satisfiable", { status: 416 });
      return new Response(full, { headers: { "content-length": "1000", "content-type": "application/octet-stream" } });
    };
    const dl = await downloadToMemory("https://files.example.com/odd.bin", cfg, { limit: 10_000 });
    expect(Array.from(dl.bytes)).toEqual(Array.from(full));
  });

  it("refuses a file over the limit before reading it, and stops mid-transfer if it grows past it", async () => {
    net.origin["GET files.example.com/huge.bin"] = () => new Response(full, { headers: { "content-length": "1000", "content-type": "application/octet-stream" } });
    await expect(downloadToMemory("https://files.example.com/huge.bin", cfg, { limit: 100 })).rejects.toMatchObject({ code: "E_TOO_LARGE" });
    net.origin["GET files.example.com/liar.bin"] = () => new Response(full, { headers: { "content-type": "application/octet-stream" } });
    await expect(downloadToMemory("https://files.example.com/liar.bin", cfg, { limit: 100 })).rejects.toMatchObject({ code: "E_TOO_LARGE" });
  });

  it("cancels when the user cancels", async () => {
    net.origin["GET files.example.com/slow.bin"] = () => new Response(full, { headers: { "content-length": "1000", "content-type": "application/octet-stream" } });
    let cancelled = false;
    await expect(downloadToMemory("https://files.example.com/slow.bin", cfg, {
      limit: 10_000, progressIntervalMs: 0,
      hooks: { isCancelled: () => { const c = cancelled; cancelled = true; return c; } },
    })).rejects.toBeInstanceOf(DownloadCancelled);
  });

  it("turns a source status into the right error code", async () => {
    net.origin["GET files.example.com/gone.bin"] = () => new Response("gone", { status: 410 });
    await expect(downloadToMemory("https://files.example.com/gone.bin", cfg, { limit: 10_000 })).rejects.toMatchObject({ code: "E_LINK_EXPIRED" });
    net.origin["GET files.example.com/busy.bin"] = () => new Response("busy", { status: 503 });
    await expect(downloadToMemory("https://files.example.com/busy.bin", cfg, { limit: 10_000 })).rejects.toMatchObject({ code: "E_SOURCE_HTTP_ERROR", transient: true });
  });
});
