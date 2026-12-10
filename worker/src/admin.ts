import { Repo } from "./db";
import { Config, Env } from "./env";
import { humanSize } from "./format";
import { escapeHtml } from "./telegram";
import { sha256Hex, timingSafeEqual } from "./security";

const CSS = `body{margin:0;font:15px system-ui,sans-serif;background:#0b1630;color:#e6f1ff}header{background:#08112a;padding:14px 24px;border-bottom:2px solid #22c7f0;display:flex;gap:24px;align-items:center}
header b{color:#22c7f0;font-size:18px}a{color:#22c7f0;text-decoration:none}main{padding:24px;max-width:1100px;margin:auto}table{width:100%;border-collapse:collapse;margin:12px 0}
th,td{text-align:start;padding:8px 10px;border-bottom:1px solid #1d2b50;font-size:13px}th{color:#8fa6d0}.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:12px}
.card{background:#10204a;border-radius:10px;padding:14px}.card span{display:block;color:#8fa6d0;font-size:12px}.card b{font-size:22px}button{background:#22c7f0;color:#08112a;border:0;border-radius:6px;padding:5px 10px;cursor:pointer}
.bad{color:#ff7b7b}.ok{color:#5be3a1}`;

function page(title: string, body: string): Response {
  const html = `<!doctype html><html dir="rtl" lang="ar"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · LQTA</title><style>${CSS}</style>
<header><b>LQTA · لُقطة</b><a href="/admin">Dashboard</a><a href="/admin/users">Users</a><a href="/admin/jobs">Jobs</a><a href="/admin/sources">Sources</a><a href="/admin/audit">Audit</a></header><main>${body}</main></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" } });
}

/** HTTP Basic auth against ADMIN_USERNAME and the SHA-256 hex digest in ADMIN_PASSWORD_HASH. Closed when not configured. */
async function authorised(request: Request, env: Env): Promise<boolean> {
  if (!env.ADMIN_PASSWORD_HASH) return false;
  const h = request.headers.get("authorization") ?? "";
  if (!h.startsWith("Basic ")) return false;
  let user = "", pass = "";
  try { [user, pass] = atob(h.slice(6)).split(/:(.*)/s).slice(0, 2) as [string, string]; } catch { return false; }
  const okUser = timingSafeEqual(user, env.ADMIN_USERNAME || "admin");
  const okPass = timingSafeEqual(await sha256Hex(new TextEncoder().encode(pass ?? "")), env.ADMIN_PASSWORD_HASH.toLowerCase());
  return okUser && okPass;
}

const fmt = (ms: number | null) => (ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 19) : "");

export async function handleAdmin(request: Request, env: Env, cfg: Config): Promise<Response> {
  if (!(await authorised(request, env))) {
    return new Response("Unauthorized", { status: 401, headers: { "www-authenticate": 'Basic realm="LQTA admin", charset="UTF-8"' } });
  }
  const url = new URL(request.url);
  const repo = new Repo(env.DB);
  const path = url.pathname.replace(/\/$/, "");

  if (request.method === "POST") {
    const origin = request.headers.get("origin");
    if (!origin || new URL(origin).host !== url.host) return new Response("bad origin", { status: 403 }); // CSRF: Basic auth is sent cross-site, Origin is not forgeable
    const form = await request.formData();
    if (path === "/admin/sources") {
      const name = String(form.get("name") ?? ""), enable = form.get("enabled") === "1";
      if (await repo.setSourceEnabled(name, enable)) await repo.audit(null, enable ? "source_enable" : "source_disable", "source", name, { via: "web" });
      return Response.redirect(`${url.origin}/admin/sources`, 303);
    }
    if (path === "/admin/users") {
      const id = Number(form.get("id")), status = form.get("status") === "suspended" ? "suspended" : "active";
      if (Number.isInteger(id) && (await repo.userById(id))) { await repo.setAccountStatus(id, status); await repo.audit(null, `user_${status}`, "user", id, { via: "web" }); }
      return Response.redirect(`${url.origin}/admin/users`, 303);
    }
    if (path === "/admin/maintenance") {
      const on = form.get("on") === "1" ? "on" : "off";
      await repo.setState("maintenance", on); await repo.audit(null, `maintenance_${on}`, undefined, undefined, { via: "web" });
      return Response.redirect(`${url.origin}/admin`, 303);
    }
    return new Response("not found", { status: 404 });
  }

  if (path === "" || path === "/admin") {
    const s = await repo.stats();
    const maint = (await repo.getState("maintenance")) === "on";
    const last = await repo.getState("last_sweep");
    const card = (k: string, v: string | number) => `<div class="card"><span>${k}</span><b>${v}</b></div>`;
    return page("Dashboard", `<h2>Live stats</h2><div class="cards">${card("Users", s.users)}${card("Active users (24h)", s.activeUsers24h)}${card("Jobs", s.jobsTotal)}
${card("Completed", s.jobsCompleted)}${card("Failed", s.jobsFailed)}${card("Active now", s.jobsActive)}${card("Files in libraries", s.files)}${card("Library size (on Telegram)", humanSize(s.fileBytes))}</div>
<h2>Services</h2><table><tr><td>Worker + D1</td><td class="ok">running</td></tr><tr><td>Last cron sweep</td><td>${last ? fmt(Number(last)) : "never"}</td></tr>
<tr><td>Processor</td><td>${cfg.processorUrl ? escapeHtml(cfg.processorUrl) : "not configured"}</td></tr>
<tr><td>Maintenance mode</td><td>${maint ? '<b class="bad">ON</b>' : "off"}
<form method="post" action="/admin/maintenance" style="display:inline"><input type="hidden" name="on" value="${maint ? 0 : 1}"><button>${maint ? "Turn off" : "Turn on"}</button></form></td></tr></table>`);
  }
  if (path === "/admin/users") {
    const us = await repo.recentUsers(100);
    return page("Users", `<h2>Users</h2><table><tr><th>ID</th><th>Telegram</th><th>Name</th><th>Role</th><th>Status</th><th>Joined</th><th></th></tr>${us.map((u) =>
      `<tr><td>${u.id}</td><td>${u.telegram_id}</td><td>${escapeHtml(u.username ?? u.first_name ?? "")}</td><td>${u.role}</td><td class="${u.account_status === "active" ? "ok" : "bad"}">${u.account_status}</td><td>${fmt(u.created_at)}</td>
<td><form method="post" action="/admin/users"><input type="hidden" name="id" value="${u.id}"><input type="hidden" name="status" value="${u.account_status === "active" ? "suspended" : "active"}"><button>${u.account_status === "active" ? "Suspend" : "Reactivate"}</button></form></td></tr>`).join("")}</table>`);
  }
  if (path === "/admin/jobs") {
    const st = url.searchParams.get("status") ?? undefined;
    const js = await repo.recentJobs(100, st && /^[a-z]+$/.test(st) ? st : undefined);
    return page("Jobs", `<h2>Jobs ${st ? `(${escapeHtml(st)})` : ""}</h2><p><a href="/admin/jobs">all</a> · <a href="/admin/jobs?status=failed">failed</a> · <a href="/admin/jobs?status=downloading">downloading</a> · <a href="/admin/jobs?status=queued">queued</a></p>
<table><tr><th>ID</th><th>User</th><th>File</th><th>Mode</th><th>Status</th><th>Size</th><th>Error</th><th>Created</th></tr>${js.map((j) =>
      `<tr><td>${j.id.slice(0, 8)}</td><td>${j.user_id}</td><td>${escapeHtml((j.content_title ?? "").slice(0, 60))}</td><td>${escapeHtml(j.delivery_mode ?? "")}</td><td>${j.status}</td><td>${humanSize(j.total_bytes)}</td><td class="bad">${escapeHtml(j.error_code ?? "")}</td><td>${fmt(j.created_at)}</td></tr>`).join("")}</table>`);
  }
  if (path === "/admin/sources") {
    const ss = await repo.listSources();
    return page("Sources", `<h2>Sources</h2><table><tr><th>Name</th><th>Adapter</th><th>Enabled</th><th>Last used</th><th></th></tr>${ss.map((s: any) =>
      `<tr><td>${escapeHtml(s.name)}</td><td>${escapeHtml(s.adapter_name)}</td><td>${s.enabled ? '<span class="ok">yes</span>' : '<span class="bad">no</span>'}</td><td>${fmt(s.last_checked_at)}</td>
<td><form method="post" action="/admin/sources"><input type="hidden" name="name" value="${escapeHtml(s.name)}"><input type="hidden" name="enabled" value="${s.enabled ? 0 : 1}"><button>${s.enabled ? "Disable" : "Enable"}</button></form></td></tr>`).join("")}</table>`);
  }
  if (path === "/admin/audit") {
    const rows = await repo.recentAudit(100);
    return page("Audit", `<h2>Audit log</h2><table><tr><th>Time</th><th>Admin</th><th>Action</th><th>Target</th></tr>${rows.map((r: any) =>
      `<tr><td>${fmt(r.created_at)}</td><td>${r.administrator_id ?? "web"}</td><td>${escapeHtml(r.action)}</td><td>${escapeHtml(`${r.target_type ?? ""} ${r.target_id ?? ""}`)}</td></tr>`).join("")}</table>`);
  }
  return new Response("not found", { status: 404 });
}
