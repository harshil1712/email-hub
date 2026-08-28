import { describe, expect, it } from "vitest";

import { fixedWindowStart, rateLimitAllows } from "./rate-limit";

describe("fixed-window rate limiting", () => {
  it("places timestamps into deterministic windows", () => {
    expect(fixedWindowStart(0, 60)).toBe(0);
    expect(fixedWindowStart(59, 60)).toBe(0);
    expect(fixedWindowStart(60, 60)).toBe(60);
    expect(fixedWindowStart(319, 300)).toBe(300);
  });

  it("allows requests below the cap and rejects at the cap", () => {
    expect(rateLimitAllows(0, 10)).toBe(true);
    expect(rateLimitAllows(9, 10)).toBe(true);
    expect(rateLimitAllows(10, 10)).toBe(false);
    expect(rateLimitAllows(11, 10)).toBe(false);
  });

  it("fails closed for invalid counters or limits", () => {
    expect(rateLimitAllows(-1, 10)).toBe(false);
    expect(rateLimitAllows(0, 0)).toBe(false);
    expect(() => fixedWindowStart(100, 0)).toThrow(/invalid/i);
  });
});
