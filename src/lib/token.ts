/**
 * Shared API token types and scope definitions.
 *
 * These live under `src/lib` so the Worker (`worker/*`), the shared typed
 * client, and the internal CLI all use one source of truth for the scope set
 * and token shapes. Scopes are coarse action grants; Product/Domain + mailbox
 * boundaries (one combined organizational level in a single shared workspace)
 * are enforced separately and stored on the token row.
 */

export const API_SCOPES = [
  "threads:read",
  "threads:write",
  "draft:create",
  "send:approve",
  "config:manage",
  "tokens:manage",
  "audit:read",
  "bcc:read",
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

/** Default expiry for a token with no explicit `expiresAt` (30 days). */
export const DEFAULT_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

export const TOKEN_STATUS_ACTIVE = "active";
export const TOKEN_STATUS_REVOKED = "revoked";

/** Optional Product/Domain + mailbox boundary carried by a token. */
export interface AuthBoundary {
  productDomainId: string | null;
  mailboxId: string | null;
}

export interface CreateTokenInput {
  name: string;
  scopes: ApiScope[];
  productDomainId?: string | null;
  mailboxId?: string | null;
  /** Optional epoch-seconds expiry. Absent => DEFAULT_TOKEN_TTL_SECONDS. */
  expiresAt?: number | null;
}

/** Non-secret token row surfaced to the client (never contains `tokenHash`). */
export interface TokenSummary {
  id: string;
  name: string;
  actorSubject: string;
  actorEmail: string;
  scopes: ApiScope[];
  productDomainId: string | null;
  mailboxId: string | null;
  status: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdBySubject: string;
  createdAt: string;
  updatedAt: string;
  prefix: string;
}

/** The one-time response of token creation; `secret` is returned only here. */
export interface CreateTokenResult {
  id: string;
  secret: string;
  name: string;
  scopes: ApiScope[];
  productDomainId: string | null;
  mailboxId: string | null;
  expiresAt: string | null;
  createdAt: string;
}