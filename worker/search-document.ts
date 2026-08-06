/**
 * Pure helpers for Email Hub search: deterministic search-document building,
 * R2 object keys, AI Search item-name parsing, bounded retry delays, and D1
 * metadata-search clause building. Kept free of any `agents` or `drizzle`
 * import so the deterministic parsing and ordering rules can be unit-tested in
 * a plain Node environment.
 *
 * The search document is a normalized, bounded projection of a canonical
 * message. It carries non-secret identifiers and plain text only: no BCC
 * addresses, no HTML, no attachments, no audit/actor data. It is not a second
 * mutable source of truth; the ThreadAgent SQLite row remains canonical and
 * this document is a rebuildable derived artifact (mirrored in R2 for
 * recovery/export and uploaded to the configured AI Search instance).
 */

/** Max plain-text characters indexed per message. Mirrors Agent normalization. */
export const MAX_SEARCH_DOC_TEXT = 200_000;

/** Max subject characters indexed per message. */
export const MAX_SEARCH_DOC_SUBJECT = 500;

/** Prefix for AI Search item names emitted by this app. */
export const SEARCH_ITEM_PREFIX = "email-hub";

/** Max length of an internal identifier used in a path or item name. */
export const MAX_INTERNAL_ID_LENGTH = 128;

/**
 * A strict, bounded internal identifier component: a UUID (from
 * `crypto.randomUUID`) or a legacy seed id such as `thread_welcome` /
 * `msg_welcome_1`. Only `[A-Za-z0-9_-]` (with an alphanumeric first character)
 * is allowed and the length is bounded, so a slash, dot (path traversal), space,
 * or unbounded value can never form an R2 path or an AI Search item name. This
 * is the single validator used for emitted item names, R2 keys, and parsing.
 */
export function isSafeInternalId(value: string): boolean {
  if (value.length === 0 || value.length > MAX_INTERNAL_ID_LENGTH) return false;
  return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value);
}

/** Deterministic, bounded, safe search-document filename for a message. */
export function searchDocumentObjectKey(mailboxId: string, messageId: string): string {
  if (!isSafeInternalId(mailboxId) || !isSafeInternalId(messageId)) {
    throw new Error("Unsafe identifier in search object key");
  }
  return `mailboxes/${mailboxId}/search/${messageId}.json`;
}

/**
 * The normalized, bounded search document for one canonical message. Only the
 * fields needed for retrieval and re-authorization are present. `bcc` is never
 * included. `html` is never included (the plain-text body is the searchable
 * content).
 */
export interface SearchDocument {
  version: 1;
  threadId: string;
  mailboxId: string;
  messageId: string;
  direction: "inbound" | "outbound";
  subject: string;
  sender: string;
  plainText: string;
  occurredAt: number;
  contentRevision: number;
}

/**
 * Builds a normalized, bounded search document from canonical message content.
 * The content revision is a non-secret identifier recorded so D1 can reflect
 * which canonical revision was indexed (the search index revision).
 */
export function buildSearchDocument(input: {
  threadId: string;
  mailboxId: string;
  messageId: string;
  direction: "inbound" | "outbound";
  subject: string;
  sender: string;
  plainText: string;
  occurredAt: number;
  contentRevision: number;
}): SearchDocument {
  return {
    version: 1,
    threadId: input.threadId,
    mailboxId: input.mailboxId,
    messageId: input.messageId,
    direction: input.direction,
    subject: input.subject.slice(0, MAX_SEARCH_DOC_SUBJECT),
    sender: input.sender,
    plainText: input.plainText.slice(0, MAX_SEARCH_DOC_TEXT),
    occurredAt: input.occurredAt,
    contentRevision: input.contentRevision,
  };
}

/**
 * The deterministic AI Search item name for a canonical message. It encodes
 * only identifiers emitted by this app and is the sole identifier we parse back
 * out of search results. Using the same name for the same message makes upload
 * idempotent (a reindex replaces rather than duplicates). Both identifiers must
 * be safe internal ids; an unsafe value throws rather than forming an item name
 * that could be misparsed or used as a path.
 */
export function searchItemName(threadId: string, messageId: string): string {
  if (!isSafeInternalId(threadId) || !isSafeInternalId(messageId)) {
    throw new Error("Unsafe identifier in search item name");
  }
  return `${SEARCH_ITEM_PREFIX}/${threadId}/${messageId}`;
}

/** A parsed app-emitted AI Search item identifier. */
export interface SearchItemId {
  threadId: string;
  messageId: string;
}

/**
 * Parses ONLY an AI Search item name that this app emitted. Any other shape is
 * rejected (returns null) so an untrusted external item name can never be
 * treated as a route or authorization. Both components must be safe internal
 * ids (UUID or legacy `[A-Za-z0-9_-]`); a slash, dot, or unbounded value is
 * rejected.
 */
export function parseSearchItemName(name: string | null | undefined): SearchItemId | null {
  if (!name) return null;
  const parts = name.split("/");
  if (parts.length !== 3 || parts[0] !== SEARCH_ITEM_PREFIX) return null;
  const [, threadId, messageId] = parts;
  if (!isSafeInternalId(threadId) || !isSafeInternalId(messageId)) return null;
  return { threadId, messageId };
}

/**
 * Bounded exponential retry delay (in seconds) for a failing projection/search
 * outbox row. `attempts` is the number of failures so far (>= 1). The delay
 * doubles from a base but is capped so reconciliation stays bounded. A row is
 * never retried within the same flush; the next_retry_at timestamp is
 * `now + delay`.
 */
export function searchRetryDelaySeconds(attempts: number, now = Math.floor(Date.now() / 1000)): number {
  const safe = Math.max(1, Math.floor(attempts));
  const capped = Math.min(safe, 10); // 2^10 seconds cap (~17 min)
  const base = 60; // 1 minute
  const delay = base * 2 ** (capped - 1);
  return Math.min(delay, 60 * 60); // hard cap at 1 hour
}

export function nextSearchRetryAt(attempts: number, now = Math.floor(Date.now() / 1000)): number {
  return now + searchRetryDelaySeconds(attempts, now);
}

/**
 * Escapes LIKE wildcard characters in a user-supplied query fragment so a
 * literal `%` or `_` in the query is treated literally rather than as a
 * wildcard. The escaped fragment is still bound as a parameter by the caller
 * (never string-interpolated into SQL).
 */
export function escapeLikeFragment(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * Formats a stable search cursor from the ordering key. Results are ordered by
 * `updatedAt DESC, id DESC`, so the cursor carries both to keep ties stable
 * across pages. `updatedAtSeconds` is the stored D1 integer (unix seconds,
 * matching drizzle's `timestamp` mode). Returns a URL-safe opaque string or
 * null when the input is invalid.
 */
export function formatSearchCursor(updatedAtSeconds: number, threadId: string): string | null {
  if (!Number.isFinite(updatedAtSeconds) || updatedAtSeconds < 0 || !threadId) return null;
  return `${SEARCH_ITEM_PREFIX}-cursor:${updatedAtSeconds}:${threadId}`;
}

/** A parsed search cursor. */
export interface SearchCursor {
  updatedAtSeconds: number;
  threadId: string;
}

/**
 * Parses a search cursor previously emitted by `formatSearchCursor`. Returns
 * null for any other shape so an untrusted cursor is never interpreted.
 */
export function parseSearchCursor(cursor: string | null | undefined): SearchCursor | null {
  if (!cursor) return null;
  const prefix = `${SEARCH_ITEM_PREFIX}-cursor:`;
  if (!cursor.startsWith(prefix)) return null;
  const rest = cursor.slice(prefix.length);
  const colon = rest.indexOf(":");
  if (colon <= 0) return null;
  const updatedAtSeconds = Number(rest.slice(0, colon));
  const threadId = rest.slice(colon + 1);
  if (!Number.isFinite(updatedAtSeconds) || updatedAtSeconds < 0 || !isSafeInternalId(threadId)) {
    return null;
  }
  return { updatedAtSeconds, threadId };
}