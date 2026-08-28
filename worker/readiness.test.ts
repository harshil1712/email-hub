import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { EXPECTED_D1_MIGRATION_ID } from "./readiness";

describe("production readiness migration gate", () => {
  it("tracks the latest numbered D1 migration", () => {
    const ids = readdirSync(new URL("../migrations", import.meta.url))
      .map((name) => /^(\d+)_.*\.sql$/.exec(name)?.[1])
      .filter((value): value is string => value !== undefined)
      .map(Number);
    expect(EXPECTED_D1_MIGRATION_ID).toBe(Math.max(...ids));
  });
});
