/**
 * Versioned custom SQLite schema data and pure helpers for a ThreadAgent
 * instance. Kept free of any `agents` import so it can be unit-tested in a plain
 * Node environment. One base Agents SDK instance owns the canonical normalized
 * conversation for one D1 thread.
 */

export const THREAD_SCHEMA_VERSION = 6;

/**
 * A single versioned schema migration. `version` is the schema version the
 * database reaches after all `statements` are applied. Each migration must be
 * applied in its own SQLite transaction; the runner records `version` in
 * `schema_meta` inside that same transaction.
 */
export interface ThreadSchemaMigration {
  version: number;
  statements: string[];
}

/**
 * Ordered, versioned migration DDL. Entry at index `i` upgrades the schema from
 * version `i` to version `i + 1`. The runner applies each entry in its own
 * transaction and upserts `schema_meta.version` to `entry.version` inside that
 * same transaction, so a failed migration leaves both the tables and the
 * version marker unchanged. Statements are idempotent (CREATE TABLE IF NOT
 * EXISTS) so a partially applied earlier release does not break a later wake.
 * No statement uses BEGIN/SAVEPOINT because DO SQLite forbids transaction
 * statements through `sql.exec()`.
 */
export const THREAD_SCHEMA_MIGRATIONS: ThreadSchemaMigration[] = [
  {
    version: 1,
    statements: [
      // schema_meta records the applied version. Single-row table. The runner
      // owns the version row; DDL only guarantees the table exists.
      `CREATE TABLE IF NOT EXISTS schema_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`,
      // Immutable thread/mailbox identity plus revision/projection counters.
      `CREATE TABLE IF NOT EXISTS thread_state (
        thread_id TEXT PRIMARY KEY,
        mailbox_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        unread INTEGER NOT NULL DEFAULT 1,
        content_revision INTEGER NOT NULL DEFAULT 0,
        state_revision INTEGER NOT NULL DEFAULT 0,
        projection_sequence INTEGER NOT NULL DEFAULT 0,
        message_count INTEGER NOT NULL DEFAULT 0,
        last_activity_at INTEGER NOT NULL DEFAULT (unixepoch()),
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`,
      // Human-approved outbound command. Not a conversation message. Created
      // before messages so messages can hold a real FK to send_intents.id
      // without a forward reference. latest_message_id is a soft reference to
      // messages(id); it is not an FK to avoid a circular FK between the two
      // tables (each references the other). The exact approved payload is
      // snapshot to R2 (payload_object_key) with a full-payload hash; the
      // immutable attachment list is retained as JSON.
      `CREATE TABLE IF NOT EXISTS send_intents (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        actor_subject TEXT NOT NULL,
        actor_email TEXT NOT NULL,
        to_json TEXT NOT NULL,
        cc_json TEXT,
        bcc_json TEXT,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        payload_object_key TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        based_on_content_revision INTEGER NOT NULL,
        latest_message_id TEXT,
        state TEXT NOT NULL CHECK (state IN ('approved', 'submitting', 'accepted', 'uncertain', 'failed', 'cancelled')),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        provider_message_id TEXT,
        last_error_category TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`,
      `CREATE INDEX IF NOT EXISTS idx_send_intents_state ON send_intents(state)`,
      // Canonical messages only (inbound + outbound accepted by Email Service).
      // thread_seq is unique within this one-thread database. send_intent_id is
      // a real FK to send_intents for outbound messages.
      `CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        thread_seq INTEGER NOT NULL UNIQUE,
        direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
        provider_message_id TEXT,
        rfc_message_id TEXT,
        in_reply_to TEXT,
        sender_identity TEXT,
        reply_to TEXT,
        subject TEXT NOT NULL,
        plain_text TEXT NOT NULL DEFAULT '',
        html TEXT,
        object_key TEXT,
        dedupe_key TEXT,
        send_intent_id TEXT UNIQUE REFERENCES send_intents(id),
        accepted_at INTEGER,
        occurred_at INTEGER NOT NULL DEFAULT (unixepoch()),
        UNIQUE (dedupe_key)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_messages_thread_seq ON messages(thread_seq)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_provider_id ON messages(provider_message_id) WHERE provider_message_id IS NOT NULL`,
      // Per-recipient To/CC/BCC addresses. BCC is never exposed through public logs.
      `CREATE TABLE IF NOT EXISTS message_recipients (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        recipient_type TEXT NOT NULL CHECK (recipient_type IN ('to', 'cc', 'bcc')),
        normalized_address TEXT NOT NULL,
        display_name TEXT,
        UNIQUE (message_id, recipient_type, normalized_address)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_recipients_message ON message_recipients(message_id)`,
      // Ordered RFC References values; untrusted hints only.
      `CREATE TABLE IF NOT EXISTS message_references (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        value TEXT NOT NULL,
        UNIQUE (message_id, position)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_references_message ON message_references(message_id)`,
      // Attachment metadata; bytes live in R2, never in SQLite.
      `CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        filename TEXT,
        media_type TEXT,
        size INTEGER,
        content_id TEXT,
        disposition TEXT,
        object_key TEXT,
        checksum TEXT,
        extracted INTEGER NOT NULL DEFAULT 0,
        UNIQUE (message_id, object_key)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id)`,
      // Per-recipient delivery state, updated monotonically from provider events.
      `CREATE TABLE IF NOT EXISTS message_deliveries (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        recipient_address TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'accepted',
        provider_event_id TEXT,
        provider_metadata TEXT,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
        UNIQUE (message_id, recipient_address)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_deliveries_message ON message_deliveries(message_id)`,
      // Versioned events for D1 projections, routing, search, and audit. The
      // domain mutation and outbox row commit in one transaction. A stable
      // idempotency key deduplicates retried outbox delivery.
      `CREATE TABLE IF NOT EXISTS projection_outbox (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        payload TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER,
        completed_at INTEGER,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`,
      `CREATE INDEX IF NOT EXISTS idx_projection_outbox_pending ON projection_outbox(next_retry_at) WHERE completed_at IS NULL`,
      // Derived summaries keyed by covered content revision.
      `CREATE TABLE IF NOT EXISTS thread_summaries (
        id TEXT PRIMARY KEY,
        covered_content_revision INTEGER NOT NULL,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`,
      `CREATE INDEX IF NOT EXISTS idx_thread_summaries_revision ON thread_summaries(covered_content_revision)`,
      // AI run telemetry; never stores draft bodies or model reasoning.
      `CREATE TABLE IF NOT EXISTS ai_runs (
        id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        prompt_version TEXT,
        finish_reason TEXT,
        tokens_input INTEGER,
        tokens_output INTEGER,
        error_category TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`,
    ],
  },
  {
    version: 2,
    statements: [
      // Participant projection lives on the thread so the Agent can rebuild the
      // D1 thread directory row without re-reading legacy D1 messages.
      `ALTER TABLE thread_state ADD COLUMN participant_name TEXT`,
      `ALTER TABLE thread_state ADD COLUMN participant_address TEXT NOT NULL DEFAULT ''`,
    ],
  },
  {
    version: 3,
    statements: [
      // Delivery-event monotonicity. `state_rank` and `terminal` let duplicate
      // or out-of-order Email Sending events never regress a recipient's state;
      // `event_timestamp` records the provider event time for ordering/debug.
      `ALTER TABLE message_deliveries ADD COLUMN state_rank INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE message_deliveries ADD COLUMN terminal INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE message_deliveries ADD COLUMN event_timestamp INTEGER`,
    ],
  },
  {
    version: 4,
    statements: [
      // Bounded outbox retry bookkeeping. The last error CATEGORY (never a body
      // or payload) lets reconciliation/logging distinguish transient search
      // failures from configuration gaps without exposing message content.
      `ALTER TABLE projection_outbox ADD COLUMN last_error_category TEXT`,
    ],
  },
  {
    version: 5,
    statements: [
      // Safe, non-secret extraction-error category on an inbound attachment
      // whose bytes were omitted (too_large / count_exceeded / total_exceeded /
      // non_binary). Metadata (filename/type/size/content_id/disposition) is
      // retained so the UI can show an unavailable state; the checksum and
      // object_key are null when bytes were never written to R2.
      `ALTER TABLE attachments ADD COLUMN extraction_error TEXT`,
      // Discriminates the trust domain of `messages.html`:
      // - NULL / 'untrusted_inbound': raw inbound HTML, must be sanitized before
      //   rendering (never rendered raw).
      // - 'approved_outbound': the exact HTML derived from the immutable approved
      //   send payload (React Email), stored only after Email Service accepts the
      //   send. It is a trusted app-controlled derivation and may be rendered
      //   without re-sanitization.
      `ALTER TABLE messages ADD COLUMN html_kind TEXT`,
    ],
  },
  {
    version: 6,
    statements: [
      // Cached server-sanitized inbound HTML plus the policy version and
      // timestamp that produced it. Raw inbound HTML stays in `messages.html`
      // and is never served; these columns let the ThreadAgent lazily sanitize
      // pre-v6 rows on first HTML read and avoid re-sanitizing on every view.
      `ALTER TABLE messages ADD COLUMN sanitized_html TEXT`,
      `ALTER TABLE messages ADD COLUMN sanitized_html_policy_version TEXT`,
      `ALTER TABLE messages ADD COLUMN sanitized_at INTEGER`,
      // Rows created before the V5 `html_kind` column existed may have raw
      // inbound HTML stored with a NULL `html_kind`. Mark them as untrusted so
      // the lazy-read path sanitizes them instead of returning null forever.
      `UPDATE messages SET html_kind = 'untrusted_inbound' WHERE html IS NOT NULL AND html_kind IS NULL`,
    ],
  },
];

/**
 * Table names created by the V1 schema, exported for schema-inspection tests.
 */
export const THREAD_SCHEMA_V1_TABLES = [
  "schema_meta",
  "thread_state",
  "send_intents",
  "messages",
  "message_recipients",
  "message_references",
  "attachments",
  "message_deliveries",
  "projection_outbox",
  "thread_summaries",
  "ai_runs",
] as const;

/**
 * Returns the ordered migrations required to bring a database currently at
 * `currentVersion` up to THREAD_SCHEMA_VERSION. Throws if the database reports a
 * schema version newer than the code understands (a downgrade, which must never
 * be applied automatically). Callers apply each returned migration in its own
 * transaction and upsert `schema_meta.version` to that migration's `version`
 * inside the same transaction.
 */
export function migrationsToApply(currentVersion: number): ThreadSchemaMigration[] {
  if (currentVersion > THREAD_SCHEMA_VERSION) {
    throw new Error(
      `Thread schema version ${currentVersion} is newer than code supports (${THREAD_SCHEMA_VERSION}); refusing to run`,
    );
  }
  return THREAD_SCHEMA_MIGRATIONS.filter((migration) => migration.version > currentVersion);
}
