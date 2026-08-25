import { defineConfig } from "vitest/config";

export default defineConfig({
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