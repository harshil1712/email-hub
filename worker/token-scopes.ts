import {
  API_SCOPES,
  type ApiScope,
  type AuthBoundary,
} from "../src/lib/token";

/**
 * Pure scope/boundary helpers for API-token authorization. Kept free of D1,
 * `hono`, and `drizzle` imports so the semantics (scope subset, boundary
 * containment, serialization) are unit-testable in a plain Node environment.
 *
 * Authorization is always derived from D1 rows (see `token-auth.ts`); these
 * helpers never read client-supplied fields.
 */

export function isKnownScope(scope: string): scope is ApiScope {
  return (API_SCOPES as readonly string[]).includes(scope);
}

/** Parses and filters a stored JSON scope array to known scopes only. */
export function parseScopes(json: string | null | undefined): ApiScope[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is ApiScope => typeof value === "string" && isKnownScope(value));
  } catch {
    return [];
  }
}

export function serializeScopes(scopes: ApiScope[]): string {
  return JSON.stringify(Array.from(new Set(scopes)));
}

/**
 * True when a caller's grant includes a scope. Access identities (browser) have
 * full shared-workspace access, so they implicitly hold every scope.
 */
export function grantHasScope(
  grant: { kind: "access" | "mcp" | "token"; scopes: ApiScope[] },
  scope: ApiScope,
): boolean {
  if (grant.kind === "access") return true;
  return grant.scopes.includes(scope);
}

/** True when the caller requires ANY of the given scopes. */
export function grantHasAnyScope(
  grant: { kind: "access" | "mcp" | "token"; scopes: ApiScope[] },
  scopes: readonly ApiScope[],
): boolean {
  if (grant.kind === "access") return true;
  return scopes.some((scope) => grant.scopes.includes(scope));
}

/**
 * True when a mailbox (with its resolved Product/Domain id) is within a token
 * boundary. Access identities are unbounded (full workspace).
 */
export function boundaryAllowsMailbox(
  boundary: AuthBoundary,
  mailbox: { id: string; productDomainId: string | null },
): boolean {
  if (boundary.mailboxId && boundary.mailboxId !== mailbox.id) return false;
  if (boundary.productDomainId && mailbox.productDomainId !== boundary.productDomainId) return false;
  return true;
}

/**
 * True when a Product/Domain id is within a token boundary. Access identities
 * are unbounded (full workspace). A mailbox-scoped token has no Product/Domain
 * grant of its own for creating/deleting domains; its own domain is resolved
 * separately by the list route.
 */
export function boundaryAllowsDomain(
  boundary: AuthBoundary,
  domainId: string | null,
): boolean {
  if (domainId === null) return false;
  if (boundary.mailboxId !== null) return false;
  if (boundary.productDomainId === null) return true; // workspace-global token
  return boundary.productDomainId === domainId;
}

/**
 * True when a child grant's scope set is a subset of the parent's scope set.
 * Prevents a token from broadening its own scopes when minting another token.
 */
export function scopesAreSubset(child: ApiScope[], parent: ApiScope[]): boolean {
  const parentSet = new Set(parent);
  return child.every((scope) => parentSet.has(scope));
}

/**
 * True when a child boundary is contained within (or equal to) a parent
 * boundary. A child must be equal or narrower; it may never broaden.
 *
 * Product/Domain dimension must match EXACTLY: a child may not drop to global
 * (null) when the parent is domain-scoped, may not add a domain when the parent
 * is mailbox-only, and may not pick a different domain.
 *
 * Mailbox dimension may be equal or narrower: a mailbox-scoped parent allows
 * only the SAME mailbox (never null/global, never a different mailbox); a
 * mailbox-less parent (domain-scoped or global) allows a child to keep null
 * (equal) or narrow to a single mailbox within the same domain/workspace. The
 * domain membership of a named mailbox is validated separately by the create
 * route (a pure function cannot resolve mailbox->domain).
 */
export function boundaryIsSubset(
  child: AuthBoundary,
  parent: AuthBoundary,
): boolean {
  // Product/Domain dimension. A child may never WIDEN the domain grant.
  if (parent.productDomainId !== null) {
    // Parent is domain-scoped: child must keep the SAME domain (never null /
    // global, never a different domain).
    if (child.productDomainId !== parent.productDomainId) return false;
  } else if (parent.mailboxId !== null) {
    // Parent is mailbox-scoped (null domain): child must keep null domain.
    if (child.productDomainId !== null) return false;
  }
  // Else parent is workspace-global (null domain, null mailbox): child may keep
  // null (equal) or narrow to any single domain/workspace.

  // Mailbox dimension. A child may be equal or narrower, never wider.
  if (parent.mailboxId !== null) {
    // Parent is mailbox-scoped: child must name the SAME mailbox. A null
    // mailbox would broaden to the whole domain/workspace; a different mailbox
    // is out of scope.
    return child.mailboxId === parent.mailboxId;
  }
  // Parent is mailbox-less: child may stay mailbox-less (equal) or narrow to a
  // single mailbox within the same domain/workspace. Never wider.
  return true;
}

/**
 * Resolves a child token's effective boundary from the parent's boundary and
 * the client's request. Omitted fields (undefined) inherit the parent's so a
 * child can never broaden by simply not specifying a boundary component.
 * Explicitly supplied fields (string or null) are taken as-is and must then
 * satisfy strict `boundaryIsSubset`. Access operators (global parent) inherit
 * `null`, which is equivalent to requesting global.
 */
export function resolveChildBoundary(
  parentBoundary: AuthBoundary,
  requested: { productDomainId?: string | null; mailboxId?: string | null },
): AuthBoundary {
  return {
    productDomainId:
      requested.productDomainId === undefined
        ? parentBoundary.productDomainId
        : requested.productDomainId,
    mailboxId:
      requested.mailboxId === undefined ? parentBoundary.mailboxId : requested.mailboxId,
  };
}

/**
 * Clamps a child token's expiry so it can never outlive its parent. A child
 * that omits expiry defaults to `defaultTtlSeconds` from `now`, then (when the
 * parent has an expiry) is capped at the parent's expiry. A child can therefore
 * never escalate its effective lifetime beyond the parent's.
 */
export function clampChildExpiry(
  childRequestedEpoch: number | null | undefined,
  parentExpiresEpoch: number | null,
  nowEpoch: number,
  defaultTtlSeconds: number,
): number {
  const child = childRequestedEpoch ?? nowEpoch + defaultTtlSeconds;
  if (parentExpiresEpoch != null) return Math.min(child, parentExpiresEpoch);
  return child;
}

/**
 * True when a token may mint a child token: the child's scopes and effective
 * boundary must both be subsets of the parent's (omitted fields inherit the
 * parent). This is the no-privilege-escalation guard. Access identities
 * (operators) may mint arbitrarily (their own boundary is global, so any child
 * is a subset). Child expiry is separately clamped to the parent's (see
 * `clampChildExpiry`).
 */
export function childGrantIsAllowed(
  parent: { kind: "access" | "mcp" | "token"; scopes: ApiScope[]; boundary: AuthBoundary },
  childScopes: ApiScope[],
  childRequested: { productDomainId?: string | null; mailboxId?: string | null },
): boolean {
  if (parent.kind === "access") return true;
  if (!scopesAreSubset(childScopes, parent.scopes)) return false;
  const childBoundary = resolveChildBoundary(parent.boundary, childRequested);
  return boundaryIsSubset(childBoundary, parent.boundary);
}

// ---------------------------------------------------------------------------
// Scope -> route mapping (single source of truth, used by enforcement and by
// the docs). Each key is a method + path pattern. The thread-scoped
// attachments/message-HTML routes require `threads:read`; send-intent recovery
// and resolution require `send:approve`.
// ---------------------------------------------------------------------------

export const ROUTE_SCOPES: Record<string, ApiScope> = {
  "GET /api/mailboxes": "threads:read",
  "GET /api/product-domains": "threads:read",
  "GET /api/threads": "threads:read",
  "GET /api/threads/counts": "threads:read",
  "GET /api/search": "threads:read",
  "POST /api/compose": "send:approve",
  "GET /api/threads/:threadId": "threads:read",
  "GET /api/threads/:threadId/deliveries": "threads:read",
  "GET /api/threads/:threadId/attachments/:attachmentId": "threads:read",
  "GET /api/threads/:threadId/attachments/:attachmentId/preview": "threads:read",
  "POST /api/threads/:threadId/attachments": "send:approve",
  "POST /api/compose/:mailboxId/attachments": "send:approve",
  "GET /api/threads/:threadId/messages/:messageId/html": "threads:read",
  "POST /api/threads/:threadId/read": "threads:write",
  "POST /api/threads/:threadId/resolve": "threads:write",
  "POST /api/threads/:threadId/reopen": "threads:write",
  "POST /api/threads/:threadId/draft": "draft:create",
  "POST /api/threads/:threadId/send": "send:approve",
  "POST /api/threads/:threadId/prepare": "send:approve",
  "GET /api/threads/:threadId/send-intents": "send:approve",
  "POST /api/threads/:threadId/send-intents/:intentId/resolve": "send:approve",
  "POST /api/threads/:threadId/send-intents/:intentId/confirm": "send:approve",
  "GET /api/admin/product-domains": "config:manage",
  "GET /api/admin/product-domains/:id": "config:manage",
  "POST /api/admin/product-domains": "config:manage",
  "PUT /api/admin/product-domains/:id": "config:manage",
  "DELETE /api/admin/product-domains/:id": "config:manage",
  "GET /api/admin/mailboxes": "config:manage",
  "POST /api/admin/mailboxes": "config:manage",
  "PUT /api/admin/mailboxes/:id": "config:manage",
  "DELETE /api/admin/mailboxes/:id": "config:manage",
  "GET /api/admin/delivery-readiness": "config:manage",
  "GET /api/tokens": "tokens:manage",
  "POST /api/tokens": "tokens:manage",
  "DELETE /api/tokens/:id": "tokens:manage",
};

/** Resolves the required scope for a route, or null when unmapped. */
export function routeScope(method: string, pathname: string): ApiScope | null {
  // Exact map first, then a prefix match for admin/tokens sub-paths.
  const exact = ROUTE_SCOPES[`${method} ${pathname}`];
  if (exact) return exact;
  if (pathname.startsWith("/api/admin/")) return "config:manage";
  if (pathname.startsWith("/api/tokens/")) return "tokens:manage";
  return null;
}

/** True when a token is currently usable: active, not revoked, not expired. */
export function tokenIsUsable(
  row: { status: string | null; expiresAt: number | null },
  nowEpochSeconds: number,
): boolean {
  if (row.status !== "active") return false;
  if (row.expiresAt !== null && nowEpochSeconds >= row.expiresAt) return false;
  return true;
}
