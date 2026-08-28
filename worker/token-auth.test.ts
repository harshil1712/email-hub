import { describe, expect, it } from "vitest";

import {
  bytesToBase64Url,
  constantTimeEqual,
  extractBearer,
  generateTokenSecret,
  hashSecret,
  resolveTokenRow,
  secretPrefix,
  TOKEN_PREFIX,
  TOKEN_PREFIX_LENGTH,
  TOKEN_SECRET_BYTES,
  mailboxBoundaryConditions,
  productDomainBoundaryConditions,
  tokenBoundaryConditions,
  tokenBoundaryIsConsistent,
  type AuthContext,
} from "./token-auth";

describe("generateTokenSecret", () => {
  it("produces a high-entropy eh_ token of the expected length", () => {
    const secret = generateTokenSecret();
    expect(secret.startsWith(TOKEN_PREFIX)).toBe(true);
    // 2 prefix chars + 24 bytes base64url (no padding) = 2 + 32 = 34 chars.
    const encoded = secret.slice(TOKEN_PREFIX.length);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(encoded.length).toBe(Math.ceil((TOKEN_SECRET_BYTES * 4) / 3));
    expect(generateTokenSecret()).not.toBe(generateTokenSecret());
  });

  it("secretPrefix returns the first 12 chars (non-secret hint)", () => {
    const secret = generateTokenSecret();
    expect(secretPrefix(secret)).toBe(secret.slice(0, TOKEN_PREFIX_LENGTH));
    expect(secretPrefix(secret).length).toBe(TOKEN_PREFIX_LENGTH);
  });
});

describe("bytesToBase64Url", () => {
  it("is URL-safe and unpadded", () => {
    expect(bytesToBase64Url(new Uint8Array([0xfb, 0xff, 0xff]))).toBe("-___");
    expect(bytesToBase64Url(new Uint8Array([0x00, 0x00]))).toBe("AAA");
  });
});

describe("constantTimeEqual", () => {
  it("returns true for equal strings and false for any difference", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "ab")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);
    expect(constantTimeEqual("x", "y")).toBe(false);
  });
});

describe("extractBearer", () => {
  it("parses a Bearer token and ignores others", () => {
    expect(extractBearer("Bearer eh_abc123")).toBe("eh_abc123");
    expect(extractBearer("bearer eh_abc123")).toBe("eh_abc123");
    expect(extractBearer("Basic abc")).toBeNull();
    expect(extractBearer(null)).toBeNull();
    expect(extractBearer("")).toBeNull();
  });
});

describe("resolveTokenRow", () => {
  const row = {
    tokenHash: "",
    status: "active",
    expiresAt: null as Date | null,
    actorSubject: "ci-bot",
    actorEmail: "ci@example.com",
    scopesJson: '["threads:read","send:approve"]',
    productDomainId: "support",
    mailboxId: null,
    boundaryScope: "product_domain",
  };

  it("rejects a row with a mismatched hash (invalid token)", async () => {
    const secret = generateTokenSecret();
    row.tokenHash = await hashSecret(secret);
    // Present a different secret -> hash mismatch.
    const other = generateTokenSecret();
    const outcome = await resolveTokenRow(row, other, 1_000_000);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure).toBe("invalid-token");
  });

  it("accepts a matching hash and derives actor/scopes/boundary from D1 only", async () => {
    const secret = generateTokenSecret();
    const activeRow = { ...row, tokenHash: await hashSecret(secret) };
    const outcome = await resolveTokenRow(activeRow, secret, 1_000_000);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.auth.kind).toBe("token");
      expect(outcome.auth.identity).toEqual({ subject: "ci-bot", email: "ci@example.com" });
      expect(outcome.auth.scopes).toEqual(["threads:read", "send:approve"]);
      expect(outcome.auth.boundary).toEqual({ productDomainId: "support", mailboxId: null });
    }
  });

  it("rejects a revoked token even with a matching hash", async () => {
    const secret = generateTokenSecret();
    const outcome = await resolveTokenRow(
      { ...row, tokenHash: await hashSecret(secret), status: "revoked" },
      secret,
      1_000_000,
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure).toBe("revoked");
  });

  it("rejects an expired token even with a matching hash", async () => {
    const secret = generateTokenSecret();
    const outcome = await resolveTokenRow(
      {
        ...row,
        tokenHash: await hashSecret(secret),
        expiresAt: new Date(1_000_000 * 1000),
      },
      secret,
      1_000_000,
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure).toBe("expired");
  });

  it("rejects a scoped token whose referenced boundary was deleted", async () => {
    const secret = generateTokenSecret();
    const outcome = await resolveTokenRow(
      {
        ...row,
        tokenHash: await hashSecret(secret),
        productDomainId: null,
        mailboxId: null,
      },
      secret,
      1_000_000,
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure).toBe("invalid-token");
  });

  it("accepts null boundary IDs only for an explicitly global token", () => {
    expect(tokenBoundaryIsConsistent("global", { productDomainId: null, mailboxId: null })).toBe(true);
    expect(tokenBoundaryIsConsistent("product_domain", { productDomainId: null, mailboxId: null })).toBe(false);
    expect(tokenBoundaryIsConsistent("mailbox", { productDomainId: null, mailboxId: null })).toBe(false);
  });

  it("rejects a missing row", async () => {
    const outcome = await resolveTokenRow(null, "eh_whatever", 1_000_000);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure).toBe("invalid-token");
  });
});

describe("boundary condition builders", () => {
  const accessAuth: AuthContext = {
    identity: { subject: "user", email: "user@example.com" },
    kind: "access",
    scopes: [],
    boundary: { productDomainId: null, mailboxId: null },
    expiresAt: null,
  };
  const tokenAuth: AuthContext = {
    identity: { subject: "bot", email: "bot@example.com" },
    kind: "token",
    scopes: ["threads:read"],
    boundary: { productDomainId: "support", mailboxId: "support@example.com" },
    expiresAt: null,
  };

  it("access identities add no boundary conditions", () => {
    expect(tokenBoundaryConditions(accessAuth)).toHaveLength(0);
    expect(mailboxBoundaryConditions(accessAuth)).toHaveLength(0);
    expect(productDomainBoundaryConditions(accessAuth)).toHaveLength(0);
  });

  it("a token with a Product/Domain + mailbox boundary adds conditions to every query kind", () => {
    expect(tokenBoundaryConditions(tokenAuth).length).toBeGreaterThanOrEqual(2);
    expect(mailboxBoundaryConditions(tokenAuth).length).toBeGreaterThanOrEqual(2);
    expect(productDomainBoundaryConditions(tokenAuth).length).toBe(1);
  });

  it("a Product/Domain-only token adds a domain condition but no mailbox condition", () => {
    const domainOnly: AuthContext = {
      ...tokenAuth,
      boundary: { productDomainId: "support", mailboxId: null },
    };
    expect(tokenBoundaryConditions(domainOnly).length).toBe(1);
    expect(mailboxBoundaryConditions(domainOnly).length).toBe(1);
    expect(productDomainBoundaryConditions(domainOnly).length).toBe(1);
  });
});