import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";

import {
  buildSendIntentProjectionUpsert,
  sendIntentOutboxIdempotencyKey,
} from "./thread-projection";

const SCHEMA = `
CREATE TABLE send_intent_projection (
  thread_id TEXT NOT NULL,
  mailbox_id TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  state TEXT NOT NULL,
  provider_message_id TEXT,
  last_error_category TEXT,
  based_on_content_revision INTEGER,
  latest_message_id TEXT,
  actor_subject TEXT,
  projection_sequence INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (thread_id, idempotency_key)
);`;

/** Applies the monotonic upsert to a prepared in-memory DB. */
function apply(db: DatabaseSync, payload: {
  threadId: string;
  mailboxId: string;
  intentId: string;
  idempotencyKey: string;
  state: string;
  providerMessageId: string | null;
  lastErrorCategory: string | null;
  basedOnContentRevision: number | null;
  latestMessageId: string | null;
  actorSubject: string | null;
  projectionSequence: number;
  updatedAt: number;
}): void {
  db.prepare(buildSendIntentProjectionUpsert()).run(
    payload.threadId,
    payload.mailboxId,
    payload.intentId,
    payload.idempotencyKey,
    payload.state,
    payload.providerMessageId,
    payload.lastErrorCategory,
    payload.basedOnContentRevision,
    payload.latestMessageId,
    payload.actorSubject,
    payload.projectionSequence,
    payload.updatedAt,
  );
}

const row = (db: DatabaseSync, key: string) =>
  db.prepare("SELECT * FROM send_intent_projection WHERE idempotency_key = ?").get(key);

describe("send-intent projection D1 upsert", () => {
  it("is idempotent on the (thread_id, idempotency_key) primary key", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA);
    apply(db, { threadId: "t", mailboxId: "m", intentId: "i", idempotencyKey: "k", state: "submitting", providerMessageId: null, lastErrorCategory: null, basedOnContentRevision: 1, latestMessageId: null, actorSubject: "a", projectionSequence: 1, updatedAt: 100 });
    apply(db, { threadId: "t", mailboxId: "m", intentId: "i", idempotencyKey: "k", state: "submitting", providerMessageId: null, lastErrorCategory: null, basedOnContentRevision: 1, latestMessageId: null, actorSubject: "a", projectionSequence: 1, updatedAt: 100 });
    const count = db.prepare("SELECT COUNT(*) AS c FROM send_intent_projection").get() as { c: number };
    expect(count.c).toBe(1);
    db.close();
  });

  it("applies a newer projection sequence (state progresses to accepted)", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA);
    const base = { threadId: "t", mailboxId: "m", intentId: "i", idempotencyKey: "k", basedOnContentRevision: 1, latestMessageId: null, actorSubject: "a" };
    apply(db, { ...base, state: "submitting", providerMessageId: null, lastErrorCategory: null, projectionSequence: 2, updatedAt: 200 });
    apply(db, { ...base, state: "accepted", providerMessageId: "p-1", lastErrorCategory: null, projectionSequence: 5, updatedAt: 500 });
    const stored = row(db, "k") as { state: string; provider_message_id: string | null; projection_sequence: number };
    expect(stored.state).toBe("accepted");
    expect(stored.provider_message_id).toBe("p-1");
    expect(stored.projection_sequence).toBe(5);
    db.close();
  });

  it("never lets an older retry overwrite a newer projection", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA);
    const base = { threadId: "t", mailboxId: "m", intentId: "i", idempotencyKey: "k", basedOnContentRevision: 1, latestMessageId: null, actorSubject: "a" };
    apply(db, { ...base, state: "accepted", providerMessageId: "p-1", lastErrorCategory: null, projectionSequence: 6, updatedAt: 600 });
    // A delayed old 'submitting' row at sequence 2 must NOT regress accepted at 6.
    apply(db, { ...base, state: "submitting", providerMessageId: null, lastErrorCategory: null, projectionSequence: 2, updatedAt: 200 });
    const stored = row(db, "k") as { state: string; provider_message_id: string | null };
    expect(stored.state).toBe("accepted");
    expect(stored.provider_message_id).toBe("p-1");
    db.close();
  });

  it("preserves a provider_message_id once set even when a later row omits it", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA);
    const base = { threadId: "t", mailboxId: "m", intentId: "i", idempotencyKey: "k", basedOnContentRevision: 1, latestMessageId: null, actorSubject: "a" };
    apply(db, { ...base, state: "accepted", providerMessageId: "p-1", lastErrorCategory: null, projectionSequence: 7, updatedAt: 700 });
    apply(db, { ...base, state: "accepted", providerMessageId: null, lastErrorCategory: "x", projectionSequence: 8, updatedAt: 800 });
    const stored = row(db, "k") as { provider_message_id: string | null };
    expect(stored.provider_message_id).toBe("p-1");
    db.close();
  });

  it("derives a stable outbox idempotency key scoped to thread, intent, and sequence", () => {
    expect(sendIntentOutboxIdempotencyKey("t", "i", 3)).toBe("send-intent:t:i:3");
    expect(sendIntentOutboxIdempotencyKey("t", "i", 3)).toBe(sendIntentOutboxIdempotencyKey("t", "i", 3));
    expect(sendIntentOutboxIdempotencyKey("t", "i", 3)).not.toBe(sendIntentOutboxIdempotencyKey("t", "i", 4));
  });

  it("gives approved and submitting transitions distinct durable outbox rows", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE projection_outbox (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      payload TEXT NOT NULL
    )`);
    const insert = db.prepare(
      "INSERT INTO projection_outbox (id, idempotency_key, payload) VALUES (?, ?, ?)",
    );
    const approvedSequence = 12;
    const submittingSequence = approvedSequence + 1;
    insert.run("approved", sendIntentOutboxIdempotencyKey("t", "i", approvedSequence), "approved");
    insert.run("submitting", sendIntentOutboxIdempotencyKey("t", "i", submittingSequence), "submitting");
    expect(db.prepare("SELECT COUNT(*) AS count FROM projection_outbox").get()).toEqual({ count: 2 });
    db.close();
  });
});