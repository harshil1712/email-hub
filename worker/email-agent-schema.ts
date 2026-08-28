/**
 * Versioned mailbox-ingress SQLite schema. Each EmailAgent instance is scoped
 * to one mailbox, so dedupe/routing claims in these tables serialize decisions
 * before any cross-system D1/R2/ThreadAgent work.
 */

export const EMAIL_AGENT_SCHEMA_VERSION = 1;
export const INGRESS_CLAIM_LEASE_SECONDS = 5 * 60;
export const INGRESS_RATE_WINDOW_SECONDS = 60;
export const INGRESS_MAILBOX_RATE_LIMIT = 300;

export interface EmailAgentSchemaMigration {
  version: number;
  statements: string[];
}

export const EMAIL_AGENT_SCHEMA_MIGRATIONS: EmailAgentSchemaMigration[] = [
  {
    version: 1,
    statements: [
      `CREATE TABLE IF NOT EXISTS schema_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`,
      `CREATE TABLE IF NOT EXISTS inbound_receipts (
        dedupe_key TEXT PRIMARY KEY,
        object_key TEXT NOT NULL UNIQUE,
        thread_id TEXT NOT NULL,
        routing_resolved INTEGER NOT NULL DEFAULT 0,
        processing_state TEXT NOT NULL DEFAULT 'pending'
          CHECK (processing_state IN ('pending', 'complete')),
        claim_token TEXT,
        lease_expires_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`,
      `CREATE INDEX IF NOT EXISTS idx_inbound_receipts_state_lease
        ON inbound_receipts(processing_state, lease_expires_at)`,
      `CREATE TABLE IF NOT EXISTS routing_keys (
        routing_key TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`,
      `CREATE TABLE IF NOT EXISTS pending_dispatches (
        dedupe_key TEXT PRIMARY KEY REFERENCES inbound_receipts(dedupe_key) ON DELETE CASCADE,
        object_key TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending'
          CHECK (state IN ('pending', 'complete')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`,
      `CREATE INDEX IF NOT EXISTS idx_pending_dispatches_state
        ON pending_dispatches(state, updated_at)`,
      `CREATE TABLE IF NOT EXISTS ingress_outbox (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        payload TEXT,
        completed_at INTEGER,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`,
    ],
  },
];

export const EMAIL_AGENT_SCHEMA_TABLES = [
  "schema_meta",
  "inbound_receipts",
  "routing_keys",
  "pending_dispatches",
  "ingress_outbox",
] as const;

export function emailAgentMigrationsToApply(currentVersion: number): EmailAgentSchemaMigration[] {
  if (currentVersion > EMAIL_AGENT_SCHEMA_VERSION) {
    throw new Error(
      `EmailAgent schema version ${currentVersion} is newer than code supports (${EMAIL_AGENT_SCHEMA_VERSION}); refusing to run`,
    );
  }
  return EMAIL_AGENT_SCHEMA_MIGRATIONS.filter((migration) => migration.version > currentVersion);
}

export type IngressReceiptClaimDecision = "dispatch" | "already_complete" | "already_claimed";

/** Pure lease decision used inside the Agent's SQLite transaction. */
export function decideIngressReceiptClaim(
  row: { processingState: string; leaseExpiresAt: number | null } | null,
  nowEpoch: number,
): IngressReceiptClaimDecision {
  if (row?.processingState === "complete") return "already_complete";
  if (row && row.leaseExpiresAt !== null && row.leaseExpiresAt > nowEpoch) {
    return "already_claimed";
  }
  return "dispatch";
}
