import { beforeEach, describe, expect, it, vi } from "vitest";
import { DB, FakeNet, chatMessage, one, onboard, request, resetDb, sendUpdate } from "./helpers";

const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
let E: any, auth: Record<string, string>;

beforeEach(async () => {
  vi.unstubAllGlobals(); new FakeNet().install(); await resetDb();
  E = { ADMIN_PASSWORD_HASH: await sha("s3cret"), ADMIN_USERNAME: "boss" };
  auth = { authorization: "Basic " + btoa("boss:s3cret") };
  await onboard(111, E);
});

describe("admin web page", () => {
  it("is closed without credentials or with wrong ones, and when no password is configured", async () => {
    expect((await request("/admin", {}, E)).status).toBe(401);
    expect((await request("/admin", { headers: { authorization: "Basic " + btoa("boss:nope") } }, E)).status).toBe(401);
    expect((await request("/admin", { headers: { authorization: "Basic " + btoa("x:s3cret") } }, E)).status).toBe(401);
    expect((await request("/admin", { headers: auth }, { ADMIN_PASSWORD_HASH: "" } as any)).status).toBe(401);
  });
  it("shows real numbers from D1", async () => {
    const r = await request("/admin", { headers: auth }, E);
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain("Live stats"); expect(html).toMatch(/Users<\/span><b>1<\/b>/);
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    for (const p of ["users", "jobs", "sources", "audit"]) expect((await request(`/admin/${p}`, { headers: auth }, E)).status).toBe(200);
  });
  it("escapes user-controlled text", async () => {
    await sendUpdate({ update_id: 9, message: { message_id: 1, from: { id: 5, is_bot: false, first_name: "<script>alert(1)</script>" }, chat: { id: 5, type: "private" }, text: "/start" } }, E);
    const html = await (await request("/admin/users", { headers: auth }, E)).text();
    expect(html).not.toContain("<script>alert"); expect(html).toContain("&lt;script&gt;");
  });
  it("POST needs a same-origin Origin header (CSRF) and then suspends the user, who is blocked", async () => {
    const u = await one("SELECT id FROM users WHERE telegram_id=111");
    const form = () => { const f = new FormData(); f.set("id", String(u.id)); f.set("status", "suspended"); return f; };
    expect((await request("/admin/users", { method: "POST", headers: auth, body: form() }, E)).status).toBe(403);
    expect((await request("/admin/users", { method: "POST", headers: { ...auth, origin: "https://evil.example" }, body: form() }, E)).status).toBe(403);
    expect((await one("SELECT account_status s FROM users WHERE id=?", u.id)).s).toBe("active");
    const ok = await request("/admin/users", { method: "POST", headers: { ...auth, origin: "https://lqta.test" }, body: form(), redirect: "manual" }, E);
    expect(ok.status).toBe(303);
    expect((await one("SELECT account_status s FROM users WHERE id=?", u.id)).s).toBe("suspended");
    const net = new FakeNet(); net.install();
    await sendUpdate(chatMessage(111, "/help"), E);
    expect(net.lastText()).toContain("suspended");
    expect(await one("SELECT action FROM audit_logs ORDER BY id DESC LIMIT 1")).toMatchObject({ action: "user_suspended" });
  });
  it("source toggle takes effect without redeploying", async () => {
    const f = new FormData(); f.set("name", "direct_http"); f.set("enabled", "0");
    await request("/admin/sources", { method: "POST", headers: { ...auth, origin: "https://lqta.test" }, body: f }, E);
    expect(await one("SELECT enabled FROM sources WHERE name='direct_http'")).toMatchObject({ enabled: 0 });
  });
});
