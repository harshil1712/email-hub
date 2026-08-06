PRAGMA foreign_keys = ON;

-- 0004: send-intent recovery, inbound R2 cleanup, and delivery route repair.
-- All changes are additive. D1 remains a projection/control plane; canonical
-- send intents and messages stay authoritative in ThreadAgent SQLite, and R2
-- remains the immutable content store.

-- ---------------------------------------------------------------------------
-- Global send-intent projection.
--
-- Lets operators list a thread's send intents and, at scheduled reconciliation,
-- identify stuck `submitting` / `uncertain` intents WITHOUT waking every
-- ThreadAgent. Canonical intents remain in ThreadAgent SQLite; this row is a
-- rebuildable projection written monotonically through the ThreadAgent
-- projection outbox. `projection_sequence` is the ThreadAgent's monotonic
-- counter so an older retry can never overwrite a newer projection.
--
-- Keyed by (thread_id, idempotency_key): one row per stable approved command,
-- scoped to the owning thread/mailbox (mailbox boundaries preserved).
-- ---------------------------------------------------------------------------
CREATE TABLE send_intent_projection (
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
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
);

-- Bounded global scan for stuck intents across all threads without waking Agents.
CREATE INDEX send_intent_projection_state_updated
  ON send_intent_projection(state, updated_at);

-- Scope lookups by mailbox (mailbox boundary preserved) and thread listing.
CREATE INDEX send_intent_projection_mailbox_state
  ON send_intent_projection(mailbox_id, state);

-- Delivery route repair may join a provider message id back to the owning
-- thread/intent after a provider-accepted send whose outbound-route projection
-- was lost. Only populated once an accepted/post-accept provider id is known.
CREATE INDEX send_intent_projection_provider
  ON send_intent_projection(provider_message_id) WHERE provider_message_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Inbound R2 raw-object recovery tracking.
--
-- Additive columns on inbound_objects so reconciliation can bound the scan of
-- stale/pending receipts and surface objects whose raw MIME may be orphaned.
-- Ownership for raw inbound objects is proven by the D1 object_key row (the
-- deterministic key is authoritative); stale rows and missing raw objects are
-- surfaced for bounded reconciliation rather than deleted while fresh.
-- ---------------------------------------------------------------------------
ALTER TABLE inbound_objects ADD COLUMN last_checked_at INTEGER;
ALTER TABLE inbound_objects ADD COLUMN orphan_state TEXT;
ALTER TABLE inbound_objects ADD COLUMN retention_eligible_at INTEGER;

CREATE INDEX inbound_objects_pending_updated
  ON inbound_objects(processing_state, updated_at);

-- ---------------------------------------------------------------------------
-- Delivery route repair requests.
--
-- When a pending delivery receipt has no resolvable outbound route, the queue
-- consumer and cron surface a bounded unresolved repair record rather than
-- inventing routing or bumping attempts forever. The provider message id is
-- authoritative; if the owning thread can be identified through the send-intent
-- projection's provider_message_id, the ThreadAgent re-enqueues the lost
-- outbound-route projection idempotently. Unresolvable rows remain bounded and
-- visible to operators (state 'pending'); resolved rows transition to
-- 'resolved' (route rebuilt) or 'unresolvable' (surfaced for operator action).
-- ---------------------------------------------------------------------------
CREATE TABLE route_repair_requests (
  provider_message_id TEXT PRIMARY KEY,
  mailbox_id TEXT REFERENCES mailboxes(id) ON DELETE SET NULL,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX route_repair_requests_state_updated
  ON route_repair_requests(state, updated_at);