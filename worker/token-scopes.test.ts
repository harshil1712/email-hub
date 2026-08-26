import { describe, expect, it } from "vitest";

import {
  API_SCOPES,
  type ApiScope,
  type AuthBoundary,
} from "../src/lib/token";
import {
  boundaryAllowsDomain,
  boundaryAllowsMailbox,
  boundaryIsSubset,
  childGrantIsAllowed,
  clampChildExpiry,
  grantHasScope,
  isKnownScope,
  parseScopes,
  resolveChildBoundary,
  ROUTE_SCOPES,
  routeScope,
  scopesAreSubset,
  serializeScopes,
  tokenIsUsable,
} from "./token-scopes";

const accessGrant = {
  kind: "access" as const,
  scopes: [] as ApiScope[],
  boundary: { productDomainId: null, mailboxId: null },
};
const tokenGrant = (scopes: ApiScope[]) => ({ kind: "token" as const, scopes });

describe("isKnownScope / parseScopes / serializeScopes", () => {
  it("accepts every declared scope and rejects unknown strings", () => {
    for (const scope of API_SCOPES) expect(isKnownScope(scope)).toBe(true);
    expect(isKnownScope("bcc:read")).toBe(true);
    expect(isKnownScope("superpowers")).toBe(false);
  });

  it("parses a JSON array and filters out unknown scopes", () => {
    expect(parseScopes('["threads:read","tokens:manage"]')).toEqual([
      "threads:read",
      "tokens:manage",
    ]);
    expect(parseScopes('["threads:read","bcc:read"]')).toEqual(["threads:read", "bcc:read"]);
    expect(parseScopes('["threads:read","not-a-scope"]')).toEqual(["threads:read"]);
    expect(parseScopes("not json")).toEqual([]);
    expect(parseScopes('"scalar"')).toEqual([]);
    expect(parseScopes(null)).toEqual([]);
  });

  it("serializes a deduplicated set", () => {
    expect(serializeScopes(["threads:read", "threads:read"])).toBe('["threads:read"]');
  });
});

describe("grantHasScope", () => {
  it("access identities implicitly hold every scope", () => {
    expect(grantHasScope(accessGrant, "send:approve")).toBe(true);
    expect(grantHasScope(accessGrant, "config:manage")).toBe(true);
  });

  it("tokens hold only their granted scopes", () => {
    expect(grantHasScope(tokenGrant(["threads:read"]), "threads:read")).toBe(true);
    expect(grantHasScope(tokenGrant(["threads:read"]), "send:approve")).toBe(false);
  });

  it("bcc:read is granted to access identities and only to tokens with the explicit scope", () => {
    expect(grantHasScope(accessGrant, "bcc:read")).toBe(true);
    expect(grantHasScope(tokenGrant(["threads:read"]), "bcc:read")).toBe(false);
    expect(grantHasScope(tokenGrant(["threads:read", "bcc:read"]), "bcc:read")).toBe(true);
  });
});

describe("boundaryAllowsMailbox", () => {
  const globalBoundary: AuthBoundary = { productDomainId: null, mailboxId: null };
  const supportBoundary: AuthBoundary = { productDomainId: "support", mailboxId: null };
  const supportMailboxBoundary: AuthBoundary = { productDomainId: "support", mailboxId: "support@example.com" };

  it("a global boundary allows any mailbox", () => {
    expect(boundaryAllowsMailbox(globalBoundary, { id: "hello@example.com", productDomainId: "hello" })).toBe(true);
  });

  it("a Product/Domain boundary allows only mailboxes in that domain", () => {
    expect(boundaryAllowsMailbox(supportBoundary, { id: "support@example.com", productDomainId: "support" })).toBe(true);
    expect(boundaryAllowsMailbox(supportBoundary, { id: "hello@example.com", productDomainId: "hello" })).toBe(false);
  });

  it("a mailbox boundary allows only that mailbox", () => {
    expect(boundaryAllowsMailbox(supportMailboxBoundary, { id: "support@example.com", productDomainId: "support" })).toBe(true);
    expect(boundaryAllowsMailbox(supportMailboxBoundary, { id: "other@example.com", productDomainId: "support" })).toBe(false);
  });
});

describe("scopesAreSubset / boundaryIsSubset / childGrantIsAllowed", () => {
  it("rejects a child that adds a scope the parent lacks", () => {
    expect(scopesAreSubset(["threads:read", "send:approve"], ["threads:read"])).toBe(false);
    expect(scopesAreSubset(["threads:read"], ["threads:read", "send:approve"])).toBe(true);
  });

  it("a global parent permits any narrower child boundary", () => {
    const parent: AuthBoundary = { productDomainId: null, mailboxId: null };
    expect(boundaryIsSubset({ productDomainId: "support", mailboxId: null }, parent)).toBe(true);
    expect(boundaryIsSubset({ productDomainId: null, mailboxId: null }, parent)).toBe(true);
  });

  it("a Product/Domain parent forbids a global child, a foreign-domain child, and a foreign mailbox", () => {
    const parent: AuthBoundary = { productDomainId: "support", mailboxId: null };
    // Equal domain is allowed.
    expect(boundaryIsSubset({ productDomainId: "support", mailboxId: null }, parent)).toBe(true);
    // Narrowing to a mailbox within the same domain is allowed (the create route
    // separately validates the mailbox actually belongs to the domain).
    expect(boundaryIsSubset({ productDomainId: "support", mailboxId: "support@example.com" }, parent)).toBe(true);
    // A different domain is rejected.
    expect(boundaryIsSubset({ productDomainId: "hello", mailboxId: null }, parent)).toBe(false);
    // domain -> foreign mailbox (a mailbox claimed under another domain) is
    // rejected at the shape level; the create route additionally verifies a
    // named mailbox actually belongs to the (inherited) domain via D1.
    expect(boundaryIsSubset({ productDomainId: "hello", mailboxId: "hello@example.com" }, parent)).toBe(false);
    // domain -> global (null domain) is rejected: it would broaden to the whole
    // workspace.
    expect(boundaryIsSubset({ productDomainId: null, mailboxId: null }, parent)).toBe(false);
    // A domain-scoped parent may not mint a mailbox-only child that drops the
    // domain (would become a different grant).
    expect(boundaryIsSubset({ productDomainId: null, mailboxId: "other@example.com" }, parent)).toBe(false);
  });

  it("a mailbox-scoped parent allows only the SAME mailbox, never global or another mailbox", () => {
    const parent: AuthBoundary = { productDomainId: null, mailboxId: "support@example.com" };
    expect(boundaryIsSubset({ productDomainId: null, mailboxId: "support@example.com" }, parent)).toBe(true);
    // mailbox -> global (null mailbox) would broaden to the whole workspace.
    expect(boundaryIsSubset({ productDomainId: null, mailboxId: null }, parent)).toBe(false);
    // adding a domain, or a different mailbox, is rejected.
    expect(boundaryIsSubset({ productDomainId: "support", mailboxId: null }, parent)).toBe(false);
    expect(boundaryIsSubset({ productDomainId: null, mailboxId: "other@example.com" }, parent)).toBe(false);
  });

  it("a global parent permits any equal-or-narrower child", () => {
    const parent: AuthBoundary = { productDomainId: null, mailboxId: null };
    expect(boundaryIsSubset({ productDomainId: null, mailboxId: null }, parent)).toBe(true);
    expect(boundaryIsSubset({ productDomainId: "support", mailboxId: null }, parent)).toBe(true);
    expect(boundaryIsSubset({ productDomainId: "support", mailboxId: "support@example.com" }, parent)).toBe(true);
  });

  it("resolveChildBoundary inherits omitted fields and keeps explicit ones", () => {
    const domainParent: AuthBoundary = { productDomainId: "support", mailboxId: null };
    const mailboxParent: AuthBoundary = { productDomainId: null, mailboxId: "support@example.com" };
    // Omitted domain inherits the parent's domain.
    expect(resolveChildBoundary(domainParent, {})).toEqual({ productDomainId: "support", mailboxId: null });
    // Omitted mailbox inherits the parent's mailbox.
    expect(resolveChildBoundary(mailboxParent, {})).toEqual({ productDomainId: null, mailboxId: "support@example.com" });
    // Explicit fields are preserved verbatim.
    expect(
      resolveChildBoundary(domainParent, { productDomainId: "support", mailboxId: "support@example.com" }),
    ).toEqual({ productDomainId: "support", mailboxId: "support@example.com" });
  });

  it("no privilege escalation: a token minting a token must keep scope+boundary within its own", () => {
    const parent = {
      kind: "token" as const,
      scopes: ["threads:read", "send:approve"] as ApiScope[],
      boundary: { productDomainId: "support", mailboxId: null },
    };
    // Omitted boundary inherits the parent's domain -> allowed (equal).
    expect(childGrantIsAllowed(parent, ["threads:read"], {})).toBe(true);
    // Explicit same-domain child is allowed.
    expect(
      childGrantIsAllowed(parent, ["threads:read"], { productDomainId: "support", mailboxId: null }),
    ).toBe(true);
    // A token cannot escalate scopes.
    expect(
      childGrantIsAllowed(parent, ["threads:read", "config:manage"], { productDomainId: "support", mailboxId: null }),
    ).toBe(false);
    // domain -> global is rejected.
    expect(
      childGrantIsAllowed(parent, ["threads:read"], { productDomainId: null, mailboxId: null }),
    ).toBe(false);
    // A different domain is rejected.
    expect(
      childGrantIsAllowed(parent, ["threads:read"], { productDomainId: "hello", mailboxId: null }),
    ).toBe(false);
    // A mailbox-scoped parent may mint only the same mailbox; a global child or
    // another mailbox is rejected.
    const mailboxParent = {
      kind: "token" as const,
      scopes: ["threads:read"] as ApiScope[],
      boundary: { productDomainId: null, mailboxId: "support@example.com" },
    };
    expect(childGrantIsAllowed(mailboxParent, ["threads:read"], {})).toBe(true);
    expect(childGrantIsAllowed(mailboxParent, ["threads:read"], { mailboxId: null })).toBe(false);
    expect(childGrantIsAllowed(mailboxParent, ["threads:read"], { mailboxId: "other@example.com" })).toBe(false);
    // Access operators may mint arbitrarily.
    expect(
      childGrantIsAllowed(accessGrant, API_SCOPES.slice(), { productDomainId: null, mailboxId: null }),
    ).toBe(true);
  });

  it("clampChildExpiry never lets a child outlive its parent", () => {
    const now = 1_000_000;
    const ttl = 1000;
    // No parent expiry: child defaults from now.
    expect(clampChildExpiry(null, null, now, ttl)).toBe(now + ttl);
    expect(clampChildExpiry(now + 500, null, now, ttl)).toBe(now + 500);
    // Parent expires before the child default: clamped to parent.
    const parentExpiry = now + 400;
    expect(clampChildExpiry(null, parentExpiry, now, ttl)).toBe(parentExpiry);
    // Child explicitly requests a later expiry than parent: clamped to parent.
    expect(clampChildExpiry(now + 9999, parentExpiry, now, ttl)).toBe(parentExpiry);
    // Child earlier than parent is preserved.
    expect(clampChildExpiry(now + 200, parentExpiry, now, ttl)).toBe(now + 200);
  });

  it("boundaryAllowsDomain confines domain management to the boundary", () => {
    const global = { productDomainId: null, mailboxId: null };
    const domain = { productDomainId: "support", mailboxId: null };
    const mailbox = { productDomainId: null, mailboxId: "support@example.com" };
    expect(boundaryAllowsDomain(global, "support")).toBe(true);
    expect(boundaryAllowsDomain(domain, "support")).toBe(true);
    expect(boundaryAllowsDomain(domain, "hello")).toBe(false);
    // A mailbox-scoped token has no domain-management grant.
    expect(boundaryAllowsDomain(mailbox, "support")).toBe(false);
    expect(boundaryAllowsDomain(global, null)).toBe(false);
  });
});

describe("routeScope", () => {
  it("maps read routes to threads:read", () => {
    expect(routeScope("GET", "/api/threads")).toBe("threads:read");
    expect(routeScope("GET", "/api/threads/:threadId")).toBe("threads:read");
    expect(routeScope("GET", "/api/threads/:threadId/deliveries")).toBe("threads:read");
    expect(routeScope("GET", "/api/threads/:threadId/attachments/:attachmentId")).toBe("threads:read");
    expect(routeScope("GET", "/api/threads/:threadId/messages/:messageId/html")).toBe("threads:read");
  });

  it("maps state/draft/send routes to their scopes", () => {
    expect(routeScope("POST", "/api/threads/:threadId/read")).toBe("threads:write");
    expect(routeScope("POST", "/api/threads/:threadId/draft")).toBe("draft:create");
    expect(routeScope("POST", "/api/threads/:threadId/send")).toBe("send:approve");
    expect(routeScope("POST", "/api/compose")).toBe("send:approve");
    expect(routeScope("POST", "/api/threads/:threadId/attachments")).toBe("send:approve");
    expect(routeScope("POST", "/api/compose/:mailboxId/attachments")).toBe("send:approve");
    expect(routeScope("GET", "/api/threads/:threadId/send-intents")).toBe("send:approve");
    expect(routeScope("POST", "/api/threads/:threadId/send-intents/:intentId/resolve")).toBe("send:approve");
  });

  it("maps admin and token sub-paths to config:manage / tokens:manage", () => {
    expect(routeScope("POST", "/api/admin/product-domains")).toBe("config:manage");
    expect(routeScope("DELETE", "/api/admin/mailboxes/:id")).toBe("config:manage");
    expect(routeScope("GET", "/api/admin/delivery-readiness")).toBe("config:manage");
    expect(routeScope("GET", "/api/tokens")).toBe("tokens:manage");
    expect(routeScope("POST", "/api/tokens")).toBe("tokens:manage");
    expect(routeScope("DELETE", "/api/tokens/:id")).toBe("tokens:manage");
  });

  it("returns null for unmapped routes", () => {
    expect(routeScope("GET", "/health")).toBeNull();
    expect(routeScope("GET", "/api/unknown")).toBeNull();
  });

  it("registry covers every /api route/method", () => {
    // Regression guard: every /api route the app exposes must resolve to a
    // scope so a future route cannot be added without a scope. This list is the
    // canonical set of /api routes (excluding /health and the inbound email
    // handler, which are not scope-protected).
    const routes: Array<[string, string]> = [
      ["GET", "/api/mailboxes"],
      ["GET", "/api/product-domains"],
      ["GET", "/api/threads"],
      ["GET", "/api/threads/counts"],
      ["GET", "/api/search"],
      ["POST", "/api/compose"],
      ["GET", "/api/threads/:threadId"],
      ["GET", "/api/threads/:threadId/deliveries"],
      ["GET", "/api/threads/:threadId/attachments/:attachmentId"],
      ["GET", "/api/threads/:threadId/attachments/:attachmentId/preview"],
      ["POST", "/api/threads/:threadId/attachments"],
      ["POST", "/api/compose/:mailboxId/attachments"],
      ["GET", "/api/threads/:threadId/messages/:messageId/html"],
      ["POST", "/api/threads/:threadId/read"],
      ["POST", "/api/threads/:threadId/resolve"],
      ["POST", "/api/threads/:threadId/reopen"],
      ["POST", "/api/threads/:threadId/draft"],
      ["POST", "/api/threads/:threadId/send"],
      ["POST", "/api/threads/:threadId/prepare"],
      ["GET", "/api/threads/:threadId/send-intents"],
      ["POST", "/api/threads/:threadId/send-intents/:intentId/resolve"],
      ["POST", "/api/threads/:threadId/send-intents/:intentId/confirm"],
      ["GET", "/api/admin/product-domains"],
      ["GET", "/api/admin/product-domains/:id"],
      ["POST", "/api/admin/product-domains"],
      ["PUT", "/api/admin/product-domains/:id"],
      ["DELETE", "/api/admin/product-domains/:id"],
      ["GET", "/api/admin/mailboxes"],
      ["POST", "/api/admin/mailboxes"],
      ["PUT", "/api/admin/mailboxes/:id"],
      ["DELETE", "/api/admin/mailboxes/:id"],
      ["GET", "/api/admin/delivery-readiness"],
      ["GET", "/api/tokens"],
      ["POST", "/api/tokens"],
      ["DELETE", "/api/tokens/:id"],
    ];
    for (const [method, path] of routes) {
      expect(routeScope(method, path), `${method} ${path}`).not.toBeNull();
    }
    // The registry entries themselves parse into a method + path.
    for (const key of Object.keys(ROUTE_SCOPES)) {
      const [method, ...rest] = key.split(" ");
      expect(["GET", "POST", "PUT", "DELETE"]).toContain(method);
      expect(rest.join(" ")).toMatch(/^\/api\//);
    }
  });
});

describe("tokenIsUsable", () => {
  it("is usable when active and not expired", () => {
    expect(tokenIsUsable({ status: "active", expiresAt: null }, 1_000_000)).toBe(true);
    expect(tokenIsUsable({ status: "active", expiresAt: 1_000_100 }, 1_000_000)).toBe(true);
  });

  it("is unusable when revoked", () => {
    expect(tokenIsUsable({ status: "revoked", expiresAt: null }, 1_000_000)).toBe(false);
  });

  it("is unusable at/after expiry", () => {
    expect(tokenIsUsable({ status: "active", expiresAt: 1_000_000 }, 1_000_000)).toBe(false);
    expect(tokenIsUsable({ status: "active", expiresAt: 1_000_000 }, 1_000_001)).toBe(false);
  });
});
