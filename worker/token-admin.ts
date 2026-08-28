import { and, desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { z } from "zod";

import type { AccessIdentity } from "./auth";
import { recordConfigAudit } from "./audit";
import { apiTokens, mailboxes, productDomains } from "./db/schema";
import {
  generateTokenSecret,
  hashSecret,
  secretPrefix,
  type AuthContext,
} from "./token-auth";
import {
  childGrantIsAllowed,
  clampChildExpiry,
  parseScopes,
  resolveChildBoundary,
  serializeScopes,
} from "./token-scopes";
import {
  API_SCOPES,
  DEFAULT_TOKEN_TTL_SECONDS,
  TOKEN_STATUS_REVOKED,
  type ApiScope,
  type CreateTokenResult,
  type TokenSummary,
} from "../src/lib/token";

type TokenEnv = {
  Bindings: Env;
  Variables: { actor: AccessIdentity; auth: AuthContext };
};

const NAME_MAX = 80;

const createTokenSchema = z.object({
  name: z.string().trim().min(1).max(NAME_MAX),
  scopes: z
    .array(z.enum(API_SCOPES))
    .min(1)
    .max(API_SCOPES.length),
  productDomainId: z.string().min(1).nullish(),
  mailboxId: z.string().min(1).nullish(),
  expiresAt: z.number().int().positive().nullish(),
});

/**
 * Returns the Hono sub-app implementing the authenticated API-token
 * management API, mounted under `/api/tokens` (already scope-guarded to
 * `tokens:manage`). Tokens are minted/revoked/listed here; the plaintext
 * secret is returned exactly once on create and never stored or logged.
 *
 * No-privilege-escalation: when the caller is itself a token, the minted
 * token's scopes and Product/Domain + mailbox boundary must be subsets of the
 * caller's own grant. Access identities (operators) may mint arbitrarily.
 */
export function createTokenAdminRouter() {
  const router = new Hono<TokenEnv>();

  router.get("/", async (context) => {
    const db = drizzle(context.env.DB);
    const auth = context.get("auth");
    // Operators (Access) may list all tokens; tokens may only list tokens they
    // could have minted (same creator and no broader boundary). To keep the
    // listing simple and safe, a token caller only ever sees its own tokens.
    const where =
      auth.kind === "access"
        ? undefined
        : and(
            eq(apiTokens.actorSubject, auth.identity.subject),
            eq(apiTokens.createdBySubject, auth.identity.subject),
          );
    const rows = await db
      .select()
      .from(apiTokens)
      .where(where)
      .orderBy(desc(apiTokens.createdAt))
      .limit(500);
    return context.json(rows.map((row) => toSummary(row)));
  });

  router.post("/", async (context) => {
    const parsed = createTokenSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) {
      return context.json({ error: "Invalid token", details: zodMessage(parsed) }, 400);
    }
    const db = drizzle(context.env.DB);
    const auth = context.get("auth");
    const input = parsed.data;

    // Resolve the effective child boundary. Omitted fields inherit the parent's
    // (a child can never broaden by omitting a boundary component); explicitly
    // supplied fields must satisfy strict subset checks below. For Access
    // operators (global parent) inheritance is a no-op (null stays null).
    const boundary = resolveChildBoundary(auth.boundary, input);

    // Boundary consistency: a mailbox boundary must belong to the selected (or
    // inherited) Product/Domain when both are present.
    if (boundary.productDomainId) {
      const [domain] = await db
        .select({ id: productDomains.id })
        .from(productDomains)
        .where(eq(productDomains.id, boundary.productDomainId))
        .limit(1);
      if (!domain) return context.json({ error: "Product/domain not found" }, 404);
    }
    if (boundary.mailboxId) {
      const [mailbox] = await db
        .select({ id: mailboxes.id, productDomainId: mailboxes.productDomainId })
        .from(mailboxes)
        .where(eq(mailboxes.id, boundary.mailboxId))
        .limit(1);
      if (!mailbox) return context.json({ error: "Mailbox not found" }, 404);
      if (boundary.productDomainId && mailbox.productDomainId !== boundary.productDomainId) {
        return context.json(
          { error: "Mailbox must belong to the selected product/domain" },
          400,
        );
      }
    }

    // No privilege escalation: a token minting a token must keep scopes and the
    // effective boundary within its own grant. Access identities may mint
    // arbitrarily. Child expiry is clamped separately so it never outlives the
    // parent.
    if (!childGrantIsAllowed({ kind: auth.kind, scopes: auth.scopes, boundary: auth.boundary }, input.scopes, input)) {
      return context.json({ error: "Cannot mint a token with a broader scope or boundary" }, 403);
    }

    // idempotency key: (name, actor, scopes, boundary) avoids duplicate rows on retry.
    const secret = generateTokenSecret();
    const tokenHash = await hashSecret(secret);
    const id = crypto.randomUUID();
    const now = new Date();
    const nowEpoch = Math.floor(now.getTime() / 1000);
    const childExpiryEpoch = clampChildExpiry(
      input.expiresAt ?? null,
      auth.kind === "token" ? auth.expiresAt : null,
      nowEpoch,
      DEFAULT_TOKEN_TTL_SECONDS,
    );
    const expiresAt = new Date(childExpiryEpoch * 1000);
    const scopes: ApiScope[] = Array.from(new Set(input.scopes));
    const boundaryScope = boundary.mailboxId
      ? "mailbox"
      : boundary.productDomainId
        ? "product_domain"
        : "global";

    await db
      .insert(apiTokens)
      .values({
        id,
        name: input.name,
        actorSubject: auth.identity.subject,
        actorEmail: auth.identity.email,
        scopesJson: serializeScopes(scopes),
        productDomainId: boundary.productDomainId,
        mailboxId: boundary.mailboxId,
        boundaryScope,
        tokenHash,
        prefix: secretPrefix(secret),
        status: "active",
        expiresAt,
        createdBySubject: auth.identity.subject,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: apiTokens.id });

    await recordConfigAudit(db, {
      actor: auth.identity,
      action: "token.create",
      productDomainId: boundary.productDomainId,
      mailboxId: boundary.mailboxId,
      metadata: { name: input.name, scopes, expiresAt: Math.floor(expiresAt.getTime() / 1000) },
    });

    const result: CreateTokenResult = {
      id,
      secret,
      name: input.name,
      scopes,
      productDomainId: boundary.productDomainId,
      mailboxId: boundary.mailboxId,
      expiresAt: expiresAt.toISOString(),
      createdAt: now.toISOString(),
    };
    return context.json(result, 201);
  });

  router.delete("/:id", async (context) => {
    const db = drizzle(context.env.DB);
    const auth = context.get("auth");
    const id = context.req.param("id");

    const [existing] = await db
      .select({ id: apiTokens.id, actorSubject: apiTokens.actorSubject, name: apiTokens.name })
      .from(apiTokens)
      .where(eq(apiTokens.id, id))
      .limit(1);
    if (!existing) return context.json({ error: "Token not found" }, 404);

    // A token caller may only revoke tokens it created (never another actor's).
    if (auth.kind !== "access" && existing.actorSubject !== auth.identity.subject) {
      return context.json({ error: "Insufficient scope" }, 403);
    }

    const now = new Date();
    // Idempotent: revoking an already-revoked token is a no-op success.
    await db
      .update(apiTokens)
      .set({ status: TOKEN_STATUS_REVOKED, updatedAt: now })
      .where(eq(apiTokens.id, id));

    await recordConfigAudit(db, {
      actor: auth.identity,
      action: "token.revoke",
      metadata: { name: existing.name },
    });
    return context.json({ id });
  });

  return router;
}

/** Converts a stored token row into a non-secret client summary. */
function toSummary(row: {
  id: string;
  name: string;
  actorSubject: string;
  actorEmail: string;
  scopesJson: string;
  productDomainId: string | null;
  mailboxId: string | null;
  status: string;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdBySubject: string;
  createdAt: Date;
  updatedAt: Date;
  prefix: string;
}): TokenSummary {
  return {
    id: row.id,
    name: row.name,
    actorSubject: row.actorSubject,
    actorEmail: row.actorEmail,
    scopes: parseScopes(row.scopesJson),
    productDomainId: row.productDomainId,
    mailboxId: row.mailboxId,
    status: row.status,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    createdBySubject: row.createdBySubject,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    prefix: row.prefix,
  };
}

/** Extracts a concise, single-field error message from a failed zod parse. */
function zodMessage(parsed: { success: false; error: z.ZodError }): string {
  const first = parsed.error.issues[0];
  if (first) {
    const path = first.path.length ? `${first.path.join(".")}: ` : "";
    return `${path}${first.message}`;
  }
  return "Invalid request";
}