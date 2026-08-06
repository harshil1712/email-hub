import { describe, expect, it } from "vitest";

import type { AuthContext } from "./token-auth";
import type { ApiScope } from "../src/lib/token";
import {
  canAssignMailboxDomain,
  canCreateDomain,
  canCreateMailbox,
  canManageDomain,
  canManageMailbox,
} from "./admin-boundary";

function access(): AuthContext {
  return {
    identity: { subject: "operator", email: "op@example.com" },
    kind: "access",
    scopes: [] as ApiScope[],
    boundary: { productDomainId: null, mailboxId: null },
    expiresAt: null,
  };
}

function globalToken(): AuthContext {
  return {
    identity: { subject: "bot", email: "bot@example.com" },
    kind: "token",
    scopes: ["config:manage"] as ApiScope[],
    boundary: { productDomainId: null, mailboxId: null },
    expiresAt: null,
  };
}

function domainToken(domain: string): AuthContext {
  return {
    identity: { subject: "bot", email: "bot@example.com" },
    kind: "token",
    scopes: ["config:manage"] as ApiScope[],
    boundary: { productDomainId: domain, mailboxId: null },
    expiresAt: null,
  };
}

function mailboxToken(domain: string | null, mailbox: string): AuthContext {
  return {
    identity: { subject: "bot", email: "bot@example.com" },
    kind: "token",
    scopes: ["config:manage"] as ApiScope[],
    boundary: { productDomainId: domain, mailboxId: mailbox },
    expiresAt: null,
  };
}

describe("canManageDomain", () => {
  it("Access may manage any domain", () => {
    expect(canManageDomain(access(), "support")).toBe(true);
  });
  it("a global token may manage any domain", () => {
    expect(canManageDomain(globalToken(), "support")).toBe(true);
  });
  it("a domain-scoped token may manage only its own domain", () => {
    expect(canManageDomain(domainToken("support"), "support")).toBe(true);
    expect(canManageDomain(domainToken("support"), "hello")).toBe(false);
  });
  it("a mailbox-scoped token has no domain-management grant", () => {
    expect(canManageDomain(mailboxToken("support", "support@example.com"), "support")).toBe(false);
    expect(canManageDomain(mailboxToken(null, "support@example.com"), "support")).toBe(false);
  });
});

describe("canCreateDomain", () => {
  it("only Access or a workspace-global token may create a NEW Product/Domain", () => {
    expect(canCreateDomain(access())).toBe(true);
    expect(canCreateDomain(globalToken())).toBe(true);
  });
  it("a bounded token cannot create a Product/Domain", () => {
    expect(canCreateDomain(domainToken("support"))).toBe(false);
    expect(canCreateDomain(mailboxToken(null, "support@example.com"))).toBe(false);
  });
});

describe("canCreateMailbox", () => {
  it("Access may create a mailbox in any domain", () => {
    expect(canCreateMailbox(access(), "support")).toBe(true);
  });
  it("a global token may create a mailbox in any domain but not with a null domain", () => {
    expect(canCreateMailbox(globalToken(), "support")).toBe(true);
    expect(canCreateMailbox(globalToken(), null)).toBe(false);
  });
  it("a domain-scoped token may create a mailbox only within its own domain", () => {
    expect(canCreateMailbox(domainToken("support"), "support")).toBe(true);
    expect(canCreateMailbox(domainToken("support"), "hello")).toBe(false);
  });
  it("a mailbox-scoped token may never create a mailbox", () => {
    expect(canCreateMailbox(mailboxToken(null, "support@example.com"), "support")).toBe(false);
    expect(canCreateMailbox(mailboxToken("support", "support@example.com"), "support")).toBe(false);
  });
});

describe("canManageMailbox", () => {
  it("Access may manage any mailbox", () => {
    expect(canManageMailbox(access(), { id: "m", productDomainId: "support" })).toBe(true);
  });
  it("a domain-scoped token manages only mailboxes in its domain", () => {
    expect(canManageMailbox(domainToken("support"), { id: "m", productDomainId: "support" })).toBe(true);
    expect(canManageMailbox(domainToken("support"), { id: "m", productDomainId: "hello" })).toBe(false);
  });
  it("a mailbox-scoped token manages only its own mailbox", () => {
    expect(canManageMailbox(mailboxToken(null, "mb-1"), { id: "mb-1", productDomainId: "support" })).toBe(true);
    expect(canManageMailbox(mailboxToken(null, "mb-1"), { id: "mb-2", productDomainId: "support" })).toBe(false);
  });
});

describe("canAssignMailboxDomain", () => {
  it("Access may reassign a mailbox to any domain", () => {
    expect(canAssignMailboxDomain(access(), "support")).toBe(true);
  });
  it("a domain-scoped token may reassign only within its own domain", () => {
    expect(canAssignMailboxDomain(domainToken("support"), "support")).toBe(true);
    expect(canAssignMailboxDomain(domainToken("support"), "hello")).toBe(false);
  });
  it("a mailbox-scoped token may never reassign a mailbox", () => {
    expect(canAssignMailboxDomain(mailboxToken(null, "mb-1"), "support")).toBe(false);
  });
});