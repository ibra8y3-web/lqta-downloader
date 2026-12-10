import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(__dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BOT_TOKEN: "123456789:TESTTOKENTESTTOKENTESTTOKENTESTTOKEN12",
            WEBHOOK_SECRET: "whsec-test",
            ADMIN_PASSWORD_HASH: "", // set per test
            ADMIN_TELEGRAM_IDS: "900",
            RETRY_BASE_DELAY_MS: "1000",
          },
        },
      }),
    ],
    test: { setupFiles: ["./tests/setup.ts"], testTimeout: 30000 },
  };
});
