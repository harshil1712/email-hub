import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

describe("D1 schema migrations", () => {
  it("defines inbound_objects with deterministic processing state and error columns", () => {
    const sql = readFileSync(join(migrationsDir, "0003_product_domains_routing.sql"), "utf8");
    expect(sql).toMatch(/CREATE TABLE inbound_objects/);
    expect(sql).toMatch(/object_key TEXT PRIMARY KEY/);
    expect(sql).toMatch(/processing_state TEXT NOT NULL DEFAULT 'pending'/);
    expect(sql).toMatch(/attempts INTEGER NOT NULL DEFAULT 0/);
    expect(sql).toMatch(/last_error TEXT/);
  });

  it("makes inbound dedupe unique per mailbox", () => {
    const sql = readFileSync(join(migrationsDir, "0003_product_domains_routing.sql"), "utf8");
    expect(sql).toMatch(/inbound_objects_mailbox_dedupe ON inbound_objects\(mailbox_id, dedupe_key\)/);
  });

  it("adds thread directory revision and projection fields additively", () => {
    const sql = readFileSync(join(migrationsDir, "0003_product_domains_routing.sql"), "utf8");
    expect(sql).toMatch(/ALTER TABLE threads ADD COLUMN agent_content_revision/);
    expect(sql).toMatch(/ALTER TABLE threads ADD COLUMN projection_sequence/);
    expect(sql).toMatch(/CREATE TABLE message_routes/);
  });

  it("adds an additive canonical_message_id column to audit_events", () => {
    const sql = readFileSync(join(migrationsDir, "0003_product_domains_routing.sql"), "utf8");
    expect(sql).toMatch(/ALTER TABLE audit_events ADD COLUMN canonical_message_id TEXT/);
  });

  it("creates the outbound_routes and delivery_event_receipts operational tables", () => {
    const sql = readFileSync(join(migrationsDir, "0003_product_domains_routing.sql"), "utf8");
    expect(sql).toMatch(/CREATE TABLE outbound_routes/);
    expect(sql).toMatch(/CREATE TABLE delivery_event_receipts/);
  });
});

describe("D1 migration 0004 (send-intent recovery)", () => {
  const sql = () => readFileSync(join(migrationsDir, "0004_send_intent_recovery.sql"), "utf8");

  it("adds the global send_intent_projection table keyed by thread and idempotency", () => {
    const s = sql();
    expect(s).toMatch(/CREATE TABLE send_intent_projection/);
    expect(s).toMatch(/PRIMARY KEY \(thread_id, idempotency_key\)/);
    expect(s).toMatch(/provider_message_id TEXT/);
    expect(s).toMatch(/projection_sequence INTEGER NOT NULL/);
    expect(s).toMatch(/send_intent_projection_state_updated/);
  });

  it("adds inbound_objects R2 recovery columns additively", () => {
    const s = sql();
    expect(s).toMatch(/ALTER TABLE inbound_objects ADD COLUMN last_checked_at INTEGER/);
    expect(s).toMatch(/ALTER TABLE inbound_objects ADD COLUMN orphan_state TEXT/);
    expect(s).toMatch(/ALTER TABLE inbound_objects ADD COLUMN retention_eligible_at INTEGER/);
  });

  it("adds the bounded route_repair_requests table", () => {
    const s = sql();
    expect(s).toMatch(/CREATE TABLE route_repair_requests/);
    expect(s).toMatch(/provider_message_id TEXT PRIMARY KEY/);
    expect(s).toMatch(/state TEXT NOT NULL DEFAULT 'pending'/);
  });
});

describe("D1 migration 0005 (Product/Domain + mailbox admin)", () => {
  const sql = () => readFileSync(join(migrationsDir, "0005_product_domain_admin.sql"), "utf8");

  it("adds only the genuinely needed mailbox updated_at column additively with a portable constant default", () => {
    const s = sql();
    // SQLite ADD COLUMN requires a constant default; a non-constant default
    // such as `DEFAULT (unixepoch())` is rejected by stock SQLite. The column
    // is added with a constant 0 and backfilled from created_at separately.
    expect(s).toMatch(/ALTER TABLE mailboxes ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0/);
    expect(s).toMatch(/UPDATE mailboxes SET updated_at = created_at WHERE updated_at = 0/);
    // The ADD COLUMN must use a constant default (no non-constant default in
    // the statement itself).
    expect(s).not.toMatch(/ADD COLUMN updated_at INTEGER NOT NULL DEFAULT \(unixepoch\(\)\)/);
    // No applied column may be dropped or renamed.
    expect(s).not.toMatch(/DROP COLUMN/);
    expect(s).not.toMatch(/ALTER TABLE mailboxes DROP/);
  });
});

describe("D1 migration 0007 (remove template seed)", () => {
  const migrationNames = [
    "0001_initial.sql",
    "0002_audit_events.sql",
    "0003_product_domains_routing.sql",
    "0004_send_intent_recovery.sql",
    "0005_product_domain_admin.sql",
    "0006_api_tokens.sql",
  ];

  function databaseBeforeCleanup(): DatabaseSync {
    const db = new DatabaseSync(":memory:");
    for (const name of migrationNames) {
      db.exec(readFileSync(join(migrationsDir, name), "utf8"));
    }
    return db;
  }

  it("leaves a newly migrated workspace empty", () => {
    const db = databaseBeforeCleanup();
    db.exec(readFileSync(join(migrationsDir, "0007_remove_template_seed.sql"), "utf8"));

    expect(db.prepare("SELECT COUNT(*) AS count FROM product_domains").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM mailboxes").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM threads").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM messages").get()).toEqual({ count: 0 });
    db.close();
  });

  it("preserves a template mailbox that an installation has modified", () => {
    const db = databaseBeforeCleanup();
    db.exec("UPDATE mailboxes SET address = 'support@real.example' WHERE id = 'support'");
    db.exec(readFileSync(join(migrationsDir, "0007_remove_template_seed.sql"), "utf8"));

    expect(db.prepare("SELECT address FROM mailboxes WHERE id = 'support'").get()).toEqual({
      address: "support@real.example",
    });
    expect(db.prepare("SELECT id FROM mailboxes WHERE id = 'hello'").get()).toBeUndefined();
    db.close();
  });
});
