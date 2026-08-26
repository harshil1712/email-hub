/**
 * Pure helpers for merging D1 metadata search results with AI Search full-body
 * results. Kept free of any `agents` or `drizzle` import so the merge/attach
 * rules can be unit-tested in a plain Node environment.
 *
 * Authorization rule: AI Search metadata (item names/scores) is NEVER trusted
 * as authorization. A full-body hit only surfaces when its thread id is
 * re-authorized through D1 by fetching the canonical thread+mailbox summary row
 * for that thread id (filtered by Product/Domain/mailbox and non-tombstoned).
 * The endpoint never fabricates blank summary fields.
 */

/** A search result surfaced to the browser. Mirrors a thread summary plus snippet. */
export interface ThreadSearchResult {
  threadId: string;
  mailboxId: string;
  mailboxName: string;
  mailboxColor: string;
  subject: string;
  participantName: string | null;
  participantAddress: string;
  preview: string;
  snippet: string;
  messageCount: number;
  status: "active" | "resolved" | "migrating" | "tombstoned";
  updatedAt: string;
}

/** A raw full-body hit before D1 re-authorization. */
export interface FullBodyHit {
  threadId: string;
  messageId: string;
  snippet: string;
}

/**
 * Attaches the (untrusted) full-body snippet to an already-authorized D1
 * summary row by thread id. The summary carries the canonical fields; only the
 * snippet is taken from the search hit. A hit for a thread with no authorized
 * summary is dropped (it was not re-authorized through D1).
 */
export function attachSnippets(
  summaries: ThreadSearchResult[],
  hits: FullBodyHit[],
): ThreadSearchResult[] {
  const snippetByThread = new Map<string, string>();
  for (const hit of hits) snippetByThread.set(hit.threadId, hit.snippet);
  return summaries.map((summary) => ({
    ...summary,
    snippet: snippetByThread.get(summary.threadId) ?? summary.snippet,
  }));
}

/**
 * Merges authorized full-body summary rows into the D1 metadata results,
 * de-duplicating by thread id. The metadata row wins (both are canonical D1
 * rows; this prefers the metadata projection). A full-body thread not present
 * in the metadata set is kept with its real D1 summary fields (never a
 * fabricated blank row).
 */
export function mergeSearchResults(
  metadata: ThreadSearchResult[],
  fullBody: ThreadSearchResult[],
): ThreadSearchResult[] {
  const byThread = new Map<string, ThreadSearchResult>();
  for (const result of metadata) byThread.set(result.threadId, result);
  for (const result of fullBody) {
    const existing = byThread.get(result.threadId);
    if (existing) {
      byThread.set(result.threadId, { ...existing, snippet: result.snippet });
    } else {
      byThread.set(result.threadId, result);
    }
  }
  return [...byThread.values()];
}

/**
 * Caps a merged search result set to at most `limit` rows. A hybrid first page
 * may gain full-body-only threads beyond the metadata page size; this guarantees
 * a response never returns more than `limit` results. The page is truncated to
 * the metadata-paginated cursor (the source that is actually paginated), so a
 * client advancing via `nextCursor` continues on the metadata ordering only.
 */
export function capSearchResults(
  results: ThreadSearchResult[],
  limit: number,
): ThreadSearchResult[] {
  const cap = Math.max(1, Math.floor(limit));
  return results.slice(0, cap);
}