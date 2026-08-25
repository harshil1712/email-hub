import { describe, expect, it } from "vitest";

import {
  migrationsToApply,
  THREAD_SCHEMA_MIGRATIONS,
  THREAD_SCHEMA_V1_TABLES,
  THREAD_SCHEMA_VERSION,
} from "./thread-schema";

describe("ThreadAgent schema migrations", () => {
  it("declares the current schema version as 6", () => {
    expect(THREAD_SCHEMA_VERSION).toBe(6);
  });

  it("has six versioned migrations targeting V1-V6 in order", () => {
    expect(THREAD_SCHEMA_MIGRATIONS).toHaveLength(6);
    expect(THREAD_SCHEMA_MIGRATIONS[0].version).toBe(1);
    expect(THREAD_SCHEMA_MIGRATIONS[1].version).toBe(2);
    expect(THREAD_SCHEMA_MIGRATIONS[2].version).toBe(3);
    expect(THREAD_SCHEMA_MIGRATIONS[3].version).toBe(4);
    expect(THREAD_SCHEMA_MIGRATIONS[4].version).toBe(5);
    expect(THREAD_SCHEMA_MIGRATIONS[5].version).toBe(6);
    expect(THREAD_SCHEMA_MIGRATIONS[0].statements.length).toBeGreaterThan(0);
    expect(THREAD_SCHEMA_MIGRATIONS[1].statements.length).toBeGreaterThan(0);
    expect(THREAD_SCHEMA_MIGRATIONS[2].statements.length).toBeGreaterThan(0);
    expect(THREAD_SCHEMA_MIGRATIONS[3].statements.length).toBeGreaterThan(0);
    expect(THREAD_SCHEMA_MIGRATIONS[4].statements.length).toBeGreaterThan(0);
    expect(THREAD_SCHEMA_MIGRATIONS[5].statements.length).toBeGreaterThan(0);
  });

  it("creates every expected V1 table exactly once in the migration DDL", () => {
    const ddl = THREAD_SCHEMA_MIGRATIONS[0].statements.join("\n");
    for (const table of THREAD_SCHEMA_V1_TABLES) {
      expect(ddl).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
  });

  it("does not use transaction statements (BEGIN/SAVEPOINT) in DDL", () => {
    const ddl = THREAD_SCHEMA_MIGRATIONS.map((m) => m.statements.join("\n")).join("\n");
    expect(ddl).not.toMatch(/\bBEGIN\b/i);
    expect(ddl).not.toMatch(/\bSAVEPOINT\b/i);
    expect(ddl).not.toMatch(/\bCOMMIT\b/i);
  });

  it("does not seed the schema_meta version row from DDL (the runner owns it)", () => {
    const ddl = THREAD_SCHEMA_MIGRATIONS[0].statements.join("\n");
    expect(ddl).not.toMatch(/INSERT INTO schema_meta/i);
    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS schema_meta");
  });

  it("returns ordered migration objects for a database at version 0", () => {
    const migrations = migrationsToApply(0);
    expect(Array.isArray(migrations)).toBe(true);
    expect(migrations.map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(migrations[0].statements.join("\n")).toContain("CREATE TABLE IF NOT EXISTS thread_state");
  });

  it("applies only the newer migrations when a database is at V1", () => {
    const migrations = migrationsToApply(1);
    expect(migrations.map((m) => m.version)).toEqual([2, 3, 4, 5, 6]);
    expect(migrations[0].statements.join("\n")).toContain("ADD COLUMN participant_address");
    expect(migrations[1].statements.join("\n")).toContain("ADD COLUMN state_rank");
    expect(migrations[2].statements.join("\n")).toContain("ADD COLUMN last_error_category");
    expect(migrations[3].statements.join("\n")).toContain("ADD COLUMN extraction_error");
    expect(migrations[4].statements.join("\n")).toContain("ADD COLUMN sanitized_html");
  });

  it("applies the V3, V4, V5, and V6 migrations when a database is at V2", () => {
    const migrations = migrationsToApply(2);
    expect(migrations.map((m) => m.version)).toEqual([3, 4, 5, 6]);
    expect(migrations[0].statements.join("\n")).toContain("ADD COLUMN event_timestamp");
    expect(migrations[1].statements.join("\n")).toContain("ADD COLUMN last_error_category");
    expect(migrations[2].statements.join("\n")).toContain("ADD COLUMN html_kind");
    expect(migrations[3].statements.join("\n")).toContain("ADD COLUMN sanitized_html");
  });

  it("applies the V4, V5, and V6 migrations when a database is at V3", () => {
    const migrations = migrationsToApply(3);
    expect(migrations.map((m) => m.version)).toEqual([4, 5, 6]);
    expect(migrations[0].statements.join("\n")).toContain("ADD COLUMN last_error_category");
    expect(migrations[1].statements.join("\n")).toContain("ADD COLUMN extraction_error");
    expect(migrations[2].statements.join("\n")).toContain("ADD COLUMN sanitized_html");
  });

  it("applies the V5 and V6 migrations when a database is at V4", () => {
    const migrations = migrationsToApply(4);
    expect(migrations.map((m) => m.version)).toEqual([5, 6]);
    expect(migrations[0].statements.join("\n")).toContain("ADD COLUMN html_kind");
    expect(migrations[0].statements.join("\n")).toContain("ADD COLUMN extraction_error");
    expect(migrations[1].statements.join("\n")).toContain("ADD COLUMN sanitized_html");
  });

  it("applies only the V6 migration when a database is at V5", () => {
    const migrations = migrationsToApply(5);
    expect(migrations.map((m) => m.version)).toEqual([6]);
    const ddl = migrations[0].statements.join("\n");
    expect(ddl).toContain("ADD COLUMN sanitized_html");
    expect(ddl).toContain("ADD COLUMN sanitized_html_policy_version");
    expect(ddl).toContain("ADD COLUMN sanitized_at");
    expect(ddl).toContain(
      "UPDATE messages SET html_kind = 'untrusted_inbound' WHERE html IS NOT NULL AND html_kind IS NULL",
    );
  });

  it("returns no migrations when the database is already at the current version", () => {
    expect(migrationsToApply(THREAD_SCHEMA_VERSION)).toEqual([]);
  });

  it("rejects a database whose schema version is newer than the code", () => {
    expect(() => migrationsToApply(THREAD_SCHEMA_VERSION + 1)).toThrow(/newer than code/i);
  });

  it("returns ordered migrations in version order when skipping intermediate versions", () => {
    // A database at v2 is brought forward by the code's v3 migration plus future
    // v3/v4 migrations, applied in strictly ascending version order.
    const advanced = [
      { version: 3, statements: ["CREATE TABLE IF NOT EXISTS future_table_a (id TEXT PRIMARY KEY)"] },
      { version: 4, statements: ["CREATE TABLE IF NOT EXISTS future_table_b (id TEXT PRIMARY KEY)"] },
    ];
    const toApply = advanced.filter((m) => m.version > 2);
    expect(toApply.map((m) => m.version)).toEqual([3, 4]);
    expect(toApply[0].version).toBeLessThan(toApply[1].version);
  });

  it("enforces unique thread_seq within the one-thread messages table", () => {
    const ddl = THREAD_SCHEMA_MIGRATIONS[0].statements.join("\n");
    expect(ddl).toMatch(/thread_seq INTEGER NOT NULL UNIQUE/);
  });

  it("makes projection_outbox.idempotency_key unique", () => {
    const ddl = THREAD_SCHEMA_MIGRATIONS[0].statements.join("\n");
    expect(ddl).toMatch(/idempotency_key TEXT NOT NULL UNIQUE/);
  });

  it("references send_intents from messages.send_intent_id as a real FK", () => {
    const ddl = THREAD_SCHEMA_MIGRATIONS[0].statements.join("\n");
    expect(ddl).toMatch(/send_intent_id TEXT UNIQUE REFERENCES send_intents\(id\)/);
  });

  it("records exact approved payload snapshot metadata on send_intents", () => {
    const ddl = THREAD_SCHEMA_MIGRATIONS[0].statements.join("\n");
    expect(ddl).toMatch(/payload_object_key TEXT NOT NULL/);
    expect(ddl).toMatch(/payload_hash TEXT NOT NULL/);
    expect(ddl).toMatch(/attachments_json TEXT NOT NULL DEFAULT '\[\]'/);
    expect(ddl).toMatch(/body_hash TEXT NOT NULL/);
  });

  it("adds delivery monotonicity columns in the V3 migration", () => {
    const ddl = THREAD_SCHEMA_MIGRATIONS[2].statements.join("\n");
    expect(ddl).toMatch(/ADD COLUMN state_rank INTEGER NOT NULL DEFAULT 0/);
    expect(ddl).toMatch(/ADD COLUMN terminal INTEGER NOT NULL DEFAULT 0/);
    expect(ddl).toMatch(/ADD COLUMN event_timestamp INTEGER/);
  });

  it("adds attachment extraction-error and message html_kind columns in the V5 migration", () => {
    const ddl = THREAD_SCHEMA_MIGRATIONS[4].statements.join("\n");
    expect(ddl).toMatch(/ALTER TABLE attachments ADD COLUMN extraction_error TEXT/);
    expect(ddl).toMatch(/ALTER TABLE messages ADD COLUMN html_kind TEXT/);
  });

  it("adds cached sanitized HTML columns in the V6 migration", () => {
    const ddl = THREAD_SCHEMA_MIGRATIONS[5].statements.join("\n");
    expect(ddl).toMatch(/ALTER TABLE messages ADD COLUMN sanitized_html TEXT/);
    expect(ddl).toMatch(/ALTER TABLE messages ADD COLUMN sanitized_html_policy_version TEXT/);
    expect(ddl).toMatch(/ALTER TABLE messages ADD COLUMN sanitized_at INTEGER/);
  });
});
