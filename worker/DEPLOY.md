# Deploying the LQTA Worker

The Worker is `lqta` on the Cloudflare account `49ba8ee6479435d6fa3f7afb79ccdd9b`, at https://lqta.ly5301679.workers.dev.

1. `npm install` (once), then `npx tsc --noEmit` and `npx vitest run`. Both must be clean.
2. A Cloudflare API token with **Workers Scripts: Edit** and **D1: Edit** on that account, exported as
   `CLOUDFLARE_API_TOKEN`, plus `CLOUDFLARE_ACCOUNT_ID`.
3. **Read the live settings first.** `GET /accounts/<id>/workers/scripts/lqta/settings` returns every binding:
   `plain_text` vars carry their value in the `text` field, secrets show only their name, and the D1 binding carries
   `database_id`. `wrangler.jsonc` in this repo is a copy of that state; if it drifts, the deploy wipes the vars the
   dashboard set. Rebuild it from the live settings before deploying, never from memory.
4. `npx wrangler deploy`. Secrets (`BOT_TOKEN`, `PROCESSOR_KEY`, `WEBHOOK_SECRET`, `ADMIN_PASSWORD_HASH`) survive a
   deploy untouched.
5. Verify: `/health` 200, `/admin` 401, `/internal/job/<id>` 403 unsigned, `/webhook` 403 unsigned.

## The Actions path

`ACTIONS_ENABLED` is the switch. While it is anything but `"true"` the Worker behaves exactly as before and every
download goes to the Render processor. When it is `"true"`, a processor-mode job dispatches to GitHub Actions first
(job id only, never the body), the runner fetches the body from `GET /internal/job/<id>` signed with
`PROCESSOR_KEY`, and the runner posts the same signed callback the processor posts. If the dispatch fails, or the
runner never reports a start before the lease expires (`LEASE_MS`, 60 s), the sweep re-queues the job and attempt 2
goes to the Render processor.

`ACTIONS_TOKEN` must be a fine-grained PAT that can reach the runner repository: **Actions: read and write** on that
repository only. Note the repository `ibra8y3-web/lqta-downloader` is owned by a *user* account, so the token has to
be created while signed in as that account; a token under any other account cannot be scoped to it.
