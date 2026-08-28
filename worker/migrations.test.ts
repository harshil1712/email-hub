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

describe("D1 migration 0008 (thread status views)", () => {
  const sql = () => readFileSync(join(migrationsDir, "0008_thread_status_views.sql"), "utf8");

  it("adds status listing indexes without dropping columns", () => {
    const s = sql();
    expect(s).toMatch(/CREATE INDEX IF NOT EXISTS threads_status_mailbox_updated/);
    expect(s).toMatch(/CREATE INDEX IF NOT EXISTS threads_status_updated/);
    expect(s).toMatch(/CREATE INDEX IF NOT EXISTS outbound_routes_thread_created/);
    expect(s).not.toMatch(/DROP COLUMN/);
    expect(s).not.toMatch(/ALTER TABLE threads DROP/);
  });

  it("applies idempotently to an already-migrated schema", () => {
    const db = databaseBeforeCleanup();
    db.exec(readFileSync(join(migrationsDir, "0007_remove_template_seed.sql"), "utf8"));
    db.exec(readFileSync(join(migrationsDir, "0008_thread_status_views.sql"), "utf8"));

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'threads_status_%'")
      .all() as { name: string }[];
    const names = indexes.map((i) => i.name);
    expect(names).toContain("threads_status_mailbox_updated");
    expect(names).toContain("threads_status_updated");

    const outboundIndexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'outbound_routes_thread_created'")
      .all() as { name: string }[];
    expect(outboundIndexes).toHaveLength(1);
    db.close();
  });
});

describe("D1 migration 0009 (API-token boundary safety)", () => {
  const sql = () => readFileSync(join(migrationsDir, "0009_api_token_boundary_safety.sql"), "utf8");

  it("backfills an immutable boundary discriminator and installs revocation triggers", () => {
    const s = sql();
    expect(s).toMatch(/ADD COLUMN boundary_scope TEXT NOT NULL DEFAULT 'global'/);
    expect(s).toMatch(/WHEN mailbox_id IS NOT NULL THEN 'mailbox'/);
    expect(s).toMatch(/WHEN product_domain_id IS NOT NULL THEN 'product_domain'/);
    expect(s).toMatch(/revoke_api_tokens_before_mailbox_delete/);
    expect(s).toMatch(/revoke_api_tokens_before_product_domain_delete/);
  });

  it("revokes scoped tokens before a deleted boundary can be cleared", () => {
    const db = databaseBeforeCleanup();
    db.exec(readFileSync(join(migrationsDir, "0007_remove_template_seed.sql"), "utf8"));
    db.exec(readFileSync(join(migrationsDir, "0008_thread_status_views.sql"), "utf8"));
    db.exec(sql());
    db.exec(`
      INSERT INTO product_domains (id, name, color, created_at, updated_at)
      VALUES ('pd-safe', 'Safe', '#112233', unixepoch(), unixepoch());
      INSERT INTO mailboxes (id, address, name, color, product_domain_id, created_at, updated_at)
      VALUES ('mb-safe', 'safe@example.com', 'Safe', '#112233', 'pd-safe', unixepoch(), unixepoch());
      INSERT INTO api_tokens (
        id, name, actor_subject, actor_email, scopes_json, product_domain_id,
        mailbox_id, boundary_scope, token_hash, prefix, status,
        created_by_subject, created_at, updated_at
      ) VALUES
        ('tok-domain', 'domain', 'actor', 'actor@example.com', '["threads:read"]',
         'pd-safe', NULL, 'product_domain', 'hash-domain', 'eh_domain', 'active',
         'actor', unixepoch(), unixepoch()),
        ('tok-mailbox', 'mailbox', 'actor', 'actor@example.com', '["threads:read"]',
         'pd-safe', 'mb-safe', 'mailbox', 'hash-mailbox', 'eh_mailbox', 'active',
         'actor', unixepoch(), unixepoch());
      DELETE FROM mailboxes WHERE id = 'mb-safe';
    `);

    expect(
      db.prepare("SELECT status, mailbox_id, boundary_scope FROM api_tokens WHERE id = 'tok-mailbox'").get(),
    ).toEqual({ status: "revoked", mailbox_id: null, boundary_scope: "mailbox" });

    db.exec("DELETE FROM product_domains WHERE id = 'pd-safe'");
    expect(
      db.prepare("SELECT status, product_domain_id, boundary_scope FROM api_tokens WHERE id = 'tok-domain'").get(),
    ).toEqual({ status: "revoked", product_domain_id: null, boundary_scope: "product_domain" });
    db.close();
  });
});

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

describe("D1 migration 0007 (remove template seed)", () => {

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
