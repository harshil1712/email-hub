/**
 * Pure helpers for bounded scheduled reconciliation/backfill. Kept free of any
 * `agents` or `drizzle` import so the bounded cursor logic can be unit-tested
 * in a plain Node environment.
 *
 * The cron handler applies `threads.id > checkpoint` in the D1 WHERE clause
 * BEFORE the LIMIT, queries only the bounded page size, and then computes the
 * next cursor from the returned page. When a page returns fewer rows than the
 * limit, the set is exhausted and the cursor resets to null so the next run
 * revisits from the start (retrying failures). This never stalls past a fixed
 * subset and never fans out unboundedly.
 */

/** Default bounded page size for a single scheduled reconciliation run. */
export const RECONCILE_PAGE_SIZE = 20;

/**
 * Computes the next reconciliation cursor from a bounded page of processed
 * thread ids (already ordered by thread id). Returns the last id when the page
 * is full (there may be more work past it); returns null when the page is not
 * full, signalling the set is exhausted so the cursor resets and failures are
 * revisited next cycle. Never returns a cursor past the observed data.
 */
export function nextCursorForPage(processedIds: string[], limit: number): string | null {
  if (processedIds.length === 0) return null;
  if (processedIds.length >= Math.max(1, limit)) {
    return processedIds[processedIds.length - 1];
  }
  return null;
}