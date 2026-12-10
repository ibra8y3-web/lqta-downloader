import { handleAdmin } from "./admin";
import { handleUpdate } from "./bot";
import { Repo } from "./db";
import { Config, Env, getConfig } from "./env";
import { redact } from "./errors";
import { handleJobFetch, handleProcessorCallback, sweepJobs } from "./jobs";
import { timingSafeEqual } from "./security";
import { engineAdapter } from "./adapters/engine";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const cfg = getConfig(env);
    const url = new URL(request.url);
    try {
      if (url.pathname === "/health") {
        const processor = cfg.processorUrl ? "configured" : "absent";
        if (url.searchParams.get("deep") !== "1") return Response.json({ ok: true, processor });
        // deep=1 asks the engine itself, so one curl proves the whole chain
        return Response.json({ ok: true, processor, engine: await engineAdapter.healthCheck({ cfg, env }) });
      }
      if (url.pathname === "/webhook" && request.method === "POST") return await webhook(request, env, cfg, ctx);
      if (url.pathname === "/internal/job-result" && request.method === "POST") return await handleProcessorCallback(request, env, cfg);
      if (url.pathname.startsWith("/internal/job/") && request.method === "GET") return await handleJobFetch(request, env, cfg);
      if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return await handleAdmin(request, env, cfg);
      return new Response("LQTA", { status: 200 });
    } catch (e) {
      console.log("request failed:", redact(String((e as Error)?.stack ?? e)));
      return new Response("error", { status: 500 });
    }
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const cfg = getConfig(env);
    const repo = new Repo(env.DB);
    ctx.waitUntil((async () => {
      await sweepJobs(env, cfg, (p) => ctx.waitUntil(p.catch((e) => console.log("job error:", redact(String(e))))));
      await repo.setState("last_sweep", String(Date.now()));
      if (new Date().getUTCMinutes() === 0) await repo.cleanup(cfg);
    })());
  },
};

async function webhook(request: Request, env: Env, cfg: Config, ctx: ExecutionContext): Promise<Response> {
  const secret = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!env.WEBHOOK_SECRET || !timingSafeEqual(secret, env.WEBHOOK_SECRET)) return new Response("forbidden", { status: 403 });
  let update: unknown;
  try { update = await request.json(); } catch { return new Response("bad request", { status: 400 }); }
  const repo = new Repo(env.DB);
  // Answer Telegram quickly; the work continues after the response.
  ctx.waitUntil(handleUpdate(update, env, cfg, repo, (p) => ctx.waitUntil(p.catch((e) => console.log("job error:", redact(String(e)))))).catch((e) => console.log("update error:", redact(String(e)))));
  return new Response("ok");
}
