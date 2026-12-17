import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: "./wrangler.jsonc" },
    miniflare: {
      bindings: {
        APP_ENV: "test",
        BOOTSTRAP_TOKEN: "test-only-bootstrap-token-change-me"
      }
    }
  })]
});
