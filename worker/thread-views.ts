/**
 * Pure helpers for the Inbox / Sent / Resolved thread views. Kept free of any
 * `agents` import so the view predicates can be unit-tested in a plain Node
 * environment.
 *
 * - Inbox: active threads.
 * - Resolved: status = 'resolved'.
 * - Sent: any non-tombstoned thread that owns at least one accepted outbound
 *   route (including active or resolved threads). No ThreadAgent fan-out.
 */
import { and, eq, ne, sql, type SQL } from "drizzle-orm";

import { outboundRoutes, threads } from "./db/schema";

export type ThreadView = "inbox" | "sent" | "resolved";

/** Valid view values accepted by list, search, and count endpoints. */
export const THREAD_VIEWS: readonly ThreadView[] = ["inbox", "sent", "resolved"];

/** True when `value` is a recognized thread view. */
export function isThreadView(value: string): value is ThreadView {
  return (THREAD_VIEWS as readonly string[]).includes(value);
}

/**
 * Returns a parameterized SQL condition that restricts a `threads` query to
 * the requested view. Tombstoned threads are always excluded.
 *
 * - inbox: status = 'active'.
 * - resolved: status = 'resolved'.
 * - sent: EXISTS an accepted outbound route for the thread.
 */
export function threadViewCondition(view: ThreadView): SQL {
  const notTombstoned = ne(threads.status, "tombstoned");
  switch (view) {
    case "inbox":
      return and(notTombstoned, eq(threads.status, "active")) as SQL;
    case "resolved":
      return and(notTombstoned, eq(threads.status, "resolved")) as SQL;
    case "sent":
      return and(
        notTombstoned,
        sql`EXISTS (SELECT 1 FROM outbound_routes WHERE outbound_routes.thread_id = ${threads.id})`,
      ) as SQL;
  }
}

/**
 * Normalizes a raw query parameter to a recognized view, defaulting to
 * "inbox". Unknown values are coerced to "inbox" so the API never leaks an
 * invalid view as a 500.
 */
export function normalizeThreadView(value: string | null | undefined): ThreadView {
  if (value && isThreadView(value)) return value;
  return "inbox";
}
