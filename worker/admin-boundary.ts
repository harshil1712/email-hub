import { eq, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { mailboxes, productDomains } from "./db/schema";
import type { AuthContext } from "./token-auth";
import {
  boundaryAllowsDomain,
  boundaryAllowsMailbox,
} from "./token-scopes";

/**
 * Shared Product/Domain + mailbox boundary guards for the `/api/admin` router
 * and the public list endpoints. Access identities (operators) are unbounded;
 * a bounded `config:manage` token may only manage what its boundary covers.
 *
 * These guards are applied on top of the `config:manage` scope and never trust
 * client-supplied IDs: every admin operation resolves the target row and checks
 * it against the caller's boundary before mutating.
 */

/**
 * True when the caller may manage (read/update/disable/delete) a Product/Domain
 * by id. A mailbox-scoped token has no domain-management grant; a domain-scoped
 * token only its own domain; a workspace-global token all domains; Access all.
 */
export function canManageDomain(auth: AuthContext, domainId: string | null): boolean {
  if (auth.kind === "access") return true;
  return boundaryAllowsDomain(auth.boundary, domainId);
}

/**
 * True when the caller may create a NEW Product/Domain. Only an Access operator
 * or a workspace-global token (no domain, no mailbox) may introduce a new
 * Product/Domain. A bounded token cannot create a domain outside its scope.
 */
export function canCreateDomain(auth: AuthContext): boolean {
  if (auth.kind === "access") return true;
  return auth.boundary.productDomainId === null && auth.boundary.mailboxId === null;
}

/**
 * True when the caller may create a mailbox under `productDomainId`. A
 * mailbox-scoped token may not create mailboxes; a domain-scoped token only
 * within its domain; a global token any domain; Access any.
 */
export function canCreateMailbox(
  auth: AuthContext,
  productDomainId: string | null,
): boolean {
  if (auth.kind === "access") return true;
  if (auth.boundary.mailboxId !== null) return false;
  if (productDomainId === null) return false;
  if (auth.boundary.productDomainId !== null) {
    return auth.boundary.productDomainId === productDomainId;
  }
  return true;
}

/**
 * True when the caller may manage a mailbox (read/update/disable/delete) given
 * the mailbox's resolved product-domain. Delegates to `boundaryAllowsMailbox`.
 */
export function canManageMailbox(
  auth: AuthContext,
  mailbox: { id: string; productDomainId: string | null },
): boolean {
  if (auth.kind === "access") return true;
  return boundaryAllowsMailbox(auth.boundary, mailbox);
}

/**
 * True when a mailbox's NEW product-domain (on reassignment) stays within the
 * caller's boundary. A mailbox-scoped token cannot reassign; a domain-scoped
 * token only within its domain; global/Access any.
 */
export function canAssignMailboxDomain(
  auth: AuthContext,
  newProductDomainId: string | null,
): boolean {
  if (auth.kind === "access") return true;
  if (auth.boundary.mailboxId !== null) return false;
  if (newProductDomainId === null) return false;
  if (auth.boundary.productDomainId !== null) {
    return auth.boundary.productDomainId === newProductDomainId;
  }
  return true;
}

/** Resolves a mailbox's owning Product/Domain id, or null when unknown. */
export async function resolveMailboxDomain(
  env: Env,
  mailboxId: string,
): Promise<string | null> {
  const db = drizzle(env.DB);
  const [mailbox] = await db
    .select({ productDomainId: mailboxes.productDomainId })
    .from(mailboxes)
    .where(eq(mailboxes.id, mailboxId))
    .limit(1);
  return mailbox?.productDomainId ?? null;
}

/**
 * Returns SQL conditions confining a `product_domains` query to a token's
 * boundary. Access/global tokens see all domains. A mailbox-scoped token's
 * owning domain is resolved by the caller (async) and passed via `domainId`.
 */
export function adminDomainConditions(
  auth: AuthContext,
  resolvedMailboxDomain: string | null,
): SQL[] {
  if (auth.kind === "access") return [];
  if (auth.boundary.mailboxId !== null) {
    return resolvedMailboxDomain ? [eq(productDomains.id, resolvedMailboxDomain)] : [];
  }
  if (auth.boundary.productDomainId !== null) {
    return [eq(productDomains.id, auth.boundary.productDomainId)];
  }
  return [];
}

/**
 * Returns SQL conditions confining a `mailboxes` query to a token's boundary.
 * Access/global tokens see all mailboxes.
 */
export function adminMailboxConditions(auth: AuthContext): SQL[] {
  if (auth.kind === "access") return [];
  const conditions: SQL[] = [];
  if (auth.boundary.mailboxId !== null) {
    conditions.push(eq(mailboxes.id, auth.boundary.mailboxId));
  }
  if (auth.boundary.productDomainId !== null) {
    conditions.push(eq(mailboxes.productDomainId, auth.boundary.productDomainId));
  }
  return conditions;
}