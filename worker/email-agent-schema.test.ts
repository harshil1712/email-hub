import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import {
  decideIngressReceiptClaim,
  EMAIL_AGENT_SCHEMA_MIGRATIONS,
  EMAIL_AGENT_SCHEMA_TABLES,
  EMAIL_AGENT_SCHEMA_VERSION,
  emailAgentMigrationsToApply,
  INGRESS_CLAIM_LEASE_SECONDS,
} from "./email-agent-schema";

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of EMAIL_AGENT_SCHEMA_MIGRATIONS) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

describe("EmailAgent mailbox-local schema", () => {
  it("creates the versioned receipt, routing, dispatch, and outbox tables", () => {
    expect(EMAIL_AGENT_SCHEMA_VERSION).toBe(1);
    const db = makeDb();
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
      .map((row) => row.name);
    for (const table of EMAIL_AGENT_SCHEMA_TABLES) expect(names).toContain(table);
    db.close();
  });

  it("upgrades a new instance and refuses an unknown newer schema", () => {
    expect(emailAgentMigrationsToApply(0).map((migration) => migration.version)).toEqual([1]);
    expect(emailAgentMigrationsToApply(1)).toEqual([]);
    expect(() => emailAgentMigrationsToApply(2)).toThrow(/newer than code/i);
  });

  it("does not embed transaction statements inside migration DDL", () => {
    const ddl = EMAIL_AGENT_SCHEMA_MIGRATIONS.flatMap((migration) => migration.statements).join("\n");
    expect(ddl).not.toMatch(/\b(?:BEGIN|COMMIT|SAVEPOINT)\b/i);
  });
});

describe("EmailAgent inbound receipt claims", () => {
  it("lets exactly the first live lease dispatch and makes an interleaved duplicate a no-op", () => {
    const now = 1_000;
    expect(decideIngressReceiptClaim(null, now)).toBe("dispatch");
    expect(
      decideIngressReceiptClaim(
        { processingState: "pending", leaseExpiresAt: now + INGRESS_CLAIM_LEASE_SECONDS },
        now,
      ),
    ).toBe("already_claimed");
    expect(
      decideIngressReceiptClaim({ processingState: "complete", leaseExpiresAt: null }, now),
    ).toBe("already_complete");
  });

  it("reclaims a stale/failed lease while retaining the original thread id", () => {
    const db = makeDb();
    db.prepare(
      `INSERT INTO inbound_receipts (
         dedupe_key, object_key, thread_id, routing_resolved, processing_state,
         claim_token, lease_expires_at, attempts, created_at, updated_at
       ) VALUES (?, ?, ?, 0, 'pending', ?, ?, 1, ?, ?)`,
    ).run("dedupe-1", "raw-1", "thread-stable", "claim-1", 900, 800, 800);

    const row = db.prepare(
      "SELECT processing_state AS processingState, lease_expires_at AS leaseExpiresAt FROM inbound_receipts WHERE dedupe_key = ?",
    ).get("dedupe-1") as { processingState: string; leaseExpiresAt: number | null };
    expect(decideIngressReceiptClaim(row, 1_000)).toBe("dispatch");

    db.prepare(
      `UPDATE inbound_receipts SET claim_token = ?, lease_expires_at = ?, attempts = attempts + 1
       WHERE dedupe_key = ?`,
    ).run("claim-2", 1_300, "dedupe-1");
    expect(
      db.prepare("SELECT thread_id, attempts FROM inbound_receipts WHERE dedupe_key = ?").get("dedupe-1"),
    ).toEqual({ thread_id: "thread-stable", attempts: 2 });
    db.close();
  });

  it("enforces one mailbox-local receipt and pending dispatch per dedupe key", () => {
    const db = makeDb();
    db.prepare(
      `INSERT INTO inbound_receipts (
         dedupe_key, object_key, thread_id, processing_state, attempts
       ) VALUES (?, ?, ?, 'pending', 1)`,
    ).run("dedupe-1", "raw-1", "thread-1");
    expect(() =>
      db.prepare(
        `INSERT INTO inbound_receipts (
           dedupe_key, object_key, thread_id, processing_state, attempts
         ) VALUES (?, ?, ?, 'pending', 1)`,
      ).run("dedupe-1", "raw-1", "thread-2"),
    ).toThrow();

    db.prepare(
      `INSERT INTO pending_dispatches (dedupe_key, object_key, thread_id)
       VALUES (?, ?, ?)`,
    ).run("dedupe-1", "raw-1", "thread-1");
    expect(() =>
      db.prepare(
        `INSERT INTO pending_dispatches (dedupe_key, object_key, thread_id)
         VALUES (?, ?, ?)`,
      ).run("dedupe-1", "raw-1", "thread-2"),
    ).toThrow();
    db.close();
  });
});
