import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      {
        find: "@cloudflare/codemode/ai",
        replacement: new URL("./worker/test-codemode-ai.ts", import.meta.url).pathname,
      },
      {
        find: "@cloudflare/codemode",
        replacement: new URL("./worker/test-codemode.ts", import.meta.url).pathname,
      },
      {
        find: "cloudflare:workers",
        replacement: new URL("./worker/test-cloudflare-workers.ts", import.meta.url).pathname,
      },
    ],
  },
  test: {
    environment: "node",
    setupFiles: ["./worker/test-setup.ts"],
    server: {
      deps: {
        inline: ["@cloudflare/workers-oauth-provider"],
      },
    },
    include: [
      "worker/**/*.test.ts",
      "src/lib/**/*.test.ts",
      "src/components/**/*.{test,spec}.{ts,tsx}",
      "cli/**/*.test.ts",
    ],
  },
});