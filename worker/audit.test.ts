import { Miniflare } from "miniflare";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { recordReplyAudit } from "./audit";
import { auditEvents, mailboxes, messages, threads } from "./db/schema";

describe("recordReplyAudit", () => {
  let mf: Miniflare;
  let db: ReturnType<typeof drizzle>;

  const actor = { subject: "alice@example.com", email: "alice@example.com" };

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
      "CREATE TABLE mailboxes (id TEXT PRIMARY KEY, address TEXT NOT NULL UNIQUE, name TEXT NOT NULL, color TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, product_domain_id TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()));",
    );
    await d1.exec(
      "CREATE TABLE threads (id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL REFERENCES mailboxes(id), subject TEXT NOT NULL, participant_name TEXT, participant_address TEXT NOT NULL, preview TEXT NOT NULL DEFAULT '', unread INTEGER NOT NULL DEFAULT 1, message_count INTEGER NOT NULL DEFAULT 1, agent_name TEXT, status TEXT NOT NULL DEFAULT 'active', agent_content_revision INTEGER NOT NULL DEFAULT 0, agent_state_revision INTEGER NOT NULL DEFAULT 0, projection_sequence INTEGER NOT NULL DEFAULT 0, search_index_revision INTEGER NOT NULL DEFAULT 0, search_status TEXT NOT NULL DEFAULT 'not_indexed', tombstone_thread_id TEXT, updated_at INTEGER NOT NULL DEFAULT (unixepoch()), created_at INTEGER NOT NULL DEFAULT (unixepoch()));",
    );
    await d1.exec(
      "CREATE TABLE messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, mailbox_id TEXT NOT NULL REFERENCES mailboxes(id), direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')), from_address TEXT NOT NULL, to_address TEXT NOT NULL, subject TEXT NOT NULL, text_body TEXT NOT NULL DEFAULT '', provider_message_id TEXT, in_reply_to TEXT, dedupe_key TEXT NOT NULL, object_key TEXT, status TEXT NOT NULL CHECK (status IN ('received', 'pending', 'sent', 'failed')), occurred_at INTEGER NOT NULL DEFAULT (unixepoch()), UNIQUE (mailbox_id, dedupe_key));",
    );
    await d1.exec(
      "CREATE TABLE audit_events (id TEXT PRIMARY KEY, actor_subject TEXT NOT NULL, actor_email TEXT NOT NULL, action TEXT NOT NULL, mailbox_id TEXT REFERENCES mailboxes(id) ON DELETE SET NULL, thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL, message_id TEXT REFERENCES messages(id) ON DELETE SET NULL, canonical_message_id TEXT, idempotency_key TEXT, metadata TEXT, occurred_at INTEGER NOT NULL DEFAULT (unixepoch()), UNIQUE (mailbox_id, action, idempotency_key));",
    );
    await d1.exec("CREATE INDEX audit_events_action_time ON audit_events(action, occurred_at DESC);");
    await d1.exec("CREATE INDEX audit_events_actor_time ON audit_events(actor_subject, occurred_at DESC);");
    db = drizzle(d1);

    const now = new Date();
    await db.insert(mailboxes).values({
      id: "support",
      address: "support@example.com",
      name: "Atlas Support",
      color: "#ef6c35",
      active: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(threads).values({
      id: "thread_1",
      mailboxId: "support",
      subject: "Account question",
      participantAddress: "maya@example.net",
      preview: "",
      unread: true,
      messageCount: 1,
      updatedAt: now,
      createdAt: now,
    });
    await db.insert(messages).values({
      id: "msg_out_1",
      threadId: "thread_1",
      mailboxId: "support",
      direction: "outbound",
      fromAddress: "support@example.com",
      toAddress: "maya@example.net",
      subject: "Re: Account question",
      textBody: "Sure, happy to help.",
      dedupeKey: "outbound:key-1",
      status: "sent",
      occurredAt: now,
    });
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it("records a successful reply audit with the authenticated actor", async () => {
    await recordReplyAudit(db, {
      actor,
      mailboxId: "support",
      threadId: "thread_1",
      messageId: "msg_out_1",
      idempotencyKey: "key-1",
      providerMessageId: "<sent-1@example.com>",
    });

    const [row] = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.idempotencyKey, "key-1"), eq(auditEvents.action, "reply.sent")));
    expect(row).toBeDefined();
    expect(row?.actorSubject).toBe("alice@example.com");
    expect(row?.actorEmail).toBe("alice@example.com");
    expect(row?.action).toBe("reply.sent");
    expect(row?.mailboxId).toBe("support");
    expect(row?.threadId).toBe("thread_1");
    expect(row?.messageId).toBe("msg_out_1");
    expect(row?.metadata).toContain("sent-1");
  });

  it("does not create a duplicate audit record for the same idempotency key", async () => {
    await recordReplyAudit(db, {
      actor,
      mailboxId: "support",
      threadId: "thread_1",
      messageId: "msg_out_1",
      idempotencyKey: "key-1",
      providerMessageId: "<sent-1@example.com>",
    });

    const rows = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.idempotencyKey, "key-1"), eq(auditEvents.action, "reply.sent")));
    expect(rows).toHaveLength(1);
  });

  it("allows distinct idempotency keys to record separately with their own actor", async () => {
    await recordReplyAudit(db, {
      actor: { subject: "bob@example.com", email: "bob@example.com" },
      mailboxId: "support",
      threadId: "thread_1",
      messageId: "msg_out_1",
      idempotencyKey: "key-2",
      providerMessageId: "<sent-2@example.com>",
    });

    const [row] = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.idempotencyKey, "key-2"), eq(auditEvents.action, "reply.sent")));
    expect(row?.actorEmail).toBe("bob@example.com");
    expect(row?.actorSubject).toBe("bob@example.com");
  });
});
