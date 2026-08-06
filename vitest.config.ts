import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "worker/**/*.test.ts",
      "src/lib/**/*.test.ts",
      "cli/**/*.test.ts",
    ],
  },
});