import { eq, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";

import { mailboxes, productDomains, apiTokens, threads } from "./db/schema";
import { sha256 } from "./email-utils";
import {
  parseScopes,
  tokenIsUsable,
} from "./token-scopes";
import {
  authenticateRequest,
  isLoopbackHost,
  resolveAuthConfig,
  type AccessIdentity,
  type AccessVerifier,
} from "./auth";
import type { ApiScope, AuthBoundary } from "../src/lib/token";

export const TOKEN_PREFIX = "eh_";
export const TOKEN_SECRET_BYTES = 24;
/** First 12 chars of the encoded secret used as a non-secret lookup hint. */
export const TOKEN_PREFIX_LENGTH = 12;

export type TokenBoundaryScope = "global" | "product_domain" | "mailbox";

/**
 * Validates the issuance-time boundary discriminator against the surviving
 * foreign-key values. A scoped token whose configuration row was deleted must
 * fail closed; null IDs mean global access only when the token was explicitly
 * minted as global.
 */
export function tokenBoundaryIsConsistent(
  scope: string,
  boundary: AuthBoundary,
): scope is TokenBoundaryScope {
  switch (scope) {
    case "global":
      return boundary.productDomainId === null && boundary.mailboxId === null;
    case "product_domain":
      return boundary.productDomainId !== null && boundary.mailboxId === null;
    case "mailbox":
      return boundary.mailboxId !== null;
    default:
      return false;
  }
}

/** The verified caller context derived from Access (full scope) or a token. */
export interface AuthContext {
  identity: AccessIdentity;
  kind: "access" | "mcp" | "token";
  scopes: ApiScope[];
  boundary: AuthBoundary;
  /** Epoch-seconds expiry; null for Access identities and non-expiring tokens. */
  expiresAt: number | null;
}

export type ApiAuthFailure =
  | "invalid-token"
  | "revoked"
  | "expired"
  | "missing-credentials";

export type ApiAuthOutcome =
  | { ok: true; auth: AuthContext }
  | { ok: false; status: number; message: string; failure: ApiAuthFailure };

/**
 * One-shot in-isolate capability used by the MCP host to call the same Hono
 * business API after the Worker validates the Access assertion injected by
 * Managed OAuth. External requests cannot enter this WeakMap or manufacture
 * the capability.
 */
const trustedInternalAuth = new WeakMap<Request, AuthContext>();

export function authorizeTrustedInternalRequest(request: Request, auth: AuthContext): void {
  trustedInternalAuth.set(request, auth);
}

function takeTrustedInternalAuth(request: Request): AuthContext | null {
  const auth = trustedInternalAuth.get(request) ?? null;
  if (auth) trustedInternalAuth.delete(request);
  return auth;
}

/** Encodes raw bytes as unpadded base64url (dependency-free). */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Generates a new high-entropy `eh_` token secret. */
export function generateTokenSecret(): string {
  const bytes = new Uint8Array(TOKEN_SECRET_BYTES);
  crypto.getRandomValues(bytes);
  return `${TOKEN_PREFIX}${bytesToBase64Url(bytes)}`;
}

export function secretPrefix(secret: string): string {
  return secret.slice(0, TOKEN_PREFIX_LENGTH);
}

export async function hashSecret(secret: string): Promise<string> {
  return sha256(new TextEncoder().encode(secret));
}

/**
 * Constant-time string comparison. Leaks only the maximum length, never the
 * position of a differing byte. Used to compare a presented token against the
 * stored SHA-256 hash so timing cannot be used to probe token prefixes.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    const ac = i < a.length ? a.charCodeAt(i) : 0;
    const bc = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ac ^ bc;
  }
  return diff === 0;
}

/** Parses an `Authorization` header into a bearer secret, or null. */
export function extractBearer(authorization: string | null | undefined): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match ? match[1] : null;
}

/**
 * Resolves a token row (from D1) into an auth outcome given the presented
 * secret and current time. Pure decision logic, unit-testable without D1.
 * Never trusts client-supplied identity/scope/boundary: all come from the row.
 */
export async function resolveTokenRow(
  row: {
    tokenHash: string;
    status: string;
    expiresAt: Date | null;
    actorSubject: string;
    actorEmail: string;
    scopesJson: string;
    productDomainId: string | null;
    mailboxId: string | null;
    boundaryScope: string;
  } | null | undefined,
  presentedSecret: string,
  now: number,
): Promise<ApiAuthOutcome> {
  if (!row) {
    return { ok: false, status: 401, message: "Invalid token", failure: "invalid-token" };
  }
  const presentedHash = await hashSecret(presentedSecret);
  if (!constantTimeEqual(presentedHash, row.tokenHash)) {
    return { ok: false, status: 401, message: "Invalid token", failure: "invalid-token" };
  }
  if (!tokenIsUsable({ status: row.status, expiresAt: row.expiresAt ? Math.floor(row.expiresAt.getTime() / 1000) : null }, now)) {
    if (row.status !== "active") {
      return { ok: false, status: 403, message: "Token revoked", failure: "revoked" };
    }
    return { ok: false, status: 403, message: "Token expired", failure: "expired" };
  }
  const boundary = { productDomainId: row.productDomainId, mailboxId: row.mailboxId };
  if (!tokenBoundaryIsConsistent(row.boundaryScope, boundary)) {
    return { ok: false, status: 401, message: "Invalid token", failure: "invalid-token" };
  }
  return {
    ok: true,
    auth: {
      identity: { subject: row.actorSubject, email: row.actorEmail },
      kind: "token",
      scopes: parseScopes(row.scopesJson),
      boundary,
      expiresAt: row.expiresAt ? Math.floor(row.expiresAt.getTime() / 1000) : null,
    },
  };
}

/**
 * Authenticates a bearer token against D1. Lookup by the non-secret prefix,
 * then constant-time compare the full hash. On success, touches `last_used_at`
 * (best-effort, never fails the request). Avoids logging the token secret.
 */
export async function authenticateToken(
  env: Env,
  secret: string,
  now: number = Math.floor(Date.now() / 1000),
): Promise<ApiAuthOutcome> {
  if (!secret.startsWith(TOKEN_PREFIX)) {
    return { ok: false, status: 401, message: "Invalid token", failure: "invalid-token" };
  }
  const db = drizzle(env.DB);
  const prefix = secretPrefix(secret);
  const rows = await db
    .select({
      tokenHash: apiTokens.tokenHash,
      status: apiTokens.status,
      expiresAt: apiTokens.expiresAt,
      actorSubject: apiTokens.actorSubject,
      actorEmail: apiTokens.actorEmail,
      scopesJson: apiTokens.scopesJson,
      productDomainId: apiTokens.productDomainId,
      mailboxId: apiTokens.mailboxId,
      boundaryScope: apiTokens.boundaryScope,
      id: apiTokens.id,
    })
    .from(apiTokens)
    .where(eq(apiTokens.prefix, prefix))
    .limit(20);

  let found: typeof rows[number] | undefined;
  for (const row of rows) {
    const outcome = await resolveTokenRow(row, secret, now);
    if (outcome.ok) {
      found = row;
      // Best-effort last-used stamp; failure must not block the request.
      try {
        await db
          .update(apiTokens)
          .set({ lastUsedAt: new Date(now * 1000) })
          .where(eq(apiTokens.id, row.id));
      } catch (error) {
        console.error("Token last-used update failed", { error: error instanceof Error ? error.message : String(error) });
      }
      return outcome;
    }
  }
  // Distinguish "no matching hash" (invalid) from a revoked/expired candidate.
  if (found) {
    const outcome = await resolveTokenRow(found, secret, now);
    return outcome;
  }
  return { ok: false, status: 401, message: "Invalid token", failure: "invalid-token" };
}

/**
 * Combined `/api/*` authentication: a valid Cloudflare Access JWT wins (the
 * unchanged browser path, full shared-workspace scope); otherwise a valid
 * `Authorization: Bearer eh_...` token authenticates with its stored
 * actor/scopes/boundary; otherwise fail closed. Local development retains the
 * explicit loopback-only bypass.
 */
export async function authenticateApiRequest(
  request: Request,
  env: Env,
  verifier?: AccessVerifier,
): Promise<ApiAuthOutcome> {
  const internalAuth = takeTrustedInternalAuth(request);
  if (internalAuth) return { ok: true, auth: internalAuth };

  const accessHeader = request.headers.get("cf-access-jwt-assertion");
  const bearer = extractBearer(request.headers.get("authorization"));

  // 1. Access wins when a valid assertion is present.
  if (accessHeader) {
    const config = resolveAuthConfig(env);
    if (config.mode === "access") {
      const outcome = await authenticateRequest(config, request, verifier);
      if (outcome.ok) {
        return {
          ok: true,
          auth: {
            identity: outcome.identity,
            kind: "access",
            scopes: [],
            boundary: { productDomainId: null, mailboxId: null },
            expiresAt: null,
          },
        };
      }
      // An invalid Access assertion is not a token: only proceed to the token
      // path if a bearer token was supplied; otherwise surface the Access error.
      if (!bearer) return { ok: false, status: outcome.status, message: outcome.message, failure: "invalid-token" };
    }
  }

  // 2. Bearer token.
  if (bearer) {
    return authenticateToken(env, bearer);
  }

  // 3. Local development loopback bypass (explicit, never production default).
  const config = resolveAuthConfig(env);
  if (config.mode === "local") {
    if (isLoopbackHost(new URL(request.url).hostname)) {
      return {
        ok: true,
        auth: {
          identity: { subject: "local-bypass", email: "local@localhost" },
          kind: "access",
          scopes: [],
          boundary: { productDomainId: null, mailboxId: null },
          expiresAt: null,
        },
      };
    }
    return { ok: false, status: 403, message: "Local authentication bypass is not allowed for this host", failure: "missing-credentials" };
  }

  // 4. Fail closed.
  return { ok: false, status: 401, message: "Missing credentials", failure: "missing-credentials" };
}

/**
 * Hono middleware that authenticates every `/api/*` request and stores the
 * derived `actor` (AccessIdentity) and `auth` (AuthContext). Access identities
 * have full shared-workspace access; tokens carry their D1-derived scopes and
 * Product/Domain + mailbox boundary.
 */
export function createApiAuthMiddleware(verifier?: AccessVerifier) {
  return async (context: Context<{ Bindings: Env; Variables: { actor: AccessIdentity; auth: AuthContext } }>, next: () => Promise<void>) => {
    const outcome = await authenticateApiRequest(context.req.raw, context.env, verifier);
    if (!outcome.ok) {
      return context.json({ error: outcome.message }, outcome.status as 401 | 403);
    }
    context.set("actor", outcome.auth.identity);
    context.set("auth", outcome.auth);
    await next();
  };
}

/**
 * Hono middleware enforcing that the caller's grant includes a required scope.
 * Access identities (browser) implicitly pass. Used for route groups (admin,
 * tokens) and checked per-thread-route via `hasScope`.
 */
export function enforceScope(scope: ApiScope) {
  return async (context: Context<{ Bindings: Env; Variables: { auth: AuthContext } }>, next: () => Promise<void>) => {
    const auth = context.get("auth");
    if (!auth || (auth.kind !== "access" && !auth.scopes.includes(scope))) {
      return context.json({ error: "Insufficient scope" }, 403);
    }
    await next();
  };
}

// ---------------------------------------------------------------------------
// Boundary enforcement helpers (D1-backed).
// ---------------------------------------------------------------------------

/**
 * Returns SQL conditions that confine a `threads` query to a token's
 * Product/Domain + mailbox boundary. Access identities (no boundary) return an
 * empty array (unbounded shared workspace).
 */
export function tokenBoundaryConditions(auth: AuthContext): SQL[] {
  if (auth.kind === "access") return [];
  const conditions: SQL[] = [];
  if (auth.boundary.mailboxId) {
    conditions.push(eq(threads.mailboxId, auth.boundary.mailboxId));
  }
  if (auth.boundary.productDomainId) {
    conditions.push(sql`${mailboxes.productDomainId} = ${auth.boundary.productDomainId}`);
  }
  return conditions;
}

/**
 * Returns SQL conditions that confine a `mailboxes` query to a token's
 * boundary (for the public mailbox list). Access identities return empty.
 */
export function mailboxBoundaryConditions(auth: AuthContext): SQL[] {
  if (auth.kind === "access") return [];
  const conditions: SQL[] = [];
  if (auth.boundary.mailboxId) {
    conditions.push(eq(mailboxes.id, auth.boundary.mailboxId));
  }
  if (auth.boundary.productDomainId) {
    conditions.push(eq(mailboxes.productDomainId, auth.boundary.productDomainId));
  }
  return conditions;
}

/**
 * Returns SQL conditions that confine a `product_domains` query to a token's
 * boundary. Access identities return empty.
 */
export function productDomainBoundaryConditions(auth: AuthContext): SQL[] {
  if (auth.kind === "access") return [];
  const conditions: SQL[] = [];
  if (auth.boundary.productDomainId) {
    conditions.push(eq(productDomains.id, auth.boundary.productDomainId));
  }
  return conditions;
}

/**
 * True when a resolved thread (carrying its mailbox id) is within a token's
 * boundary. Access identities are unbounded. When the token is Product/Domain-
 * scoped, the mailbox's Product/Domain is resolved from D1 and compared.
 */
export async function threadInBoundary(
  env: Env,
  auth: AuthContext,
  thread: { mailboxId: string },
): Promise<boolean> {
  if (auth.kind === "access") return true;
  if (auth.boundary.mailboxId && auth.boundary.mailboxId !== thread.mailboxId) return false;
  if (auth.boundary.productDomainId) {
    const db = drizzle(env.DB);
    const [mailbox] = await db
      .select({ productDomainId: mailboxes.productDomainId })
      .from(mailboxes)
      .where(eq(mailboxes.id, thread.mailboxId))
      .limit(1);
    if (!mailbox || mailbox.productDomainId !== auth.boundary.productDomainId) return false;
  }
  return true;
}