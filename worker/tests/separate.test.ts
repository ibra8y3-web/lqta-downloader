// Audio separation is one bot with one queue: a second mode on the same job table, a separate machine behind it.
// These tests pin both halves: the button path, the honest message when no machine is connected, and that a real
// dispatch + multi-file callback saves every stem without touching a download job.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DB, FakeNet, callbackQuery, chatMessage, findButton, one, onboard, q, request, resetDb, sendUpdate } from "./helpers";

const U = 424;
const KEY = "s".repeat(32);
const SEP = { DB, SEPARATOR_URL: "https://sep.example.com", SEPARATOR_KEY: KEY, PUBLIC_URL: "https://lqta.test" } as any;
let net: FakeNet;

beforeEach(async () => {
  vi.unstubAllGlobals();
  net = new FakeNet(); net.install();
  await resetDb();
  await onboard(U, SEP);
});

const audio = () => chatMessage(U, "", { text: undefined, audio: { file_id: "AUD-1", file_unique_id: "AU1", file_name: "song.mp3", mime_type: "audio/mpeg", file_size: 3_000_000, duration: 180 } });

async function savedAudio() {
  net.clear();
  await sendUpdate(audio(), SEP);
  return findButton(net, /^sp:\d+$/);
}

describe("separation as a mode of the same bot", () => {
  it("offers the button on a saved audio file and opens the mode menu", async () => {
    const btn = await savedAudio();
    expect(btn).toBeTruthy();
    net.clear();
    await sendUpdate(callbackQuery(U, btn!, 900), SEP);
    expect(net.lastText()).toContain("Separate audio");
    for (const mode of ["vocals", "instrumental", "speech", "all"]) {
      expect(findButton(net, new RegExp(`^sm:${mode}:\\d+$`))).toBeTruthy();
    }
  });

  it("says plainly that the machine is too small when no separator is connected, and creates no job", async () => {
    const btn = await savedAudio();
    net.clear();
    await sendUpdate(callbackQuery(U, btn!, 900), { PUBLIC_URL: "https://lqta.test" } as any);
    const id = btn!.split(":")[1];
    net.clear();
    await sendUpdate(callbackQuery(U, `sm:vocals:${id}`, 901), { PUBLIC_URL: "https://lqta.test" } as any);
    expect(net.lastText()).toContain("E_SEPARATION_UNAVAILABLE");
    expect(net.lastText()).toContain("1.8 GB");
    expect(await one("SELECT COUNT(*) c FROM download_jobs WHERE delivery_mode='separator'")).toMatchObject({ c: 0 });
  });

  it("dispatches to the separator with the file id and mode, then saves every stem it returns", async () => {
    const btn = await savedAudio();
    let sent: any = null;
    net.origin["POST sep.example.com/v1/jobs"] = async (req) => {
      sent = JSON.parse(await req.text());
      expect(req.headers.get("authorization")).toBe(`Bearer ${KEY}`);
      return Response.json({ accepted: true }, { status: 202 });
    };
    const id = btn!.split(":")[1];
    net.clear();
    await sendUpdate(callbackQuery(U, `sm:vocals:${id}`, 902), SEP);
    expect(sent).toMatchObject({ file_id: "AUD-1", mode: "vocals", chat_id: U, callback_url: "https://lqta.test/internal/job-result" });
    expect(sent.job_id).toBeTruthy();
    expect(await one("SELECT delivery_mode, status FROM download_jobs WHERE delivery_mode='separator'")).toMatchObject({ delivery_mode: "separator" });

    // the separator reports back through the same signed callback as the download processor
    const body = JSON.stringify({
      type: "done", job_id: sent.job_id, mode: "vocals", elapsed_s: 12,
      files: [
        { file_id: "VOC-1", file_unique_id: "V1", name: "song — vocals.wav", mime: "audio/wav", size: 1_000_000, category: "music", kind: "vocals" },
        { file_id: "INS-1", file_unique_id: "I1", name: "song — instrumental.wav", mime: "audio/wav", size: 1_100_000, category: "music", kind: "instrumental" },
      ],
    });
    const ts = String(Date.now());
    const { createHmac } = await import("node:crypto");
    const sig = createHmac("sha256", KEY).update(`${ts}.${body}`).digest("hex");
    const r = await request("/internal/job-result", { method: "POST", body, headers: { "x-lqta-timestamp": ts, "x-lqta-signature": sig } }, SEP);
    expect(r.status).toBe(200);
    expect(await one("SELECT status FROM download_jobs WHERE delivery_mode='separator'")).toMatchObject({ status: "completed" });
    const files = await q("SELECT original_name AS name, category FROM files WHERE job_id=? ORDER BY original_name", sent.job_id);
    expect(files.map((f) => f.name)).toEqual(["song — instrumental.wav", "song — vocals.wav"]);
    expect(net.lastText()).toContain("2 files");
  });

  it("a download job still runs exactly as before while the separator is configured", async () => {
    const { fileResponse, pdfBytes } = await import("./helpers");
    net.origin["HEAD files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    net.origin["GET files.example.com/a.pdf"] = fileResponse(pdfBytes(), "application/pdf");
    net.clear();
    await sendUpdate(chatMessage(U, "https://files.example.com/a.pdf"), SEP);
    expect(net.lastText()).toContain("a.pdf");
    expect(await one("SELECT COUNT(*) c FROM download_jobs WHERE delivery_mode='separator'")).toMatchObject({ c: 0 }); // nothing queued until confirm
  });
});
