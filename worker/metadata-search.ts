/**
 * D1 metadata-search query building. Kept free of any `agents` import so the
 * condition builders can be exercised in plain Node. Query fragments are always
 * bound as parameters (never string-interpolated); the user fragment is escaped
 * so a literal `%`/`_` is treated literally.
 */
import { and, eq, ne, sql, type SQL } from "drizzle-orm";

import { mailboxes, productDomains, threads } from "./db/schema";
import { escapeLikeFragment, type SearchCursor } from "./search-document";

export interface MetadataSearchFilters {
  /** User search fragment (never interpolated; bound and LIKE-escaped). */
  q: string;
  productDomainId?: string | null;
  mailboxId?: string | null;
  includeTombstoned?: boolean;
  cursor?: SearchCursor | null;
}

/**
 * Builds the parameterized WHERE conditions for a bounded D1 metadata search
 * across subject, participant name/address, and preview, joined to the mailbox
 * for Product/Domain filtering. Every value is bound as a SQL parameter; the
 * user fragment is LIKE-escaped so wildcard characters are literal.
 */
export function buildMetadataSearchConditions(filters: MetadataSearchFilters): SQL[] {
  const conditions: SQL[] = [];
  const q = filters.q.trim();
  if (q) {
    const pattern = `%${escapeLikeFragment(q)}%`;
    conditions.push(
      sql`(${threads.subject} LIKE ${pattern} ESCAPE '\' OR ${threads.participantName} LIKE ${pattern} ESCAPE '\' OR ${threads.participantAddress} LIKE ${pattern} ESCAPE '\' OR ${threads.preview} LIKE ${pattern} ESCAPE '\')`,
    );
  }
  if (filters.productDomainId) {
    conditions.push(eq(mailboxes.productDomainId, filters.productDomainId));
  }
  if (filters.mailboxId) {
    conditions.push(eq(threads.mailboxId, filters.mailboxId));
  }
  if (!filters.includeTombstoned) {
    conditions.push(ne(threads.status, "tombstoned"));
  }
  if (filters.cursor) {
    conditions.push(
      sql`(${threads.updatedAt} < ${filters.cursor.updatedAtSeconds} OR (${threads.updatedAt} = ${filters.cursor.updatedAtSeconds} AND ${threads.id} < ${filters.cursor.threadId}))`,
    );
  }
  return conditions;
}

/**
 * True when a Product/Domain filter and mailbox filter are consistent (the
 * mailbox belongs to the Product/Domain). Used to avoid returning results that
 * contradict a combined filter before querying.
 */
export function filtersAreConsistent(
  productDomainId: string | null | undefined,
  mailbox: { productDomainId: string | null } | null | undefined,
): boolean {
  if (!productDomainId || !mailbox) return true;
  return mailbox.productDomainId === productDomainId;
}

export { mailboxes, productDomains, threads };

/**
 * Re-exports the schema columns for the search endpoint so the result rows can
 * be selected through the same module that builds the conditions.
 */
export const metadataSearchColumns = {
  threadId: threads.id,
  mailboxId: threads.mailboxId,
  mailboxName: mailboxes.name,
  mailboxColor: mailboxes.color,
  subject: threads.subject,
  participantName: threads.participantName,
  participantAddress: threads.participantAddress,
  preview: threads.preview,
  unread: threads.unread,
  messageCount: threads.messageCount,
  status: threads.status,
  updatedAt: threads.updatedAt,
} as const;

export function combineConditions(conditions: SQL[]): SQL | undefined {
  return conditions.length ? and(...conditions) : undefined;
}