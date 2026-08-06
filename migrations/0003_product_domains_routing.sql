PRAGMA foreign_keys = ON;

-- Additive canonical message id for audit events. The legacy `message_id`
-- column FK references legacy D1 `messages`, which canonical-only outbound
-- never creates, so accepted-send audit records reference the canonical
-- ThreadAgent message id through this additive column instead.
ALTER TABLE audit_events ADD COLUMN canonical_message_id TEXT;

-- Product/Domain is ONE combined organizational level, not separate Product and
-- Domain hierarchies. Each record owns the identity shown in the product
-- switcher (name, color) plus AI instructions, documentation-search scope, and
-- Email Routing / Email Sending / SPF / DKIM / DMARC setup state.
CREATE TABLE product_domains (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  ai_instructions TEXT NOT NULL DEFAULT '',
  ai_tone TEXT NOT NULL DEFAULT '',
  docs_search_scope TEXT,
  routing_onboarded INTEGER NOT NULL DEFAULT 0,
  sending_onboarded INTEGER NOT NULL DEFAULT 0,
  spf_verified INTEGER NOT NULL DEFAULT 0,
  dkim_verified INTEGER NOT NULL DEFAULT 0,
  dmarc_verified INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Transitional, intentionally nullable: ALTER TABLE cannot safely impose NOT
-- NULL on existing mailboxes. product_domain_id becomes NOT NULL in a later
-- migration once every mailbox has been backfilled and validated.
ALTER TABLE mailboxes ADD COLUMN product_domain_id TEXT REFERENCES product_domains(id);

-- Seed one Product/Domain per existing mailbox, matching the current UI
-- identities ("Atlas Support" and "Orbit Studio").
INSERT INTO product_domains (id, name, color) VALUES
  ('support', 'Atlas Support', '#ef6c35'),
  ('hello', 'Orbit Studio', '#2d6cdf');

-- Backfill each existing mailbox into its matching Product/Domain group. Use
-- the stable mailbox id (not the mutable display name) as the predicate.
UPDATE mailboxes SET product_domain_id = 'support' WHERE id = 'support';
UPDATE mailboxes SET product_domain_id = 'hello' WHERE id = 'hello';

CREATE INDEX mailboxes_product_domain ON mailboxes(product_domain_id);

-- Additive thread directory revision / agent / search / tombstone fields.
-- Existing threads are unaffected; defaults keep current rows query-compatible.
ALTER TABLE threads ADD COLUMN agent_name TEXT;
ALTER TABLE threads ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE threads ADD COLUMN agent_content_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN agent_state_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN projection_sequence INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN search_index_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN search_status TEXT NOT NULL DEFAULT 'not_indexed';
ALTER TABLE threads ADD COLUMN tombstone_thread_id TEXT REFERENCES threads(id);

CREATE INDEX threads_projection_seq ON threads(projection_sequence);
CREATE INDEX threads_search_status ON threads(search_status);

-- Operational foundation tables from ARCHITECTURE.md section 6. These contain
-- operational identifiers only, never canonical message bodies.

-- mailbox-scoped normalized routing key -> thread/message ID
CREATE TABLE message_routes (
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  routing_key TEXT NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (mailbox_id, routing_key)
);

-- provider message ID -> thread/message ID (for delivery events)
CREATE TABLE outbound_routes (
  provider_message_id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- deterministic R2 object key, mailbox, thread, processing state
CREATE TABLE inbound_objects (
  object_key TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  dedupe_key TEXT,
  processing_state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX inbound_objects_mailbox_state ON inbound_objects(mailbox_id, processing_state);

-- Mailbox-scoped dedupe: a given dedupe_key maps to at most one inbound object
-- per mailbox. SQLite's UNIQUE index treats NULL as distinct, so objects with
-- no dedupe_key are not constrained.
CREATE UNIQUE INDEX inbound_objects_mailbox_dedupe ON inbound_objects(mailbox_id, dedupe_key);

-- event ID + processing state (idempotent delivery event receipts)
--
-- Normalized event data is persisted on the pending claim so a delivery event
-- can be replayed after a Queue DLQ drop/retry even when the original queue
-- message is gone. Only identifiers and delivery state are stored: never
-- subject, body, or SMTP response. Delivery fields are nullable because an
-- event may be claimed before its route projection exists (provider_message_id)
-- or before classification is complete; the ThreadAgent update is idempotent.
CREATE TABLE delivery_event_receipts (
  event_id TEXT PRIMARY KEY,
  mailbox_id TEXT REFERENCES mailboxes(id) ON DELETE SET NULL,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  message_id TEXT,
  provider_message_id TEXT,
  recipient_address TEXT,
  delivery_state TEXT,
  state_rank INTEGER,
  terminal INTEGER,
  event_timestamp INTEGER,
  processing_state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Bounded scan of stale/pending receipts for the scheduled reconciliation job.
CREATE INDEX delivery_receipts_pending_state
  ON delivery_event_receipts(processing_state, updated_at, event_id);

-- bounded reconciliation checkpoints
CREATE TABLE reconciliation_checkpoints (
  id TEXT PRIMARY KEY,
  job_kind TEXT NOT NULL,
  last_processed_key TEXT,
  completed_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- audit/manual migration jobs (merge/split/backfill state)
CREATE TABLE migration_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  scope_json TEXT,
  result_json TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
