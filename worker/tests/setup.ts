import { applyD1Migrations, env } from "cloudflare:test";
import type { D1Migration } from "@cloudflare/vitest-pool-workers";

declare module "cloudflare:test" {
  interface ProvidedEnv { TEST_MIGRATIONS: D1Migration[]; DB: D1Database }
}
await applyD1Migrations((env as any).DB, (env as any).TEST_MIGRATIONS);
