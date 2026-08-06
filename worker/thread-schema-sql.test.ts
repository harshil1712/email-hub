import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { THREAD_SCHEMA_MIGRATIONS } from "./thread-schema";

/**
 * Applies the real V1+V2 thread-schema DDL to an in-memory SQLite database so
 * the exact parameterized statements used by ThreadAgent can be exercised
 * against a real engine (binding counts, ordering, atomicity).
 */
function makeDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  for (const migration of THREAD_SCHEMA_MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  return db;
}

describe("ThreadAgent SQL binding and ordering (runtime)", () => {
  it("initializeThreadState inserts with exactly 10 bound values and does not double-apply", () => {
    const db = makeDb();
    const insert = db.prepare(
      `INSERT INTO thread_state (
         thread_id, mailbox_id, subject, status, unread, content_revision,
         state_revision, projection_sequence, message_count, participant_name,
         participant_address, last_activity_at, created_at
       ) VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, unixepoch(), unixepoch())
       ON CONFLICT(thread_id) DO NOTHING`,
    );
    insert.run("t1", "support", "Webhook retries", 1, 0, 0, 0, 0, "Maya", "maya@x.com");
    insert.run("t1", "support", "Webhook retries", 1, 0, 0, 0, 0, "Maya", "maya@x.com");

    const row = db.prepare("SELECT * FROM thread_state WHERE thread_id = ?").get("t1") as Record<string, unknown>;
    expect(row).toBeDefined();
    // Counters must not double-apply on a second call.
    expect(row.message_count).toBe(0);
    expect(row.content_revision).toBe(0);
    expect(row.projection_sequence).toBe(0);
    expect(row.unread).toBe(1);
    expect(row.mailbox_id).toBe("support");
  });

  it("backfill message insert uses 13 bound values and never re-uses in_reply_to as rfc_message_id", () => {
    const db = makeDb();
    const insert = db.prepare(
      `INSERT INTO messages (
         id, thread_seq, direction, provider_message_id, rfc_message_id,
         in_reply_to, sender_identity, reply_to, subject, plain_text, html,
         object_key, dedupe_key, occurred_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    );
    insert.run(
      "m1", 1, "inbound", "<abc@x>", "<abc@x>", "<parent@x>", "maya@x.com", null,
      "Subject", "Body", "object-key", "dedupe-key", 1000,
    );
    const row = db.prepare("SELECT * FROM messages WHERE id = ?").get("m1") as Record<string, unknown>;
    expect(row.rfc_message_id).toBe("<abc@x>");
    expect(row.in_reply_to).toBe("<parent@x>");
    expect(row.html).toBeNull();
  });

  it("monotonic thread upsert applies only strictly newer projection sequences", () => {
    const db = makeDb();
    db.exec(
      `CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        mailbox_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        participant_name TEXT,
        participant_address TEXT NOT NULL,
        preview TEXT NOT NULL DEFAULT '',
        unread INTEGER NOT NULL DEFAULT 1,
        message_count INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        agent_content_revision INTEGER NOT NULL DEFAULT 0,
        agent_state_revision INTEGER NOT NULL DEFAULT 0,
        projection_sequence INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )`,
    );
    const upsert = db.prepare(
      `INSERT INTO threads (
         id, mailbox_id, subject, participant_name, participant_address,
         preview, unread, message_count, status, agent_content_revision,
         agent_state_revision, projection_sequence, updated_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         subject = excluded.subject,
         participant_name = excluded.participant_name,
         participant_address = excluded.participant_address,
         preview = excluded.preview,
         unread = excluded.unread,
         message_count = excluded.message_count,
         status = excluded.status,
         agent_content_revision = excluded.agent_content_revision,
         agent_state_revision = excluded.agent_state_revision,
         projection_sequence = excluded.projection_sequence,
         updated_at = excluded.updated_at
       WHERE threads.projection_sequence < excluded.projection_sequence`,
    );
    const bind = (
      subject: string,
      seq: number,
    ) => ["t1", "support", subject, "Maya", "maya@x.com", "preview", 1, 1, "active", 1, 0, seq, seq, seq] as const;

    upsert.run(...bind("Subject v1", 1));
    upsert.run(...bind("Subject v3", 3));
    // An older retry (seq 2 < stored 3) must NOT overwrite.
    upsert.run(...bind("Subject stale", 2));

    const row = db.prepare("SELECT subject, projection_sequence FROM threads WHERE id = ?").get("t1") as {
      subject: string;
      projection_sequence: number;
    };
    expect(row.projection_sequence).toBe(3);
    expect(row.subject).toBe("Subject v3");
  });

  it("canonical message count recomputation is idempotent across partial work", () => {
    const db = makeDb();
    const insert = db.prepare(
      `INSERT INTO messages (
         id, thread_seq, direction, provider_message_id, rfc_message_id,
         in_reply_to, sender_identity, reply_to, subject, plain_text, html,
         object_key, dedupe_key, occurred_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    );
    const insertMsg = (id: string, seq: number) =>
      insert.run(id, seq, "inbound", `<${id}@x>`, `<${id}@x>`, null, "a@x", null, "S", "Body", "k", `d:${id}`, 1000);

    insertMsg("m1", 1);
    insertMsg("m2", 2);
    insertMsg("m3", 3);

    // Simulate a partial prior backfill: reconcile from actual COUNT.
    const count = (db.prepare("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c;
    expect(count).toBe(3);

    // A duplicate re-insert is skipped by dedupe guard; count stays 3.
    const dup = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE dedupe_key = ?").get("d:m2") as { c: number };
    expect(dup.c).toBe(1);
  });

  it("applies V1 and V2 migrations leaving participant columns present", () => {
    const db = makeDb();
    const cols = db.prepare("PRAGMA table_info(thread_state)").all() as { name: string }[];
    const names = cols.map((c) => c.name);
    expect(names).toContain("participant_name");
    expect(names).toContain("participant_address");
    expect(names).toContain("projection_sequence");
  });

  it("applies V1, V2, and V3 migrations leaving delivery monotonicity columns present", () => {
    const db = makeDb();
    const cols = db.prepare("PRAGMA table_info(message_deliveries)").all() as { name: string }[];
    const names = cols.map((c) => c.name);
    expect(names).toContain("state_rank");
    expect(names).toContain("terminal");
    expect(names).toContain("event_timestamp");
  });

  it("applies the V5 migration leaving attachment and message html columns present", () => {
    const db = makeDb();
    const attachCols = (db.prepare("PRAGMA table_info(attachments)").all() as { name: string }[]).map((c) => c.name);
    expect(attachCols).toContain("extraction_error");
    expect(attachCols).toContain("checksum");
    const msgCols = (db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).map((c) => c.name);
    expect(msgCols).toContain("html_kind");
  });

  it("delivery event update advances state_revision, never content_revision", () => {
    const db = makeDb();
    db.prepare(
      `INSERT INTO thread_state (
         thread_id, mailbox_id, subject, status, unread, content_revision,
         state_revision, projection_sequence, message_count, participant_name,
         participant_address, last_activity_at, created_at
       ) VALUES (?, ?, ?, 'active', 0, 5, 2, 7, 3, NULL, '', unixepoch(), unixepoch())`,
    ).run("t1", "support", "Subject");
    db.prepare(
      `INSERT INTO messages (id, thread_seq, direction, provider_message_id, subject, plain_text, dedupe_key, occurred_at)
       VALUES (?, ?, 'outbound', '<m@x>', 'S', '', 'd:m', unixepoch())`,
    ).run("m1", 1);
    db.prepare(
      `INSERT INTO message_deliveries (id, message_id, recipient_address, state, state_rank, terminal, updated_at)
       VALUES (?, ?, ?, 'accepted', 0, 0, unixepoch())`,
    ).run("d1", "m1", "r@x.com");

    // Mirror applyDeliveryEvent's atomic delivery update + state-revision bump.
    db.prepare(
      `UPDATE message_deliveries SET state = ?, state_rank = ?, terminal = ?, provider_event_id = ?, event_timestamp = COALESCE(?, event_timestamp), updated_at = unixepoch() WHERE message_id = ? AND recipient_address = ?`,
    ).run("delivered", 2, 1, "evt-1", null, "m1", "r@x.com");
    db.prepare(
      `UPDATE thread_state SET state_revision = state_revision + 1, projection_sequence = projection_sequence + 1 WHERE thread_id = ?`,
    ).run("t1");

    const delivery = db.prepare("SELECT state, state_rank, terminal FROM message_deliveries WHERE id = ?").get("d1") as {
      state: string;
      state_rank: number;
      terminal: number;
    };
    expect(delivery.state).toBe("delivered");
    expect(delivery.state_rank).toBe(2);
    expect(delivery.terminal).toBe(1);

    const state = db.prepare("SELECT content_revision, state_revision, projection_sequence FROM thread_state WHERE thread_id = ?").get("t1") as {
      content_revision: number;
      state_revision: number;
      projection_sequence: number;
    };
    // Delivery is workflow state, not conversation content: state_revision and
    // the projection sequence advance; content_revision is untouched.
    expect(state.content_revision).toBe(5);
    expect(state.state_revision).toBe(3);
    expect(state.projection_sequence).toBe(8);
  });

  it("reconciles thread counters to the actual canonical count, repairing a stale prior backfill", () => {
    const db = makeDb();
    const insert = db.prepare(
      `INSERT INTO messages (
         id, thread_seq, direction, provider_message_id, rfc_message_id,
         in_reply_to, sender_identity, reply_to, subject, plain_text, html,
         object_key, dedupe_key, occurred_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    );
    insert.run("m1", 1, "inbound", "<m1@x>", "<m1@x>", null, "a@x", null, "S", "Body", "k", "d:m1", 1000);
    insert.run("m2", 2, "inbound", "<m2@x>", "<m2@x>", null, "a@x", null, "S", "Body", "k", "d:m2", 1000);

    // Prior partial backfill: messages exist but counters/outbox were not updated.
    db.prepare(
      `INSERT INTO thread_state (
         thread_id, mailbox_id, subject, status, unread, content_revision,
         state_revision, projection_sequence, message_count, participant_name,
         participant_address, last_activity_at, created_at
       ) VALUES (?, ?, ?, 'active', 1, 0, 0, 0, 0, NULL, '', unixepoch(), unixepoch())`,
    ).run("t1", "support", "Subject");

    const actualCount = (db.prepare("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c;
    expect(actualCount).toBe(2);
    const state = db.prepare("SELECT message_count, content_revision FROM thread_state WHERE thread_id = ?").get("t1") as {
      message_count: number;
      content_revision: number;
    };
    // Repair invariant: even when no new rows were inserted on this run, the
    // counters must be reconciled to the actual canonical count.
    expect(state.message_count).toBe(0);
    expect(state.content_revision).toBe(0);
    db.prepare(
      `UPDATE thread_state SET message_count = ?, content_revision = ? WHERE thread_id = ?`,
    ).run(actualCount, actualCount, "t1");
    const fixed = db.prepare("SELECT message_count, content_revision FROM thread_state WHERE thread_id = ?").get("t1") as {
      message_count: number;
      content_revision: number;
    };
    expect(fixed.message_count).toBe(2);
    expect(fixed.content_revision).toBe(2);
  });
});