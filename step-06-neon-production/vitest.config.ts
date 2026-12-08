import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  test: {
    // A freshly created Neon branch's compute can take a few seconds to wake
    // from suspend on its first query, longer than vitest's 5s default.
    testTimeout: 15000,
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
});
