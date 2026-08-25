import { Miniflare } from "miniflare";
import { drizzle } from "drizzle-orm/d1";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { mailboxes, productDomains } from "./db/schema";
import { threadInBoundary, type AuthContext } from "./token-auth";

/**
 * Exercises the D1-backed boundary helper the authenticated thread routes
 * (thread detail, attachments, and the deliveries read) rely on:
 * `threadInBoundary`. A full endpoint-level test of `GET
 * /api/threads/:threadId/deliveries` is impractical in this harness because the
 * route resolves the ThreadAgent through `getAgentByName` (a real Agents SDK
 * Durable Object namespace) and Miniflare here runs raw modules without a
 * bundle/transpile step, so the Worker script cannot be loaded. These tests
 * cover the route's scope gate (`grantHasScope` in token-scopes.test.ts), its
 * BCC decision (Access vs explicit `bcc:read` token vs threads-only token in
 * token-scopes.test.ts), and this boundary helper.
 */
describe("threadInBoundary", () => {
  let mf: Miniflare;
  let d1: D1Database;
  let env: Env;

  const accessAuth: AuthContext = {
    identity: { subject: "admin@example.com", email: "admin@example.com" },
    kind: "access",
    scopes: [],
    boundary: { productDomainId: null, mailboxId: null },
    expiresAt: null,
  };
  const supportDomainAuth: AuthContext = {
    identity: { subject: "bot", email: "bot@example.com" },
    kind: "token",
    scopes: ["threads:read"],
    boundary: { productDomainId: "pd-support", mailboxId: null },
    expiresAt: null,
  };
  const supportMailboxAuth: AuthContext = {
    identity: { subject: "bot", email: "bot@example.com" },
    kind: "token",
    scopes: ["threads:read"],
    boundary: { productDomainId: null, mailboxId: "mb-support" },
    expiresAt: null,
  };

  beforeAll(async () => {
    mf = new Miniflare({
      modules: [
        {
          type: "ESModule",
          path: new URL("./empty-test-module.mjs", import.meta.url).pathname,
        },
      ],
      d1Databases: ["DB"],
    });
    d1 = await mf.getD1Database("DB");
    await d1.exec("PRAGMA foreign_keys = ON;");
    await d1.exec(
      "CREATE TABLE product_domains (id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, ai_instructions TEXT NOT NULL DEFAULT '', ai_tone TEXT NOT NULL DEFAULT '', docs_search_scope TEXT, routing_onboarded INTEGER NOT NULL DEFAULT 0, sending_onboarded INTEGER NOT NULL DEFAULT 0, spf_verified INTEGER NOT NULL DEFAULT 0, dkim_verified INTEGER NOT NULL DEFAULT 0, dmarc_verified INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()));",
    );
    await d1.exec(
      "CREATE TABLE mailboxes (id TEXT PRIMARY KEY, address TEXT NOT NULL UNIQUE, name TEXT NOT NULL, color TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, product_domain_id TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()));",
    );
    const db = drizzle(d1);
    const now = new Date();
    await db.insert(productDomains).values([
      { id: "pd-support", name: "Support", color: "#EF6C35", active: true, createdAt: now, updatedAt: now },
      { id: "pd-billing", name: "Billing", color: "#2D6CDF", active: true, createdAt: now, updatedAt: now },
    ]);
    await db.insert(mailboxes).values([
      { id: "mb-support", address: "support@example.com", name: "Support", color: "#EF6C35", active: true, productDomainId: "pd-support", createdAt: now, updatedAt: now },
      { id: "mb-billing", address: "billing@example.com", name: "Billing", color: "#2D6CDF", active: true, productDomainId: "pd-billing", createdAt: now, updatedAt: now },
    ]);
    env = { DB: d1 } as unknown as Env;
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it("allows Access identities across the whole workspace", async () => {
    expect(await threadInBoundary(env, accessAuth, { mailboxId: "mb-support" })).toBe(true);
    expect(await threadInBoundary(env, accessAuth, { mailboxId: "mb-billing" })).toBe(true);
  });

  it("confines a mailbox-scoped token to its own mailbox", async () => {
    expect(await threadInBoundary(env, supportMailboxAuth, { mailboxId: "mb-support" })).toBe(true);
    expect(await threadInBoundary(env, supportMailboxAuth, { mailboxId: "mb-billing" })).toBe(false);
  });

  it("confines a Product/Domain-scoped token to mailboxes in that domain", async () => {
    expect(await threadInBoundary(env, supportDomainAuth, { mailboxId: "mb-support" })).toBe(true);
    expect(await threadInBoundary(env, supportDomainAuth, { mailboxId: "mb-billing" })).toBe(false);
  });

  it("rejects a domain-scoped token when the mailbox row is unknown", async () => {
    expect(await threadInBoundary(env, supportDomainAuth, { mailboxId: "mb-ghost" })).toBe(false);
  });

  it("rejects a mailbox-scoped token for a mailbox with no resolvable Product/Domain", async () => {
    // A mailbox whose parent is null is not resolvable into any domain; a
    // domain-scoped token must not pass.
    const db = drizzle(d1);
    const now = new Date();
    await db.insert(mailboxes).values({
      id: "mb-orphan",
      address: "orphan@example.com",
      name: "Orphan",
      color: "#445566",
      active: true,
      productDomainId: null,
      createdAt: now,
      updatedAt: now,
    });
    expect(await threadInBoundary(env, supportDomainAuth, { mailboxId: "mb-orphan" })).toBe(false);
  });
});