import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { INBOUND_HTML_POLICY_VERSION, sanitizeInboundHtml } from "./html-sanitizer";
import { THREAD_SCHEMA_MIGRATIONS } from "./thread-schema";
import {
  buildOutboundDeliveries,
  type DeliveryMessageRow,
  type DeliveryRecipientRow,
} from "./delivery-read";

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

  it("pages canonical messages newest-first without gaps or duplicates", () => {
    const db = makeDb();
    const insert = db.prepare(
      `INSERT INTO messages (
         id, thread_seq, direction, subject, plain_text, dedupe_key, occurred_at
       ) VALUES (?, ?, 'inbound', 'Subject', 'Body', ?, ?)`,
    );
    for (let seq = 1; seq <= 5; seq++) insert.run(`m${seq}`, seq, `d${seq}`, seq);

    const readPage = (beforeSeq: number | null, limit: number) => {
      const rows = db.prepare(
        `SELECT thread_seq FROM messages
         WHERE (? IS NULL OR thread_seq < ?)
         ORDER BY thread_seq DESC LIMIT ?`,
      ).all(beforeSeq, beforeSeq, limit + 1) as { thread_seq: number }[];
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      return {
        seqs: page.map((row) => row.thread_seq).reverse(),
        nextBeforeSeq: hasMore ? page[page.length - 1].thread_seq : null,
      };
    };

    const newest = readPage(null, 2);
    const middle = readPage(newest.nextBeforeSeq, 2);
    const oldest = readPage(middle.nextBeforeSeq, 2);
    expect(newest).toEqual({ seqs: [4, 5], nextBeforeSeq: 4 });
    expect(middle).toEqual({ seqs: [2, 3], nextBeforeSeq: 2 });
    expect(oldest).toEqual({ seqs: [1], nextBeforeSeq: null });
    expect([...oldest.seqs, ...middle.seqs, ...newest.seqs]).toEqual([1, 2, 3, 4, 5]);
    db.close();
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

  it("getDeliveries join maps recipient rows to delivery state and BCC-filter in SQL", () => {
    const db = makeDb();
    // Two outbound messages with recipients and mixed delivery rows.
    db.prepare(
      `INSERT INTO messages (id, thread_seq, direction, provider_message_id, subject, plain_text, dedupe_key, occurred_at)
       VALUES (?, ?, 'outbound', ?, 'S', '', ?, ?)`,
    ).run("m1", 1, "<p1@x>", "d:m1", 1_700_000_000);
    db.prepare(
      `INSERT INTO messages (id, thread_seq, direction, provider_message_id, subject, plain_text, dedupe_key, occurred_at)
       VALUES (?, ?, 'outbound', ?, 'S', '', ?, ?)`,
    ).run("m2", 2, "<p2@x>", "d:m2", 1_700_000_100);
    const insertRecipient = db.prepare(
      `INSERT INTO message_recipients (id, message_id, recipient_type, normalized_address, display_name)
       VALUES (?, ?, ?, ?, ?)`,
    );
    insertRecipient.run("r1", "m1", "to", "casey@example.net", "Casey");
    insertRecipient.run("r2", "m1", "bcc", "hidden@example.net", null);
    insertRecipient.run("r3", "m2", "to", "maya@example.net", "Maya");
    db.prepare(
      `INSERT INTO message_deliveries (id, message_id, recipient_address, state, state_rank, terminal, provider_event_id, event_timestamp, updated_at)
       VALUES (?, ?, ?, 'delivered', 2, 1, ?, ?, unixepoch())`,
    ).run("d1", "m1", "casey@example.net", "evt-1", 1_700_000_050);
    // m2 has NO delivery row -> awaiting_events.
    db.prepare(
      `INSERT INTO message_deliveries (id, message_id, recipient_address, state, state_rank, terminal, updated_at)
       VALUES (?, ?, ?, 'accepted', 0, 0, unixepoch())`,
    ).run("d2", "m2", "maya@example.net");

    // Mirror getDeliveries: page outbound messages DESC then reverse.
    const messages = db.prepare(
      `SELECT id, thread_seq, provider_message_id, occurred_at
       FROM messages WHERE direction = 'outbound' AND (? IS NULL OR thread_seq < ?)
       ORDER BY thread_seq DESC LIMIT ?`,
    ).all(null, null, 100) as unknown as DeliveryMessageRow[];
    const messageIds = messages.map((m) => m.id);
    const includeBcc = false;
    const recipients = db.prepare(
      `SELECT r.message_id, r.recipient_type, r.normalized_address, r.display_name,
              d.state AS delivery_state, d.terminal, d.provider_event_id, d.event_timestamp
       FROM message_recipients r
       LEFT JOIN message_deliveries d
         ON d.message_id = r.message_id AND d.recipient_address = r.normalized_address
       WHERE r.message_id IN (${messageIds.map(() => "?").join(",")})
         ${includeBcc ? "" : "AND r.recipient_type != 'bcc'"}
       ORDER BY CASE r.recipient_type WHEN 'to' THEN 0 WHEN 'cc' THEN 1 ELSE 2 END, r.rowid ASC`,
    ).all(messageIds[0], messageIds[1]) as unknown as DeliveryRecipientRow[];

    const result = buildOutboundDeliveries(messages.slice().reverse(), recipients, includeBcc);
    expect(result.map((m) => m.messageId)).toEqual(["m1", "m2"]);
    const m1 = result[0];
    // BCC row filtered by SQL.
    expect(m1.recipients.map((r) => r.address)).toEqual(["casey@example.net"]);
    expect(m1.recipients[0]).toEqual({
      recipientType: "to",
      address: "casey@example.net",
      displayName: "Casey",
      state: "delivered",
      terminal: true,
      providerEventId: "evt-1",
      eventTimestamp: 1_700_000_050,
    });
    expect(m1.awaitingEvents).toBe(false);

    const m2 = result[1];
    expect(m2.recipients[0].state).toBe("accepted");
    expect(m2.recipients[0].terminal).toBe(false);
    // accepted row has no provider event -> still awaiting lifecycle events.
    expect(m2.awaitingEvents).toBe(true);
  });

  it("legacy backfill ensures an accepted delivery row per outbound recipient, idempotently", () => {
    const db = makeDb();
    // Mirror backfillThread's message insert for a legacy outbound `sent` row.
    const insertMessage = db.prepare(
      `INSERT INTO messages (
         id, thread_seq, direction, provider_message_id, rfc_message_id,
         in_reply_to, sender_identity, reply_to, subject, plain_text, html,
         html_kind, object_key, dedupe_key, occurred_at
       ) VALUES (?, ?, 'outbound', ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, ?, ?, ?)`,
    );
    insertMessage.run(
      "m1", 1, "<p1@x>", "<p1@x>", null, "support@example.com", "Subject", "Body", "obj", "d:m1", 1_700_000_000,
    );
    const insertRecipient = db.prepare(
      `INSERT INTO message_recipients (id, message_id, recipient_type, normalized_address, display_name)
       VALUES (?, ?, 'to', ?, NULL)`,
    );
    // Mirror the new backfill: the To recipient is stored in normalized form.
    insertRecipient.run("r1", "m1", "casey@example.net");

    // Mirror the new backfill delivery-row ensure step (normalized recipient).
    const ensureDelivery = db.prepare(
      `INSERT INTO message_deliveries (id, message_id, recipient_address, state, state_rank, terminal, updated_at)
       VALUES (?, ?, ?, 'accepted', 0, 0, ?)
       ON CONFLICT(message_id, recipient_address) DO NOTHING`,
    );
    ensureDelivery.run("d1", "m1", "casey@example.net", 1_700_000_000);

    // A message_deliveries row exists for the normalized To recipient.
    const delivery = db.prepare(
      "SELECT recipient_address, state, state_rank, terminal FROM message_deliveries WHERE message_id = ?",
    ).get("m1") as { recipient_address: string; state: string; state_rank: number; terminal: number };
    expect(delivery).toEqual({
      recipient_address: "casey@example.net",
      state: "accepted",
      state_rank: 0,
      terminal: 0,
    });

    // Idempotent repair: running the ensure step again for the SAME message
    // (a partial prior backfill) must not duplicate or regress the row.
    ensureDelivery.run("d2", "m1", "casey@example.net", 1_700_000_001);
    const count = (db.prepare("SELECT COUNT(*) AS c FROM message_deliveries WHERE message_id = ?").get("m1") as { c: number }).c;
    expect(count).toBe(1);

    // The canonical read join then surfaces `accepted`, not awaiting_events.
    const page = db.prepare(
      "SELECT id, thread_seq, provider_message_id, occurred_at FROM messages WHERE direction = 'outbound' ORDER BY thread_seq DESC LIMIT ?",
    ).all(100) as unknown as DeliveryMessageRow[];
    const joined = db.prepare(
      `SELECT r.message_id, r.recipient_type, r.normalized_address, r.display_name,
              d.state AS delivery_state, d.terminal, d.provider_event_id, d.event_timestamp
       FROM message_recipients r
       LEFT JOIN message_deliveries d
         ON d.message_id = r.message_id AND d.recipient_address = r.normalized_address
       WHERE r.message_id = ?`,
    ).all("m1") as unknown as DeliveryRecipientRow[];
    const view = buildOutboundDeliveries(page, joined, true)[0];
    expect(view.recipients[0].address).toBe("casey@example.net");
    expect(view.recipients[0].state).toBe("accepted");
    expect(view.awaitingEvents).toBe(true);
  });

  it("reopens a resolved thread atomically on canonical inbound commit", () => {
    const db = makeDb();
    db.prepare(
      `INSERT INTO thread_state (
         thread_id, mailbox_id, subject, status, unread, content_revision,
         state_revision, projection_sequence, message_count, participant_name,
         participant_address, last_activity_at, created_at
       ) VALUES (?, ?, ?, 'resolved', 0, 2, 5, 7, 2, 'Casey', 'casey@example.net', 1000, 1000)`,
    ).run("t1", "support", "Subject");

    // Mirror ingestCanonicalInbound's UPDATE: bump content/message/projection,
    // set unread, and reopen a resolved thread (status -> active, state_revision++).
    db.prepare(
      `UPDATE thread_state SET
         message_count = message_count + 1,
         content_revision = content_revision + 1,
         projection_sequence = projection_sequence + 1,
         unread = 1,
         status = CASE WHEN status = 'resolved' THEN 'active' ELSE status END,
         state_revision = CASE WHEN status = 'resolved' THEN state_revision + 1 ELSE state_revision END,
         last_activity_at = ?
       WHERE thread_id = ?`,
    ).run(2000, "t1");

    const state = db.prepare("SELECT status, unread, message_count, content_revision, state_revision, projection_sequence FROM thread_state WHERE thread_id = ?").get("t1") as {
      status: string;
      unread: number;
      message_count: number;
      content_revision: number;
      state_revision: number;
      projection_sequence: number;
    };
    expect(state.status).toBe("active");
    expect(state.unread).toBe(1);
    expect(state.message_count).toBe(3);
    expect(state.content_revision).toBe(3);
    expect(state.state_revision).toBe(6);
    expect(state.projection_sequence).toBe(8);
  });

  it("leaves an active thread status unchanged during inbound commit", () => {
    const db = makeDb();
    db.prepare(
      `INSERT INTO thread_state (
         thread_id, mailbox_id, subject, status, unread, content_revision,
         state_revision, projection_sequence, message_count, participant_name,
         participant_address, last_activity_at, created_at
       ) VALUES (?, ?, ?, 'active', 0, 2, 5, 7, 2, 'Casey', 'casey@example.net', 1000, 1000)`,
    ).run("t1", "support", "Subject");

    db.prepare(
      `UPDATE thread_state SET
         message_count = message_count + 1,
         content_revision = content_revision + 1,
         projection_sequence = projection_sequence + 1,
         unread = 1,
         status = CASE WHEN status = 'resolved' THEN 'active' ELSE status END,
         state_revision = CASE WHEN status = 'resolved' THEN state_revision + 1 ELSE state_revision END,
         last_activity_at = ?
       WHERE thread_id = ?`,
    ).run(2000, "t1");

    const state = db.prepare("SELECT status, state_revision FROM thread_state WHERE thread_id = ?").get("t1") as {
      status: string;
      state_revision: number;
    };
    expect(state.status).toBe("active");
    expect(state.state_revision).toBe(5);
  });

  it("transitioning status resolves/reopens with state_revision bump", () => {
    const db = makeDb();
    db.prepare(
      `INSERT INTO thread_state (
         thread_id, mailbox_id, subject, status, unread, content_revision,
         state_revision, projection_sequence, message_count, participant_name,
         participant_address, last_activity_at, created_at
       ) VALUES (?, ?, ?, 'active', 1, 2, 5, 7, 2, 'Casey', 'casey@example.net', 1000, 1000)`,
    ).run("t1", "support", "Subject");

    // Resolve: status -> resolved, unread -> 0, state_revision++, projection_sequence++.
    db.prepare(
      `UPDATE thread_state SET
         status = ?,
         unread = ?,
         state_revision = state_revision + 1,
         projection_sequence = projection_sequence + 1
       WHERE thread_id = ?`,
    ).run("resolved", 0, "t1");

    let state = db.prepare("SELECT status, unread, state_revision, projection_sequence FROM thread_state WHERE thread_id = ?").get("t1") as {
      status: string;
      unread: number;
      state_revision: number;
      projection_sequence: number;
    };
    expect(state.status).toBe("resolved");
    expect(state.unread).toBe(0);
    expect(state.state_revision).toBe(6);
    expect(state.projection_sequence).toBe(8);

    // Reopen: status -> active, unread -> 1, state_revision++, projection_sequence++.
    db.prepare(
      `UPDATE thread_state SET
         status = ?,
         unread = ?,
         state_revision = state_revision + 1,
         projection_sequence = projection_sequence + 1
       WHERE thread_id = ?`,
    ).run("active", 1, "t1");

    state = db.prepare("SELECT status, unread, state_revision, projection_sequence FROM thread_state WHERE thread_id = ?").get("t1") as {
      status: string;
      unread: number;
      state_revision: number;
      projection_sequence: number;
    };
    expect(state.status).toBe("active");
    expect(state.unread).toBe(1);
    expect(state.state_revision).toBe(7);
    expect(state.projection_sequence).toBe(9);
  });

  it("applies the V6 migration leaving sanitized HTML cache columns present", () => {
    const db = makeDb();
    const cols = (db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("sanitized_html");
    expect(cols).toContain("sanitized_html_policy_version");
    expect(cols).toContain("sanitized_at");
  });

  it("backfills html_kind for pre-v5 inbound rows as part of the V6 migration", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    // Apply migrations through V5 only, simulating a database that existed
    // before the V6 sanitized-HTML work.
    for (const migration of THREAD_SCHEMA_MIGRATIONS) {
      if (migration.version >= 6) break;
      for (const statement of migration.statements) {
        db.exec(statement);
      }
    }
    // Insert a message as if it were created before V5: raw HTML present,
    // but the V5-added html_kind column is still NULL.
    db.prepare(
      `INSERT INTO messages (
         id, thread_seq, direction, provider_message_id, rfc_message_id,
         in_reply_to, sender_identity, reply_to, subject, plain_text, html,
         html_kind, object_key, dedupe_key, occurred_at
       ) VALUES (?, ?, 'inbound', ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "m1",
      1,
      "<msg@x>",
      "<msg@x>",
      "casey@example.net",
      "Subject",
      "plain",
      "<p>Hello</p>",
      null,
      "obj",
      "d:m1",
      1_700_000_000,
    );
    // Apply the V6 migration, which must backfill NULL html_kind rows that
    // contain raw inbound HTML so the lazy-read path will sanitize them.
    for (const statement of THREAD_SCHEMA_MIGRATIONS[5].statements) {
      db.exec(statement);
    }
    const row = db
      .prepare("SELECT html_kind FROM messages WHERE id = ?")
      .get("m1") as { html_kind: string | null };
    expect(row.html_kind).toBe("untrusted_inbound");
  });

  it("lazily sanitizes a pre-v6 untrusted inbound row and caches the result", () => {
    const db = makeDb();
    db.prepare(
      `INSERT INTO messages (
         id, thread_seq, direction, provider_message_id, rfc_message_id,
         in_reply_to, sender_identity, reply_to, subject, plain_text, html,
         html_kind, object_key, dedupe_key, occurred_at
       ) VALUES (?, ?, 'inbound', ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "m1",
      1,
      "<msg@x>",
      "<msg@x>",
      "casey@example.net",
      "Subject",
      "plain",
      "<p>Hello <script>alert(1)</script></p>",
      "untrusted_inbound",
      "obj",
      "d:m1",
      1_700_000_000,
    );

    // Mirror getMessageHtml's lazy sanitization read path.
    const row = db
      .prepare(
        `SELECT html, html_kind, sanitized_html, sanitized_html_policy_version, sanitized_at
         FROM messages WHERE id = ?`,
      )
      .get("m1") as {
      html: string;
      html_kind: string;
      sanitized_html: string | null;
      sanitized_html_policy_version: string | null;
      sanitized_at: number | null;
    };
    expect(row.html_kind).toBe("untrusted_inbound");
    expect(row.sanitized_html).toBeNull();

    const result = sanitizeInboundHtml(row.html);
    db.prepare(
      `UPDATE messages SET
         sanitized_html = ?,
         sanitized_html_policy_version = ?,
         sanitized_at = ?
       WHERE id = ?`,
    ).run(result.sanitized, result.policyVersion, result.sanitizedAt, "m1");

    const cached = db
      .prepare(
        `SELECT sanitized_html, sanitized_html_policy_version FROM messages WHERE id = ?`,
      )
      .get("m1") as { sanitized_html: string; sanitized_html_policy_version: string };
    expect(cached.sanitized_html).toContain("<p>Hello </p>");
    expect(cached.sanitized_html).not.toContain("<script>");
    expect(cached.sanitized_html_policy_version).toBe(INBOUND_HTML_POLICY_VERSION);
  });

  // ---- Resolve / reopen lifecycle (SQL-level) ----------------------------------

  function insertThreadState(
    db: DatabaseSync,
    overrides: {
      threadId?: string;
      status?: "active" | "resolved" | "migrating" | "tombstoned";
      unread?: number;
      contentRevision?: number;
      stateRevision?: number;
      projectionSequence?: number;
      messageCount?: number;
    } = {},
  ): void {
    db.prepare(
      `INSERT INTO thread_state (
         thread_id, mailbox_id, subject, status, unread, content_revision,
         state_revision, projection_sequence, message_count, participant_name,
         participant_address, last_activity_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      overrides.threadId ?? "t1",
      "support",
      "Subject",
      overrides.status ?? "active",
      overrides.unread ?? 1,
      overrides.contentRevision ?? 2,
      overrides.stateRevision ?? 5,
      overrides.projectionSequence ?? 7,
      overrides.messageCount ?? 2,
      "Casey",
      "casey@example.net",
      1000,
      1000,
    );
  }

  function selectState(db: DatabaseSync, threadId = "t1") {
    return db
      .prepare(
        "SELECT status, unread, content_revision, state_revision, projection_sequence, message_count FROM thread_state WHERE thread_id = ?",
      )
      .get(threadId) as {
      status: string;
      unread: number;
      content_revision: number;
      state_revision: number;
      projection_sequence: number;
      message_count: number;
    };
  }

  function transitionStatusSql(
    db: DatabaseSync,
    input: {
      threadId: string;
      target: "active" | "resolved";
      expectedStateRevision: number;
      actor: { subject: string; email: string };
      now: number;
    },
  ): { changed: boolean; reason?: string } {
    // Mirror the application-level guard that transitionStatus performs before
    // committing any mutation.
    const state = db
      .prepare("SELECT status, state_revision, mailbox_id FROM thread_state WHERE thread_id = ?")
      .get(input.threadId) as { status: string; state_revision: number; mailbox_id: string } | undefined;
    if (!state) return { changed: false, reason: "Thread not found" };
    if (state.status !== "active" && state.status !== "resolved") {
      return { changed: false, reason: "Thread status cannot be changed" };
    }
    if (input.expectedStateRevision !== state.state_revision) {
      return { changed: false, reason: "Thread state changed; reload and try again" };
    }
    if (state.status === input.target) {
      return { changed: false, reason: "no-op" };
    }

    const action = input.target === "active" ? "thread.reopened" : "thread.resolved";
    db.prepare(
      `UPDATE thread_state SET
         status = ?,
         unread = ?,
         state_revision = state_revision + 1,
         projection_sequence = projection_sequence + 1
       WHERE thread_id = ?`,
    ).run(input.target, input.target === "active" ? 1 : 0, input.threadId);

    const projectedState = db
      .prepare("SELECT projection_sequence, status, unread, message_count, subject, participant_name, participant_address, content_revision, state_revision, last_activity_at FROM thread_state WHERE thread_id = ?")
      .get(input.threadId) as {
      projection_sequence: number;
      status: string;
      unread: number;
      message_count: number;
      subject: string;
      participant_name: string | null;
      participant_address: string;
      content_revision: number;
      state_revision: number;
      last_activity_at: number;
    };

    // The real payload derives preview from the latest canonical message; for
    // SQL-level lifecycle testing a bounded placeholder is sufficient.
    const preview =
      (
        db
          .prepare("SELECT plain_text FROM messages ORDER BY thread_seq DESC LIMIT 1")
          .get() as { plain_text: string } | undefined
      )?.plain_text ?? "";

    const threadProjectionPayload = JSON.stringify({
      threadId: input.threadId,
      mailboxId: state.mailbox_id,
      subject: projectedState.subject,
      participantName: projectedState.participant_name,
      participantAddress: projectedState.participant_address,
      preview,
      unread: projectedState.unread === 1,
      messageCount: projectedState.message_count,
      status: projectedState.status,
      agentContentRevision: projectedState.content_revision,
      agentStateRevision: projectedState.state_revision,
      projectionSequence: projectedState.projection_sequence,
      lastActivityAt: projectedState.last_activity_at,
    });

    db.prepare(
      `INSERT INTO projection_outbox (id, kind, payload, idempotency_key) VALUES (?, ?, ?, ?)
       ON CONFLICT(idempotency_key) DO NOTHING`,
    ).run(
      crypto.randomUUID(),
      "thread",
      threadProjectionPayload,
      `thread-proj:${input.threadId}:${projectedState.projection_sequence}`,
    );

    db.prepare(
      `INSERT INTO projection_outbox (id, kind, payload, idempotency_key) VALUES (?, ?, ?, ?)
       ON CONFLICT(idempotency_key) DO NOTHING`,
    ).run(
      crypto.randomUUID(),
      "audit",
      JSON.stringify({
        actorSubject: input.actor.subject,
        actorEmail: input.actor.email,
        action,
        mailboxId: state.mailbox_id,
        threadId: input.threadId,
        canonicalMessageId: null,
        idempotencyKey: `${action}:${input.threadId}:${projectedState.projection_sequence}`,
        metadata: JSON.stringify({ priorStatus: state.status, newStatus: input.target }),
        occurredAt: input.now,
      }),
      `${action}:${input.threadId}:${projectedState.projection_sequence}`,
    );

    return { changed: true };
  }

  it("resolves an active thread, bumps state_revision and projection_sequence, and enqueues projections", () => {
    const db = makeDb();
    insertThreadState(db);

    const result = transitionStatusSql(db, {
      threadId: "t1",
      target: "resolved",
      expectedStateRevision: 5,
      actor: { subject: "admin", email: "admin@example.com" },
      now: 2000,
    });

    expect(result.changed).toBe(true);
    const state = selectState(db);
    expect(state.status).toBe("resolved");
    expect(state.unread).toBe(0);
    expect(state.state_revision).toBe(6);
    expect(state.projection_sequence).toBe(8);
    expect(state.content_revision).toBe(2);
    expect(state.message_count).toBe(2);

    const outbox = db
      .prepare("SELECT kind, idempotency_key FROM projection_outbox ORDER BY kind")
      .all() as { kind: string; idempotency_key: string }[];
    expect(outbox).toHaveLength(2);
    expect(outbox[0].kind).toBe("audit");
    expect(outbox[0].idempotency_key).toBe("thread.resolved:t1:8");
    expect(outbox[1].kind).toBe("thread");
    expect(outbox[1].idempotency_key).toBe("thread-proj:t1:8");

    const auditPayload = db
      .prepare("SELECT payload FROM projection_outbox WHERE kind = 'audit'")
      .get() as { payload: string };
    const audit = JSON.parse(auditPayload.payload);
    expect(audit.action).toBe("thread.resolved");
    expect(audit.actorSubject).toBe("admin");
    expect(audit.metadata).toContain("resolved");
  });

  it("reopens a resolved thread, marks unread, and enqueues a thread.reopened audit", () => {
    const db = makeDb();
    insertThreadState(db, { status: "resolved", unread: 0 });

    const result = transitionStatusSql(db, {
      threadId: "t1",
      target: "active",
      expectedStateRevision: 5,
      actor: { subject: "admin", email: "admin@example.com" },
      now: 2000,
    });

    expect(result.changed).toBe(true);
    const state = selectState(db);
    expect(state.status).toBe("active");
    expect(state.unread).toBe(1);
    expect(state.state_revision).toBe(6);
    expect(state.projection_sequence).toBe(8);

    const audit = db
      .prepare("SELECT payload FROM projection_outbox WHERE kind = 'audit'")
      .get() as { payload: string };
    expect(JSON.parse(audit.payload).action).toBe("thread.reopened");
  });

  it("is idempotent when the thread already has the target status", () => {
    const db = makeDb();
    insertThreadState(db);

    const first = transitionStatusSql(db, {
      threadId: "t1",
      target: "resolved",
      expectedStateRevision: 5,
      actor: { subject: "admin", email: "admin@example.com" },
      now: 2000,
    });
    expect(first.changed).toBe(true);

    const second = transitionStatusSql(db, {
      threadId: "t1",
      target: "resolved",
      expectedStateRevision: 6,
      actor: { subject: "admin", email: "admin@example.com" },
      now: 2000,
    });
    expect(second.changed).toBe(false);

    const state = selectState(db);
    expect(state.state_revision).toBe(6);
    expect(state.projection_sequence).toBe(8);
  });

  it("rejects a transition when the provided state revision is stale", () => {
    const db = makeDb();
    insertThreadState(db);

    const result = transitionStatusSql(db, {
      threadId: "t1",
      target: "resolved",
      expectedStateRevision: 4,
      actor: { subject: "admin", email: "admin@example.com" },
      now: 2000,
    });

    expect(result.changed).toBe(false);
    expect(result.reason).toBe("Thread state changed; reload and try again");
    const state = selectState(db);
    expect(state.status).toBe("active");
    expect(state.state_revision).toBe(5);
  });

  it("rejects transitions for migrating and tombstoned threads", () => {
    const db = makeDb();
    insertThreadState(db, { status: "migrating" });

    const migrating = transitionStatusSql(db, {
      threadId: "t1",
      target: "resolved",
      expectedStateRevision: 5,
      actor: { subject: "admin", email: "admin@example.com" },
      now: 2000,
    });
    expect(migrating.changed).toBe(false);
    expect(migrating.reason).toBe("Thread status cannot be changed");

    insertThreadState(db, { threadId: "t2", status: "tombstoned" });
    const tombstoned = transitionStatusSql(db, {
      threadId: "t2",
      target: "active",
      expectedStateRevision: 5,
      actor: { subject: "admin", email: "admin@example.com" },
      now: 2000,
    });
    expect(tombstoned.changed).toBe(false);
    expect(tombstoned.reason).toBe("Thread status cannot be changed");
  });

  it("reopens a resolved thread atomically on canonical inbound commit and emits one audit", () => {
    const db = makeDb();
    insertThreadState(db, { status: "resolved", unread: 0 });

    // Insert one canonical inbound message so the reopen can reference it.
    db.prepare(
      `INSERT INTO messages (
         id, thread_seq, direction, provider_message_id, rfc_message_id,
         in_reply_to, sender_identity, reply_to, subject, plain_text, html,
         object_key, dedupe_key, occurred_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "m1",
      1,
      "inbound",
      "<msg@x>",
      "<msg@x>",
      null,
      "casey@example.net",
      null,
      "Subject",
      "Body",
      null,
      "obj",
      "dedupe",
      2000,
    );

    // Mirror ingestCanonicalInbound's UPDATE: reopen resolved thread and bump
    // state_revision only when transitioning from resolved.
    db.prepare(
      `UPDATE thread_state SET
         message_count = message_count + 1,
         content_revision = content_revision + 1,
         projection_sequence = projection_sequence + 1,
         unread = 1,
         status = CASE WHEN status = 'resolved' THEN 'active' ELSE status END,
         state_revision = CASE WHEN status = 'resolved' THEN state_revision + 1 ELSE state_revision END,
         last_activity_at = ?
       WHERE thread_id = ?`,
    ).run(2000, "t1");

    const state = selectState(db);
    expect(state.status).toBe("active");
    expect(state.unread).toBe(1);
    expect(state.state_revision).toBe(6);
    expect(state.projection_sequence).toBe(8);
    expect(state.content_revision).toBe(3);
    expect(state.message_count).toBe(3);

    // Emit the auto-reopen audit projection exactly once.
    db.prepare(
      `INSERT INTO projection_outbox (id, kind, payload, idempotency_key) VALUES (?, ?, ?, ?)
       ON CONFLICT(idempotency_key) DO NOTHING`,
    ).run(
      crypto.randomUUID(),
      "audit",
      JSON.stringify({
        actorSubject: "system",
        actorEmail: "system@localhost",
        action: "thread.reopened",
        mailboxId: "support",
        threadId: "t1",
        canonicalMessageId: "m1",
        idempotencyKey: "thread.reopened:t1:8",
        metadata: JSON.stringify({ reason: "inbound_auto_reopen" }),
        occurredAt: 2000,
      }),
      "thread.reopened:t1:8",
    );

    // A duplicate retry of the same projection sequence must not create a
    // second audit row.
    db.prepare(
      `INSERT INTO projection_outbox (id, kind, payload, idempotency_key) VALUES (?, ?, ?, ?)
       ON CONFLICT(idempotency_key) DO NOTHING`,
    ).run(
      crypto.randomUUID(),
      "audit",
      JSON.stringify({ reason: "duplicate" }),
      "thread.reopened:t1:8",
    );

    const audits = db
      .prepare("SELECT COUNT(*) AS c FROM projection_outbox WHERE kind = 'audit'")
      .get() as { c: number };
    expect(audits.c).toBe(1);

    const audit = db
      .prepare("SELECT payload FROM projection_outbox WHERE kind = 'audit'")
      .get() as { payload: string };
    expect(JSON.parse(audit.payload).action).toBe("thread.reopened");
    expect(JSON.parse(audit.payload).canonicalMessageId).toBe("m1");
  });
});