/**
 * Pure helpers for bounded inbound R2 raw-object recovery/cleanup. Kept free of
 * any `agents` or `drizzle` import so orphan decisions, grace-period gating, and
 * prefix classification can be unit-tested in a plain Node environment.
 *
 * Safety model (see ARCHITECTURE.md sections 4.5 and 18):
 * - Raw inbound MIME ownership is proven by a deterministic D1 `inbound_objects`
 *   row keyed by `object_key`. A raw object with no D1 row is an orphan.
 * - We never delete fresh or potentially canonical data. A raw object is only
 *   eligible after a configured retention grace period, measured from its R2
 *   upload time.
 * - We do NOT globally delete outbound payload/attachment/search objects just
 *   because D1 lacks a reference: the authoritative references for those live
 *   in ThreadAgent SQLite, not D1, and they are not raw inbound content.
 * - When ownership is uncertain (e.g. a stale pending receipt whose raw object
 *   exists but never committed), we surface it for bounded reconciliation
 *   rather than deleting it.
 */

/** Grace period before a raw inbound object may be considered for cleanup. */
export const RAW_ORPHAN_GRACE_SECONDS = 7 * 24 * 60 * 60; // 7 days

/** Max seconds of "fresh" tolerance for an inbound_objects row before a stale
 *  pending receipt is considered recoverable/surfaceable. */
export const PENDING_RECEIPT_STALE_SECONDS = 60 * 60; // 1 hour

/** The bounded page size for an R2 prefix scan or stale-receipt pass. */
export const R2_RECONCILE_PAGE_SIZE = 50;

/** Raw inbound MIME prefix for a mailbox. */
export function rawObjectPrefix(mailboxId: string): string {
  return `mailboxes/${mailboxId}/raw/`;
}

/** True when an R2 object key is a raw inbound MIME key we own. */
export function isRawObjectKey(objectKey: string): boolean {
  return /^mailboxes\/[^/]+\/raw\/[^/]+\.eml$/.test(objectKey);
}

/** True when an R2 object key is an outbound payload snapshot we own. */
export function isOutboundPayloadKey(objectKey: string): boolean {
  return /^mailboxes\/[^/]+\/outbound\/[^/]+\.json$/.test(objectKey);
}

/** True when an R2 object key is an attachment body key we own. */
export function isAttachmentKey(objectKey: string): boolean {
  return /^mailboxes\/[^/]+\/attachments\/[^/]+\/\d+$/.test(objectKey);
}

/** True when an R2 object key is a normalized search document we own. */
export function isSearchDocumentKey(objectKey: string): boolean {
  return /^mailboxes\/[^/]+\/search\/[^/]+\.json$/.test(objectKey);
}

/**
 * Classifies an R2 object key into the kind of content it holds. Returns
 * "raw", "outbound_payload", "attachment", "search", or "unknown". Used to
 * decide whether an object is a candidate for D1-proven cleanup (raw only).
 */
export function classifyObjectKey(objectKey: string): "raw" | "outbound_payload" | "attachment" | "search" | "unknown" {
  if (isRawObjectKey(objectKey)) return "raw";
  if (isOutboundPayloadKey(objectKey)) return "outbound_payload";
  if (isAttachmentKey(objectKey)) return "attachment";
  if (isSearchDocumentKey(objectKey)) return "search";
  return "unknown";
}

/**
 * Decides whether a raw inbound R2 object is safe to delete. Returns a
 * classification:
 * - "delete": no D1 ownership row AND the object is older than the retention
 *   grace period measured from its R2 upload time.
 * - "keep_uncertain": no D1 row but the object is within the grace period
 *   (it may still be mid-write) — never delete fresh data.
 * - "owned": a D1 ownership row exists; never delete potentially canonical data.
 */
export function rawOrphanDecision(input: {
  objectKey: string;
  hasD1Ownership: boolean;
  uploadedAt: number; // R2 list `uploaded` (unix seconds)
  now: number; // unix seconds
  graceSeconds?: number;
}): "delete" | "keep_uncertain" | "owned" {
  if (!isRawObjectKey(input.objectKey)) return "owned"; // non-raw: not owned by this pass
  if (input.hasD1Ownership) return "owned";
  const grace = input.graceSeconds ?? RAW_ORPHAN_GRACE_SECONDS;
  const ageSeconds = input.now - input.uploadedAt;
  if (ageSeconds >= grace) return "delete";
  return "keep_uncertain";
}

/**
 * Decides how to treat a stale pending inbound receipt during bounded
 * reconciliation. A pending receipt whose raw object is missing is an orphan
 * (the raw MIME was never preserved) and is surfaced. A pending receipt whose
 * raw object still exists is a recoverable dispatch (it may be retried by
 * re-reading the immutable R2 object); it is never deleted.
 */
export function stalePendingReceiptStatus(input: {
  rawObjectExists: boolean;
  attempts: number;
  updatedAt: number; // unix seconds
  now: number; // unix seconds
  staleSeconds?: number;
}): "fresh" | "recoverable" | "orphan_missing_raw" {
  const stale = input.staleSeconds ?? PENDING_RECEIPT_STALE_SECONDS;
  const ageSeconds = input.now - input.updatedAt;
  if (ageSeconds < stale) return "fresh";
  if (!input.rawObjectExists) return "orphan_missing_raw";
  // Attempts beyond a bound indicate repeated dispatch failure; the raw object
  // is the recovery source. Still recoverable (re-read the object), not deletable.
  return "recoverable";
}

/** Marker values stored in `inbound_objects.orphan_state`. */
export const ORPHAN_STATE_NONE = null;
export const ORPHAN_STATE_MISSING_RAW = "orphan_missing_raw";
export const ORPHAN_STATE_RECOVERABLE = "recoverable";
export const ORPHAN_STATE_UNRESOLVED = "unresolved";