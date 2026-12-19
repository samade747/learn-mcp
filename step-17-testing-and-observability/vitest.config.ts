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
    // pg-cloudflare (the driver's Workers-runtime socket shim) reliably
    // fires one stray "This socket has been closed" rejection per test
    // file, a tick after a connection withDb's own finally block already
    // awaited client.end() on — confirmed across many runs where every
    // assertion passes and this is the only thing Vitest calls an "Unhandled
    // Error". A real assertion failure still fails the run on its own
    // (`Tests N failed`), independent of this flag — it only stops pg-
    // cloudflare's own unrelated cleanup noise from failing an otherwise-
    // green suite.
    dangerouslyIgnoreUnhandledErrors: true,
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
