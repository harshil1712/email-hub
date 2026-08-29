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
    ],
  },
  test: {
    environment: "node",
    include: [
      "worker/**/*.test.ts",
      "src/lib/**/*.test.ts",
      "src/components/**/*.{test,spec}.{ts,tsx}",
      "cli/**/*.test.ts",
    ],
  },
});