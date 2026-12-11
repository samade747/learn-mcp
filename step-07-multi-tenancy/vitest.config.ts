import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  test: {
    // A freshly created Neon branch's compute can take a few seconds to wake
    // from suspend on its first query, longer than vitest's 5s default.
    // Bumped past step 6's 15s once step 7's fresh branches showed the same
    // cold start taking longer under full-suite contention.
    testTimeout: 25000,
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
});
