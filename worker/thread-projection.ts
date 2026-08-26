/**
 * Pure helpers for ThreadAgent -> D1 projections. Kept free of any `agents` or
 * `drizzle` import so the monotonic projection-sequence rules can be unit-tested
 * in a plain Node environment.
 */

export const PROJECTION_KIND_THREAD = "thread";
export const PROJECTION_KIND_MESSAGE_ROUTE = "message_route";
export const PROJECTION_KIND_OUTBOUND_ROUTE = "outbound_route";
export const PROJECTION_KIND_AUDIT = "audit";
export const PROJECTION_KIND_SEARCH_DOCUMENT = "search_document";
export const PROJECTION_KIND_SEND_INTENT = "send_intent";

export interface ThreadProjectionPayload {
  threadId: string;
  mailboxId: string;
  subject: string;
  participantName: string | null;
  participantAddress: string;
  preview: string;
  unread: boolean;
  messageCount: number;
  status: "active" | "resolved" | "migrating" | "tombstoned";
  agentContentRevision: number;
  agentStateRevision: number;
  projectionSequence: number;
  lastActivityAt: number;
}

export interface MessageRouteProjectionPayload {
  mailboxId: string;
  routingKey: string;
  threadId: string;
  messageId: string | null;
  updatedAt: number;
}

export interface OutboundRouteProjectionPayload {
  providerMessageId: string;
  mailboxId: string;
  threadId: string;
  messageId: string | null;
  createdAt: number;
}

export interface AuditProjectionPayload {
  actorSubject: string;
  actorEmail: string;
  action: string;
  mailboxId: string;
  threadId: string;
  canonicalMessageId: string | null;
  idempotencyKey: string;
  metadata: string | null;
  occurredAt: number;
}

/**
 * The send-intent projection written to D1 so operators can list a thread's
 * intents and identify stuck `submitting`/`uncertain` intents WITHOUT waking
 * every ThreadAgent. Carries only non-secret identifiers and intent state; it
 * is NOT a second mutable source of truth (canonical intents stay in
 * ThreadAgent SQLite). `projection_sequence` is the Agent's monotonic counter so
 * an older retry can never overwrite a newer projection. `provider_message_id`
 * is set once accepted/post-accept so a lost outbound-route can be rejoined to
 * the owning thread.
 */
export interface SendIntentProjectionPayload {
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
}

/**
 * Deterministic outbox idempotency key for a send-intent projection. Scoped to
 * the thread and intent so a retried enqueue is a no-op while each intent
 * mutation projects at most once per projection sequence.
 */
export function sendIntentOutboxIdempotencyKey(
  threadId: string,
  intentId: string,
  projectionSequence: number,
): string {
  return `send-intent:${threadId}:${intentId}:${projectionSequence}`;
}

/**
 * The outbox row for a search-document projection. It carries ONLY non-secret
 * identifiers (message id + the thread's content revision at commit) and is NOT
 * a second mutable source of truth: the canonical body is loaded from
 * ThreadAgent SQLite at flush time and the derived search document is rebuilt.
 * `idempotencyKey` is `search:<messageId>:<contentRevision>` so a reindex of
 * the same revision is a no-op while a newer revision re-queues a rebuild.
 */
export interface SearchDocumentProjectionPayload {
  threadId: string;
  mailboxId: string;
  messageId: string;
  messageSeq: number;
  contentRevision: number;
  occurredAt: number;
}

/** Deterministic outbox idempotency key for a search-document projection. */
export function searchOutboxIdempotencyKey(messageId: string, contentRevision: number): string {
  return `search:${messageId}:${contentRevision}`;
}

/** The D1 search status values used when reflecting indexing progress. */
export type ThreadSearchStatus = "not_indexed" | "indexing" | "indexed" | "failed";

/**
 * Derives contiguous search coverage from the set of still-pending
 * `search_document` outbox message sequences. Canonical messages are appended in
 * strict `thread_seq` order (1..N), so a later message can only be indexed if
 * every earlier one is too. The first pending sequence is the first gap:
 *
 * - no pending rows → every message is indexed → revision = contentRevision,
 *   status `indexed`.
 * - first pending sequence `p` → contiguous coverage is `p - 1` (messages
 *   1..p-1); status `indexing` and revision = max(0, p - 1). This includes the
 *   very first message pending (coverage 0): a not-yet-indexed first message is
 *   `indexing`, never `failed`. `failed` is reserved for real retry exhaustion
 *   or explicit operator state, which the caller sets independently — this
 *   derivation never fabricates a failure from mere pending work.
 *
 * The caller applies the revision monotonically (never decreases) in D1.
 */
export function deriveSearchCoverage(input: {
  pendingMessageSeqs: number[];
  contentRevision: number;
}): { searchStatus: ThreadSearchStatus; searchIndexRevision: number } {
  const { pendingMessageSeqs, contentRevision } = input;
  if (pendingMessageSeqs.length === 0) {
    return { searchStatus: "indexed", searchIndexRevision: contentRevision };
  }
  const firstGap = Math.min(...pendingMessageSeqs);
  const coverage = Math.max(0, firstGap - 1);
  return { searchStatus: "indexing", searchIndexRevision: coverage };
}

/**
 * Returns true when a D1 row's stored projection sequence is strictly older
 * than the incoming sequence, so an older retry can never overwrite a newer
 * projection. A stored sequence equal to the incoming one is treated as
 * already-applied (idempotent no-op).
 */
export function shouldApplyProjection(
  incomingSequence: number,
  storedSequence: number | null | undefined,
): boolean {
  return storedSequence === null || storedSequence === undefined || incomingSequence > storedSequence;
}

/**
 * A monotonic comparator for sorting pending outbox rows so delivery always
 * happens in projection-sequence order (older first).
 */
export function compareOutboxBySequence(a: { sequence: number }, b: { sequence: number }): number {
  return a.sequence - b.sequence;
}

/**
 * The atomic D1 statement used to apply a thread projection. A single
 * conditional upsert guarantees monotonicity: an older retry can never overwrite
 * a newer projection sequence because the `WHERE` clause requires the stored
 * sequence to be strictly older than the incoming one. Bound in this order:
 * thread_id, mailbox_id, subject, participant_name, participant_address,
 * preview, unread, message_count, status, agent_content_revision,
 * agent_state_revision, projection_sequence, updated_at, created_at.
 */
export function buildThreadProjectionUpsert(): string {
  return `INSERT INTO threads (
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
   WHERE threads.projection_sequence < excluded.projection_sequence`;
}

/**
 * The atomic D1 statement for the outbound route projection
 * (`provider_message_id -> thread/message`). An idempotent no-op on conflict so
 * a retried projection never duplicates the route. Bound in this order:
 * provider_message_id, mailbox_id, thread_id, message_id, created_at.
 */
export function buildOutboundRouteUpsert(): string {
  return `INSERT INTO outbound_routes (
     provider_message_id, mailbox_id, thread_id, message_id, created_at
   ) VALUES (?, ?, ?, ?, ?)
   ON CONFLICT(provider_message_id) DO NOTHING`;
}

/**
 * The atomic D1 statement for the audit projection. Idempotent on the existing
 * (mailbox_id, action, idempotency_key) unique index. The canonical message id
 * is stored in the additive `canonical_message_id` column because the legacy
 * `message_id` FK points at legacy D1 messages which canonical-only outbound
 * never creates. Bound in this order: actor_subject, actor_email, action,
 * mailbox_id, thread_id, canonical_message_id, idempotency_key, metadata,
 * occurred_at.
 */
export function buildAuditInsert(): string {
  return `INSERT INTO audit_events (
     id, actor_subject, actor_email, action, mailbox_id, thread_id,
     canonical_message_id, idempotency_key, metadata, occurred_at
   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(mailbox_id, action, idempotency_key) DO NOTHING`;
}

/**
 * The atomic D1 statement for the send-intent projection. A single conditional
 * upsert guarantees monotonicity: an older retry can never overwrite a newer
 * projection because the `WHERE` clause requires the stored sequence to be
 * strictly older than the incoming one. Bound in this order: thread_id,
 * mailbox_id, intent_id, idempotency_key, state, provider_message_id,
 * last_error_category, based_on_content_revision, latest_message_id,
 * actor_subject, projection_sequence, updated_at.
 */
export function buildSendIntentProjectionUpsert(): string {
  return `INSERT INTO send_intent_projection (
     thread_id, mailbox_id, intent_id, idempotency_key, state,
     provider_message_id, last_error_category, based_on_content_revision,
     latest_message_id, actor_subject, projection_sequence, updated_at
   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(thread_id, idempotency_key) DO UPDATE SET
     intent_id = excluded.intent_id,
     mailbox_id = excluded.mailbox_id,
     state = excluded.state,
     provider_message_id = COALESCE(excluded.provider_message_id, send_intent_projection.provider_message_id),
     last_error_category = excluded.last_error_category,
     based_on_content_revision = excluded.based_on_content_revision,
     latest_message_id = excluded.latest_message_id,
     actor_subject = excluded.actor_subject,
     projection_sequence = excluded.projection_sequence,
     updated_at = excluded.updated_at
   WHERE send_intent_projection.projection_sequence < excluded.projection_sequence`;
}