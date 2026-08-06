import { Miniflare } from "miniflare";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { mailboxes, messageRoutes, messages, productDomains, threads } from "./db/schema";
import { resolveMailboxIngress, resolveThreadCandidates } from "./email-resolver";

describe("email resolver", () => {
  let mf: Miniflare;
  let db: ReturnType<typeof drizzle>;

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
    const d1 = await mf.getD1Database("DB");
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
    db = drizzle(d1);

    const now = new Date();
    await db.insert(productDomains).values([
      { id: "pd-support", name: "Atlas Support", color: "#ef6c35", routingOnboarded: true, sendingOnboarded: true, active: true, createdAt: now, updatedAt: now },
      { id: "pd-hello", name: "Orbit Studio", color: "#2d6cdf", routingOnboarded: true, sendingOnboarded: true, active: true, createdAt: now, updatedAt: now },
      { id: "pd-routing-off", name: "Routing Disabled", color: "#000000", routingOnboarded: false, sendingOnboarded: false, active: true, createdAt: now, updatedAt: now },
    ]);
    await db.insert(mailboxes).values([
      { id: "support", address: "support@example.com", name: "Atlas Support", color: "#ef6c35", active: true, productDomainId: "pd-support", createdAt: now, updatedAt: now },
      { id: "hello", address: "hello@example.com", name: "Orbit Studio", color: "#2d6cdf", active: true, productDomainId: "pd-hello", createdAt: now, updatedAt: now },
    ]);
    await db.insert(threads).values({
      id: "thread_w",
      mailboxId: "support",
      subject: "Webhook retries",
      participantAddress: "maya@northwind.dev",
      unread: true,
      messageCount: 2,
      updatedAt: now,
      createdAt: now,
    });
    await db.insert(messages).values({
      id: "msg_w_1",
      threadId: "thread_w",
      mailboxId: "support",
      direction: "inbound",
      fromAddress: "maya@northwind.dev",
      toAddress: "support@example.com",
      subject: "Webhook retries",
      textBody: "Hello",
      providerMessageId: "<welcome-1@northwind.dev>",
      dedupeKey: "seed:welcome:1",
      status: "received",
      occurredAt: now,
    });
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it("resolves an exact normalized enabled mailbox to the ingress agent", async () => {
    const result = await resolveMailboxIngress(db, "Support@Example.COM");
    expect(result).toEqual({ agentName: "EmailAgent", agentId: "support" });
  });

  it("returns null for an unknown recipient", async () => {
    expect(await resolveMailboxIngress(db, "nobody@example.com")).toBeNull();
  });

  it("returns null for a disabled mailbox even with an exact normalized address", async () => {
    await db.insert(mailboxes).values({
      id: "disabled",
      address: "disabled@example.com",
      name: "Disabled",
      color: "#000000",
      active: false,
      productDomainId: "pd-support",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    expect(await resolveMailboxIngress(db, "Disabled@Example.COM")).toBeNull();
  });

  it("returns null when the owning Product/Domain is disabled", async () => {
    await db.insert(mailboxes).values({
      id: "parent-disabled",
      address: "parent-disabled@example.com",
      name: "Parent Disabled",
      color: "#000000",
      active: true,
      productDomainId: "pd-hello",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.update(productDomains).set({ active: false }).where(eq(productDomains.id, "pd-hello"));
    expect(await resolveMailboxIngress(db, "parent-disabled@example.com")).toBeNull();
    await db.update(productDomains).set({ active: true }).where(eq(productDomains.id, "pd-hello"));
  });

  it("returns null when the owning Product/Domain has routing not onboarded", async () => {
    await db.insert(mailboxes).values({
      id: "routing-off",
      address: "routing-off@example.com",
      name: "Routing Off",
      color: "#000000",
      active: true,
      productDomainId: "pd-routing-off",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    expect(await resolveMailboxIngress(db, "routing-off@example.com")).toBeNull();
  });

  it("returns null for an orphan mailbox with a null parent", async () => {
    await db.insert(mailboxes).values({
      id: "orphan",
      address: "orphan@example.com",
      name: "Orphan",
      color: "#000000",
      active: true,
      productDomainId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    expect(await resolveMailboxIngress(db, "orphan@example.com")).toBeNull();
  });

  it("resolves In-Reply-To first through the legacy messages table", async () => {
    const threadId = await resolveThreadCandidates(db, "support", ["<welcome-1@northwind.dev>"]);
    expect(threadId).toBe("thread_w");
  });

  it("resolves through the message_routes projection when present", async () => {
    await db.insert(messageRoutes).values({
      mailboxId: "support",
      routingKey: "<welcome-2@example.com>",
      threadId: "thread_w",
      messageId: "msg_w_1",
      updatedAt: new Date(),
    });
    const threadId = await resolveThreadCandidates(db, "support", ["<welcome-2@example.com>", "<welcome-1@northwind.dev>"]);
    expect(threadId).toBe("thread_w");
  });

  it("checks candidates in precedence order (first match wins)", async () => {
    await db.insert(threads).values({
      id: "thread_hello",
      mailboxId: "hello",
      subject: "Other",
      participantAddress: "other@example.com",
      unread: false,
      messageCount: 1,
      updatedAt: new Date(),
      createdAt: new Date(),
    });
    await db.insert(messageRoutes).values({
      mailboxId: "hello",
      routingKey: "<other@example.com>",
      threadId: "thread_hello",
      messageId: null,
      updatedAt: new Date(),
    });
    // First candidate missing, second matches -> still resolves.
    const threadId = await resolveThreadCandidates(db, "hello", ["<missing@x>", "<other@example.com>"]);
    expect(threadId).toBe("thread_hello");
  });

  it("returns null when no candidate matches and stays mailbox-scoped", async () => {
    // The route exists for mailbox "hello" but we query mailbox "support".
    const threadId = await resolveThreadCandidates(db, "support", ["<other@example.com>"]);
    expect(threadId).toBeNull();
  });
});