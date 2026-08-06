import { Miniflare } from "miniflare";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAdminRouter, AdminConflict, assertMailboxDeletable, assertProductDomainDeletable } from "./admin";
import type { AuthContext } from "./token-auth";
import { auditEvents, mailboxes, productDomains, threads } from "./db/schema";

type TestEnv = {
  Bindings: { DB: D1Database };
  Variables: { actor: { subject: string; email: string }; auth: AuthContext };
};

const accessAuth: AuthContext = {
  identity: { subject: "admin@example.com", email: "admin@example.com" },
  kind: "access",
  scopes: [],
  boundary: { productDomainId: null, mailboxId: null },
  expiresAt: null,
};

describe("Product/Domain + mailbox administration", () => {
  let mf: Miniflare;
  let db: ReturnType<typeof drizzle>;
  let app: Hono<TestEnv>;
  let d1: D1Database;

  const actor = { subject: "admin@example.com", email: "admin@example.com" };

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
    await d1.exec(
      "CREATE TABLE threads (id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL REFERENCES mailboxes(id), subject TEXT NOT NULL, participant_name TEXT, participant_address TEXT NOT NULL, preview TEXT NOT NULL DEFAULT '', unread INTEGER NOT NULL DEFAULT 1, message_count INTEGER NOT NULL DEFAULT 1, agent_name TEXT, status TEXT NOT NULL DEFAULT 'active', agent_content_revision INTEGER NOT NULL DEFAULT 0, agent_state_revision INTEGER NOT NULL DEFAULT 0, projection_sequence INTEGER NOT NULL DEFAULT 0, search_index_revision INTEGER NOT NULL DEFAULT 0, search_status TEXT NOT NULL DEFAULT 'not_indexed', tombstone_thread_id TEXT, updated_at INTEGER NOT NULL DEFAULT (unixepoch()), created_at INTEGER NOT NULL DEFAULT (unixepoch()));",
    );
    await d1.exec(
      "CREATE TABLE messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, mailbox_id TEXT NOT NULL REFERENCES mailboxes(id), direction TEXT NOT NULL, from_address TEXT NOT NULL, to_address TEXT NOT NULL, subject TEXT NOT NULL, text_body TEXT NOT NULL DEFAULT '', provider_message_id TEXT, in_reply_to TEXT, dedupe_key TEXT NOT NULL, object_key TEXT, status TEXT NOT NULL, occurred_at INTEGER NOT NULL DEFAULT (unixepoch()), UNIQUE (mailbox_id, dedupe_key));",
    );
    await d1.exec(
      "CREATE TABLE message_routes (mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE, routing_key TEXT NOT NULL, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, message_id TEXT, updated_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY (mailbox_id, routing_key));",
    );
    await d1.exec(
      "CREATE TABLE outbound_routes (provider_message_id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, message_id TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));",
    );
    await d1.exec(
      "CREATE TABLE inbound_objects (object_key TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE, thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL, dedupe_key TEXT, processing_state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()));",
    );
    await d1.exec(
      "CREATE TABLE audit_events (id TEXT PRIMARY KEY, actor_subject TEXT NOT NULL, actor_email TEXT NOT NULL, action TEXT NOT NULL, mailbox_id TEXT REFERENCES mailboxes(id) ON DELETE SET NULL, thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL, message_id TEXT REFERENCES messages(id) ON DELETE SET NULL, canonical_message_id TEXT, idempotency_key TEXT, metadata TEXT, occurred_at INTEGER NOT NULL DEFAULT (unixepoch()), UNIQUE (mailbox_id, action, idempotency_key));",
    );
    await d1.exec("CREATE INDEX audit_events_action_time ON audit_events(action, occurred_at DESC);");
    await d1.exec("CREATE INDEX audit_events_actor_time ON audit_events(actor_subject, occurred_at DESC);");

    db = drizzle(d1);

    // Mount the admin router behind a middleware that supplies the verified actor
    // (the Worker's `/api/*` auth middleware does this in production).
    app = new Hono<TestEnv>();
    app.use("/admin/*", async (context, next) => {
      context.set("actor", actor);
      context.set("auth", accessAuth);
      await next();
    });
    app.route("/admin", createAdminRouter());

    const now = new Date();
    await db.insert(productDomains).values([
      { id: "pd-a", name: "Alpha", color: "#EF6C35", routingOnboarded: true, sendingOnboarded: true, active: true, createdAt: now, updatedAt: now },
      { id: "pd-b", name: "Beta", color: "#2D6CDF", routingOnboarded: false, sendingOnboarded: false, active: true, createdAt: now, updatedAt: now },
    ]);
    await db.insert(mailboxes).values({
      id: "mb-1",
      address: "support@example.com",
      name: "Support",
      color: "#EF6C35",
      active: true,
      productDomainId: "pd-a",
      createdAt: now,
      updatedAt: now,
    });
  });

  afterAll(async () => {
    await mf.dispose();
  });

async function post(path: string, body: unknown) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }, { DB: d1 });
}

async function put(path: string, body: unknown) {
  return app.request(path, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }, { DB: d1 });
}

async function del(path: string) {
  return app.request(path, { method: "DELETE" }, { DB: d1 });
}

async function get(path: string) {
  return app.request(path, { method: "GET" }, { DB: d1 });
}

  it("lists Product/Domains including disabled rows", async () => {
    const res = await get("/admin/product-domains");
    expect(res.status).toBe(200);
    const rows = (await res.json()) as Array<{ id: string; name: string; mailboxCount: number }>;
    expect(rows.some((r) => r.id === "pd-a")).toBe(true);
    expect(rows.some((r) => r.id === "pd-b")).toBe(true);
    expect(rows.find((r) => r.id === "pd-a")?.mailboxCount).toBe(1);
  });

  it("creates a Product/Domain with a random id and audits the action", async () => {
    const res = await post("/admin/product-domains", {
      name: "Gamma",
      color: "#12AB34",
      routingOnboarded: true,
      sendingOnboarded: false,
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect(id).toBeTruthy();
    const [row] = await db.select({ color: productDomains.color }).from(productDomains).where(eq(productDomains.id, id));
    // Color normalized to uppercase.
    expect(row?.color).toBe("#12AB34");

    const [audit] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "product_domain.create"));
    expect(audit?.actorSubject).toBe("admin@example.com");
    expect(audit?.actorEmail).toBe("admin@example.com");
    expect(audit?.metadata).toContain("Gamma");
  });

  it("rejects an invalid color on Product/Domain create", async () => {
    const res = await post("/admin/product-domains", { name: "Bad", color: "orange" });
    expect(res.status).toBe(400);
  });

  it("enables/disables a Product/Domain and audits the flip", async () => {
    const disable = await put("/admin/product-domains/pd-b", { active: false });
    expect(disable.status).toBe(200);
    const [row] = await db.select({ active: productDomains.active }).from(productDomains).where(eq(productDomains.id, "pd-b"));
    expect(row?.active).toBe(false);
    const [audit] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "product_domain.disable"));
    // productDomainId is stored in the metadata JSON (audit_events has no
    // dedicated product_domain_id column).
    expect(JSON.parse(audit?.metadata ?? "{}")?.productDomainId).toBe("pd-b");
  });

  it("preserves omitted readiness and DNS flags during partial updates", async () => {
    expect((await put("/admin/product-domains/pd-b", { sendingOnboarded: true })).status).toBe(200);
    expect((await put("/admin/product-domains/pd-b", { routingOnboarded: true })).status).toBe(200);
    expect((await put("/admin/product-domains/pd-b", { spfVerified: true })).status).toBe(200);
    expect((await put("/admin/product-domains/pd-b", { dkimVerified: true })).status).toBe(200);

    const [row] = await db
      .select({
        routingOnboarded: productDomains.routingOnboarded,
        sendingOnboarded: productDomains.sendingOnboarded,
        spfVerified: productDomains.spfVerified,
        dkimVerified: productDomains.dkimVerified,
        dmarcVerified: productDomains.dmarcVerified,
      })
      .from(productDomains)
      .where(eq(productDomains.id, "pd-b"));

    expect(row).toEqual({
      routingOnboarded: true,
      sendingOnboarded: true,
      spfVerified: true,
      dkimVerified: true,
      dmarcVerified: false,
    });
  });

  it("rejects deleting a Product/Domain that still has child mailboxes", async () => {
    const res = await del("/admin/product-domains/pd-a");
    expect(res.status).toBe(409);
    // The mailbox and its Product/Domain remain.
    const [mailbox] = await db.select({ id: mailboxes.id }).from(mailboxes).where(eq(mailboxes.id, "mb-1"));
    expect(mailbox?.id).toBe("mb-1");
  });

  it("allows deleting an empty Product/Domain", async () => {
    const res = await del("/admin/product-domains/pd-b");
    expect(res.status).toBe(200);
    const [row] = await db.select({ id: productDomains.id }).from(productDomains).where(eq(productDomains.id, "pd-b"));
    expect(row).toBeUndefined();
  });

  it("creates a mailbox under an existing Product/Domain with normalized lowercased address", async () => {
    const res = await post("/admin/mailboxes", {
      address: "Sales@Example.com",
      name: "Sales",
      color: "#ABCDEF",
      productDomainId: "pd-a",
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const [row] = await db
      .select({ address: mailboxes.address, productDomainId: mailboxes.productDomainId })
      .from(mailboxes)
      .where(eq(mailboxes.id, id));
    expect(row?.address).toBe("sales@example.com");
    expect(row?.productDomainId).toBe("pd-a");
  });

  it("rejects a duplicate normalized mailbox address", async () => {
    const res = await post("/admin/mailboxes", {
      address: "SUPPORT@example.com",
      name: "Dup",
      color: "#ABCDEF",
      productDomainId: "pd-a",
    });
    expect(res.status).toBe(409);
  });

  it("rejects creating a mailbox with a missing Product/Domain", async () => {
    const res = await post("/admin/mailboxes", {
      address: "missing@example.com",
      name: "Missing",
      color: "#ABCDEF",
      productDomainId: "does-not-exist",
    });
    expect(res.status).toBe(404);
  });

  it("disables a mailbox and audits the action", async () => {
    const res = await put("/admin/mailboxes/mb-1", { active: false });
    expect(res.status).toBe(200);
    expect((await put("/admin/mailboxes/mb-1", { name: "Renamed support" })).status).toBe(200);
    const [row] = await db
      .select({ active: mailboxes.active, name: mailboxes.name })
      .from(mailboxes)
      .where(eq(mailboxes.id, "mb-1"));
    expect(row).toEqual({ active: false, name: "Renamed support" });
    const [audit] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "mailbox.disable"));
    expect(audit?.mailboxId ?? null).toBe("mb-1");
  });

  it("rejects deleting a mailbox that owns threads", async () => {
    const now = new Date();
    await db.insert(threads).values({
      id: "thread-admin",
      mailboxId: "mb-1",
      subject: "Existing thread",
      participantAddress: "maya@example.net",
      unread: true,
      messageCount: 1,
      updatedAt: now,
      createdAt: now,
    });
    const res = await del("/admin/mailboxes/mb-1");
    expect(res.status).toBe(409);
    const [row] = await db.select({ id: mailboxes.id }).from(mailboxes).where(eq(mailboxes.id, "mb-1"));
    expect(row?.id).toBe("mb-1");
  });
});

describe("admin deletion conflict helpers", () => {
  it("throws for a mailbox with threads or operational rows", () => {
    expect(() => assertMailboxDeletable(1, 0)).toThrow(AdminConflict);
    expect(() => assertMailboxDeletable(0, 1)).toThrow(AdminConflict);
    expect(() => assertMailboxDeletable(0, 0)).not.toThrow();
  });

  it("throws for a Product/Domain with child mailboxes", () => {
    expect(() => assertProductDomainDeletable(1)).toThrow(AdminConflict);
    expect(() => assertProductDomainDeletable(0)).not.toThrow();
  });
});

describe("bounded config token admin boundary enforcement", () => {
  let mf: Miniflare;
  let d1: D1Database;
  let boundedApp: Hono<TestEnv>;
  let adminDb: ReturnType<typeof drizzle>;

  const domainAuth: AuthContext = {
    identity: { subject: "domain-bot", email: "bot@example.com" },
    kind: "token",
    scopes: ["config:manage"],
    boundary: { productDomainId: "pd-a", mailboxId: null },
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
    await d1.exec(
      "CREATE TABLE threads (id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL REFERENCES mailboxes(id), subject TEXT NOT NULL, participant_name TEXT, participant_address TEXT NOT NULL, preview TEXT NOT NULL DEFAULT '', unread INTEGER NOT NULL DEFAULT 1, message_count INTEGER NOT NULL DEFAULT 1, agent_name TEXT, status TEXT NOT NULL DEFAULT 'active', agent_content_revision INTEGER NOT NULL DEFAULT 0, agent_state_revision INTEGER NOT NULL DEFAULT 0, projection_sequence INTEGER NOT NULL DEFAULT 0, search_index_revision INTEGER NOT NULL DEFAULT 0, search_status TEXT NOT NULL DEFAULT 'not_indexed', tombstone_thread_id TEXT, updated_at INTEGER NOT NULL DEFAULT (unixepoch()), created_at INTEGER NOT NULL DEFAULT (unixepoch()));",
    );
    await d1.exec(
      "CREATE TABLE messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, mailbox_id TEXT NOT NULL REFERENCES mailboxes(id), direction TEXT NOT NULL, from_address TEXT NOT NULL, to_address TEXT NOT NULL, subject TEXT NOT NULL, text_body TEXT NOT NULL DEFAULT '', provider_message_id TEXT, in_reply_to TEXT, dedupe_key TEXT NOT NULL, object_key TEXT, status TEXT NOT NULL, occurred_at INTEGER NOT NULL DEFAULT (unixepoch()), UNIQUE (mailbox_id, dedupe_key));",
    );
    await d1.exec(
      "CREATE TABLE message_routes (mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE, routing_key TEXT NOT NULL, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, message_id TEXT, updated_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY (mailbox_id, routing_key));",
    );
    await d1.exec(
      "CREATE TABLE outbound_routes (provider_message_id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, message_id TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));",
    );
    await d1.exec(
      "CREATE TABLE inbound_objects (object_key TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE, thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL, dedupe_key TEXT, processing_state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()));",
    );
    await d1.exec(
      "CREATE TABLE audit_events (id TEXT PRIMARY KEY, actor_subject TEXT NOT NULL, actor_email TEXT NOT NULL, action TEXT NOT NULL, mailbox_id TEXT REFERENCES mailboxes(id) ON DELETE SET NULL, thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL, message_id TEXT REFERENCES messages(id) ON DELETE SET NULL, canonical_message_id TEXT, idempotency_key TEXT, metadata TEXT, occurred_at INTEGER NOT NULL DEFAULT (unixepoch()), UNIQUE (mailbox_id, action, idempotency_key));",
    );
    adminDb = drizzle(d1);

    boundedApp = new Hono<TestEnv>();
    boundedApp.use("/admin/*", async (context, next) => {
      context.set("actor", { subject: domainAuth.identity.subject, email: domainAuth.identity.email });
      context.set("auth", domainAuth);
      await next();
    });
    boundedApp.route("/admin", createAdminRouter());

    const now = new Date();
    await adminDb.insert(productDomains).values([
      { id: "pd-a", name: "Alpha", color: "#EF6C35", routingOnboarded: true, sendingOnboarded: true, active: true, createdAt: now, updatedAt: now },
      { id: "pd-b", name: "Beta", color: "#2D6CDF", routingOnboarded: false, sendingOnboarded: false, active: true, createdAt: now, updatedAt: now },
    ]);
    await adminDb.insert(mailboxes).values([
      { id: "mb-a", address: "support@example.com", name: "Support", color: "#EF6C35", active: true, productDomainId: "pd-a", createdAt: now, updatedAt: now },
      { id: "mb-b", address: "hello@example.com", name: "Hello", color: "#2D6CDF", active: true, productDomainId: "pd-b", createdAt: now, updatedAt: now },
    ]);
  });

  afterAll(async () => {
    await mf.dispose();
  });

  async function get(path: string) {
    return boundedApp.request(path, { method: "GET" }, { DB: d1 });
  }
  async function post(path: string, body: unknown) {
    return boundedApp.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }, { DB: d1 });
  }
  async function put(path: string, body: unknown) {
    return boundedApp.request(path, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }, { DB: d1 });
  }
  async function del(path: string) {
    return boundedApp.request(path, { method: "DELETE" }, { DB: d1 });
  }

  it("lists only the token's Product/Domain and its mailboxes", async () => {
    const domains = await get("/admin/product-domains");
    expect(domains.status).toBe(200);
    const domainRows = (await domains.json()) as Array<{ id: string }>;
    expect(domainRows.map((r) => r.id)).toEqual(["pd-a"]);

    const mailboxes = await get("/admin/mailboxes");
    expect(mailboxes.status).toBe(200);
    const mailboxRows = (await mailboxes.json()) as Array<{ id: string }>;
    expect(mailboxRows.map((r) => r.id)).toEqual(["mb-a"]);
  });

  it("returns 404 reading/updating/deleting an out-of-boundary Product/Domain", async () => {
    expect((await get("/admin/product-domains/pd-b")).status).toBe(404);
    expect((await put("/admin/product-domains/pd-b", { name: "Beta2" })).status).toBe(404);
    expect((await del("/admin/product-domains/pd-b")).status).toBe(404);
  });

  it("allows managing its own Product/Domain", async () => {
    expect((await put("/admin/product-domains/pd-a", { name: "Alpha updated" })).status).toBe(200);
    expect((await get("/admin/product-domains/pd-a")).status).toBe(200);
  });

  it("forbids creating a Product/Domain or a mailbox in another domain", async () => {
    expect((await post("/admin/product-domains", { name: "Gamma", color: "#112233" })).status).toBe(403);
    expect(
      (await post("/admin/mailboxes", { address: "new@example.com", name: "New", color: "#112233", productDomainId: "pd-b" })).status,
    ).toBe(403);
  });

  it("allows creating a mailbox within its own Product/Domain", async () => {
    const res = await post("/admin/mailboxes", { address: "inside@example.com", name: "Inside", color: "#112233", productDomainId: "pd-a" });
    expect(res.status).toBe(201);
  });

  it("returns 404 managing a mailbox outside its boundary", async () => {
    expect((await put("/admin/mailboxes/mb-b", { active: false })).status).toBe(404);
    expect((await del("/admin/mailboxes/mb-b")).status).toBe(404);
  });
});
