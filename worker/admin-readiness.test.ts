import { Miniflare } from "miniflare";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createAdminRouter,
  deriveDeliveryReadinessStatus,
  mailboxAddressDomain,
} from "./admin";
import type { AuthContext } from "./token-auth";
import { deliveryEventReceipts, mailboxes, outboundRoutes, productDomains, threads } from "./db/schema";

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

const domainAuth: AuthContext = {
  identity: { subject: "domain-bot", email: "bot@example.com" },
  kind: "token",
  scopes: ["config:manage"],
  boundary: { productDomainId: "pd-a", mailboxId: null },
  expiresAt: null,
};

describe("delivery-readiness pure helpers", () => {
  it("extracts the domain from a normalized mailbox address", () => {
    expect(mailboxAddressDomain("support@example.com")).toBe("example.com");
    expect(mailboxAddressDomain("billing@sub.example.net")).toBe("sub.example.net");
    expect(mailboxAddressDomain("no-at-sign")).toBe("");
  });

  it("derives status from observable outbound/receipt counts without claiming automation", () => {
    expect(deriveDeliveryReadinessStatus({ outboundMessageCount: 0, eventCount: 0 })).toBe("no_outbound");
    expect(deriveDeliveryReadinessStatus({ outboundMessageCount: 2, eventCount: 0 })).toBe("awaiting_events");
    expect(deriveDeliveryReadinessStatus({ outboundMessageCount: 2, eventCount: 3 })).toBe("events_received");
    // Outbound exists and a receipt exists, even if the count is small.
    expect(deriveDeliveryReadinessStatus({ outboundMessageCount: 1, eventCount: 1 })).toBe("events_received");
  });
});

describe("GET /admin/delivery-readiness", () => {
  let mf: Miniflare;
  let d1: D1Database;
  let db: ReturnType<typeof drizzle>;
  let app: Hono<TestEnv>;
  let boundedApp: Hono<TestEnv>;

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
      "CREATE TABLE outbound_routes (provider_message_id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, message_id TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));",
    );
    await d1.exec(
      "CREATE TABLE delivery_event_receipts (event_id TEXT PRIMARY KEY, mailbox_id TEXT, thread_id TEXT, message_id TEXT, provider_message_id TEXT, recipient_address TEXT, delivery_state TEXT, state_rank INTEGER, terminal INTEGER, event_timestamp INTEGER, processing_state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()));",
    );
    db = drizzle(d1);

    app = new Hono<TestEnv>();
    app.use("/admin/*", async (context, next) => {
      context.set("actor", actor);
      context.set("auth", accessAuth);
      await next();
    });
    app.route("/admin", createAdminRouter());

    boundedApp = new Hono<TestEnv>();
    boundedApp.use("/admin/*", async (context, next) => {
      context.set("actor", { subject: domainAuth.identity.subject, email: domainAuth.identity.email });
      context.set("auth", domainAuth);
      await next();
    });
    boundedApp.route("/admin", createAdminRouter());

    const now = new Date();
    await db.insert(productDomains).values([
      // pd-a: sending onboarded -> its mailboxes are enabled sending domains.
      { id: "pd-a", name: "Alpha", color: "#EF6C35", routingOnboarded: true, sendingOnboarded: true, active: true, createdAt: now, updatedAt: now },
      // pd-b: NOT sending onboarded -> excluded entirely.
      { id: "pd-b", name: "Beta", color: "#2D6CDF", routingOnboarded: true, sendingOnboarded: false, active: true, createdAt: now, updatedAt: now },
      // pd-c: inactive -> excluded even with sending onboarded.
      { id: "pd-c", name: "Gamma", color: "#12AB34", sendingOnboarded: true, active: false, createdAt: now, updatedAt: now },
      // pd-e: sending onboarded and shares the example.com address domain with pd-a.
      { id: "pd-e", name: "Epsilon", color: "#7788AA", sendingOnboarded: true, active: true, createdAt: now, updatedAt: now },
    ]);
    await db.insert(mailboxes).values([
      { id: "mb-a1", address: "support@example.com", name: "Support", color: "#EF6C35", active: true, productDomainId: "pd-a", createdAt: now, updatedAt: now },
      { id: "mb-a2", address: "billing@example.com", name: "Billing", color: "#EF6C35", active: true, productDomainId: "pd-a", createdAt: now, updatedAt: now },
      { id: "mb-a3", address: "quiet@example.com", name: "Quiet", color: "#EF6C35", active: false, productDomainId: "pd-a", createdAt: now, updatedAt: now },
      { id: "mb-b1", address: "hello@example.org", name: "Hello", color: "#2D6CDF", active: true, productDomainId: "pd-b", createdAt: now, updatedAt: now },
      { id: "mb-c1", address: "ghost@inactive.test", name: "Ghost", color: "#12AB34", active: true, productDomainId: "pd-c", createdAt: now, updatedAt: now },
      // pd-e shares the example.com ADDRESS domain with pd-a so a readiness
      // filter must never mix the two Product/Domains' mailboxes/counts.
      { id: "mb-e1", address: "events@example.com", name: "Events", color: "#7788AA", active: true, productDomainId: "pd-e", createdAt: now, updatedAt: now },
    ]);
    await db.insert(threads).values([
      { id: "t-a1", mailboxId: "mb-a1", subject: "Thread 1", participantAddress: "casey@example.net", messageCount: 1, updatedAt: now, createdAt: now },
      { id: "t-a2", mailboxId: "mb-a2", subject: "Thread 2", participantAddress: "maya@example.net", messageCount: 1, updatedAt: now, createdAt: now },
      { id: "t-e1", mailboxId: "mb-e1", subject: "Thread 3", participantAddress: "mike@example.net", messageCount: 1, updatedAt: now, createdAt: now },
    ]);
    await db.insert(outboundRoutes).values([
      // example.com: mailboxes across pd-a (support + billing) and pd-e (events);
      // only support has receipts.
      { providerMessageId: "p-a1", mailboxId: "mb-a1", threadId: "t-a1", messageId: "m-a1", createdAt: now },
      { providerMessageId: "p-a2", mailboxId: "mb-a2", threadId: "t-a2", messageId: "m-a2", createdAt: now },
      { providerMessageId: "p-a3", mailboxId: "mb-a2", threadId: "t-a2", messageId: "m-a3", createdAt: now },
      { providerMessageId: "p-e1", mailboxId: "mb-e1", threadId: "t-e1", messageId: "m-e1", createdAt: now },
    ]);
    await db.insert(deliveryEventReceipts).values([
      {
        eventId: "evt-1",
        mailboxId: "mb-a1",
        threadId: "t-a1",
        messageId: "m-a1",
        providerMessageId: "p-a1",
        recipientAddress: "casey@example.net",
        deliveryState: "delivered",
        stateRank: 2,
        terminal: true,
        eventTimestamp: new Date(1_700_000_000_000),
        processingState: "complete",
        createdAt: new Date(1_700_000_000_000),
        updatedAt: new Date(1_700_000_000_000),
      },
    ]);
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it("returns queueName, manualSetup true, and exactly the six event suffixes", async () => {
    const res = await app.request("/admin/delivery-readiness", { method: "GET" }, { DB: d1 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      queueName: string;
      manualSetup: boolean;
      requiredEventTypes: string[];
    };
    expect(body.queueName).toBe("email-hub-email-events");
    expect(body.manualSetup).toBe(true);
    expect(body.requiredEventTypes).toEqual([
      "message.delivered",
      "message.deferred",
      "message.bounced",
      "message.failed",
      "message.rejected",
      "message.complained",
    ]);
  });

  it("groups enabled sending domains by mailbox address domain and derives status", async () => {
    const res = await app.request("/admin/delivery-readiness", { method: "GET" }, { DB: d1 });
    const body = (await res.json()) as {
      domains: Array<{
        domain: string;
        status: string;
        mailboxes: Array<{ id: string; address: string; name: string }>;
        outboundMessageCount: number;
        eventCount: number;
        lastEventAt: string | null;
      }>;
    };
    // Only pd-a/pd-e's active sending mailboxes qualify; pd-b/pd-c mailboxes are
    // excluded. Both share the example.com address domain and are grouped there.
    expect(body.domains.map((d) => d.domain)).toEqual(["example.com"]);

    const example = body.domains[0];
    expect(example.status).toBe("events_received");
    expect(example.mailboxes.map((m) => m.address).sort()).toEqual([
      "billing@example.com",
      "events@example.com",
      "support@example.com",
    ]);
    // Bounded mailbox info: id/address/name only.
    expect(Object.keys(example.mailboxes[0]).sort()).toEqual(["address", "id", "name"]);
    expect(example.outboundMessageCount).toBe(4);
    expect(example.eventCount).toBe(1);
    expect(example.lastEventAt).toBe("2023-11-14T22:13:20.000Z");
  });

  it("filters readiness to exactly one Product/Domain even when another shares the address domain", async () => {
    const pdA = await app.request(
      "/admin/delivery-readiness?productDomainId=pd-a",
      { method: "GET" },
      { DB: d1 },
    );
    const bodyA = (await pdA.json()) as {
      domains: Array<{
        mailboxes: Array<{ address: string }>;
        outboundMessageCount: number;
        eventCount: number;
      }>;
    };
    expect(bodyA.domains).toHaveLength(1);
    expect(bodyA.domains[0].mailboxes.map((m) => m.address).sort()).toEqual([
      "billing@example.com",
      "support@example.com",
    ]);
    // Counts include only pd-a's outbound routes, never pd-e's.
    expect(bodyA.domains[0].outboundMessageCount).toBe(3);
    expect(bodyA.domains[0].eventCount).toBe(1);

    const pdE = await app.request(
      "/admin/delivery-readiness?productDomainId=pd-e",
      { method: "GET" },
      { DB: d1 },
    );
    const bodyE = (await pdE.json()) as {
      domains: Array<{
        mailboxes: Array<{ address: string }>;
        outboundMessageCount: number;
        eventCount: number;
        status: string;
      }>;
    };
    expect(bodyE.domains).toHaveLength(1);
    expect(bodyE.domains[0].mailboxes.map((m) => m.address)).toEqual(["events@example.com"]);
    expect(bodyE.domains[0].outboundMessageCount).toBe(1);
    expect(bodyE.domains[0].eventCount).toBe(0);
    expect(bodyE.domains[0].status).toBe("awaiting_events");
  });

  it("returns empty (not leak) for an unknown or out-of-boundary productDomainId", async () => {
    // Unknown Product/Domain -> no mailboxes match.
    const unknown = await app.request(
      "/admin/delivery-readiness?productDomainId=does-not-exist",
      { method: "GET" },
      { DB: d1 },
    );
    const bodyUnknown = (await unknown.json()) as { domains: Array<unknown> };
    expect(unknown.status).toBe(200);
    expect(bodyUnknown.domains).toEqual([]);

    // A pd-a-scoped token requesting pd-e must NOT see pd-e's mailboxes.
    const outOfBound = await boundedApp.request(
      "/admin/delivery-readiness?productDomainId=pd-e",
      { method: "GET" },
      { DB: d1 },
    );
    const bodyOut = (await outOfBound.json()) as { domains: Array<unknown> };
    expect(outOfBound.status).toBe(200);
    expect(bodyOut.domains).toEqual([]);
    expect(JSON.stringify(bodyOut)).not.toContain("events@example.com");
  });

  it("derives awaiting_events when outbound exists but zero receipts", async () => {
    // Remove the only receipt to flip example.com to awaiting_events.
    await db.delete(deliveryEventReceipts).where(eq(deliveryEventReceipts.eventId, "evt-1"));
    const res = await app.request("/admin/delivery-readiness", { method: "GET" }, { DB: d1 });
    const body = (await res.json()) as {
      domains: Array<{ status: string; eventCount: number; lastEventAt: string | null }>;
    };
    expect(body.domains[0].status).toBe("awaiting_events");
    expect(body.domains[0].eventCount).toBe(0);
    expect(body.domains[0].lastEventAt).toBeNull();
  });

  it("derives no_outbound for an enabled domain with no outbound routes", async () => {
    const now = new Date();
    await db.insert(productDomains).values({
      id: "pd-d",
      name: "Delta",
      color: "#445566",
      sendingOnboarded: true,
      active: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(mailboxes).values({
      id: "mb-d1",
      address: "fresh@new.test",
      name: "Fresh",
      color: "#445566",
      active: true,
      productDomainId: "pd-d",
      createdAt: now,
      updatedAt: now,
    });
    const res = await app.request("/admin/delivery-readiness", { method: "GET" }, { DB: d1 });
    const body = (await res.json()) as {
      domains: Array<{ domain: string; status: string }>;
    };
    const fresh = body.domains.find((d) => d.domain === "new.test");
    expect(fresh?.status).toBe("no_outbound");
  });

  it("preserves token boundaries: a domain-scoped token sees only its domain", async () => {
    const res = await boundedApp.request("/admin/delivery-readiness", { method: "GET" }, { DB: d1 });
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as {
      domains: Array<{ domain: string; mailboxes: Array<{ address: string }> }>;
    };
    // pd-a's sending mailboxes live under example.com; the token sees only them
    // and never pd-e's events@example.com even though both share the address
    // domain.
    expect(body.domains.map((d) => d.domain)).toEqual(["example.com"]);
    expect(body.domains[0].mailboxes.map((m) => m.address).sort()).toEqual([
      "billing@example.com",
      "support@example.com",
    ]);
    expect(text).not.toContain("events@example.com");
  });

  it("never exposes recipient addresses or event bodies", async () => {
    const res = await app.request("/admin/delivery-readiness", { method: "GET" }, { DB: d1 });
    const text = await res.text();
    // Recipient addresses, event ids, and delivery-state rows are never exposed;
    // only counts, timestamps, mailbox identity, and the event-type suffixes.
    expect(text).not.toContain("casey@example.net");
    expect(text).not.toContain("evt-1");
    expect(text).not.toContain("delivery_state");
    expect(text).not.toContain("recipientAddress");
  });
});