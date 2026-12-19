import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  test: {
    // A freshly created Neon branch's compute can take a few seconds to wake
    // from suspend on its first query, longer than vitest's 5s default.
    // Bumped past step 6's 15s once step 7's fresh branches showed the same
    // cold start taking longer under full-suite contention.
    testTimeout: 25000,
    // This project's computes auto-suspend immediately when idle
    // (suspend_timeout_seconds: 0), so a cold start can land inside a
    // beforeAll/beforeEach hook's seeding query just as easily as inside a
    // test body — hooks default to vitest's own 10s regardless of
    // testTimeout above, which isn't enough once that happens.
    hookTimeout: 25000,
    setupFiles: ["./test/setup.ts"],
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The AI binding otherwise runs against Cloudflare's real edge even
      // in tests. EMBEDDINGS_MODE=test (scripts/test.mjs) means nothing
      // ever calls it, but this also means a missing/expired Cloudflare
      // login can't break `npm test` or CI.
      remoteBindings: false,
    }),
  ],
});
