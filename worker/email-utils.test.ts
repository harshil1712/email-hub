import { describe, expect, it } from "vitest";

import { cleanPreview, normalizeSubject, sha256 } from "./email-utils";

describe("email utilities", () => {
  it("normalizes reply prefixes", () => {
    expect(normalizeSubject("Re: Re: Account question")).toBe("Account question");
    expect(normalizeSubject("Fwd: Launch notes")).toBe("Launch notes");
    expect(normalizeSubject("  ")).toBe("No subject");
  });

  it("creates compact previews", () => {
    expect(cleanPreview("Hello\n\n  this is   a message")).toBe("Hello this is a message");
    expect(cleanPreview("x".repeat(220))).toHaveLength(180);
  });

  it("creates stable SHA-256 hashes", async () => {
    const bytes = new TextEncoder().encode("same message");
    expect(await sha256(bytes)).toBe(await sha256(bytes));
    expect(await sha256(bytes)).toHaveLength(64);
  });
});
