/**
 * Pure helpers for bounded delivery-route repair. Kept free of any `agents` or
 * `drizzle` import so the provider-message-id -> owning-thread resolution and
 * unresolved-record decisions can be unit-tested in a plain Node environment.
 *
 * A delivery event routes by provider `messageId` through D1 `outbound_routes`.
 * When that projection is lost (the outbound-route flush failed), the event
 * cannot be applied. We never invent routing: the provider message id is
 * authoritative, but only the owning ThreadAgent knows the canonical message.
 * Resolution re-joins the provider id to the owning thread via the send-intent
 * projection (which carries `provider_message_id` once a send is accepted /
 * post-accept uncertain). If that too is missing, we surface a bounded
 * unresolved repair record rather than guessing.
 */

/** Marker states stored in `route_repair_requests.state`. */
export const ROUTE_REPAIR_PENDING = "pending";
export const ROUTE_REPAIR_RESOLVED = "resolved";
export const ROUTE_REPAIR_UNRESOLVABLE = "unresolvable";

/** Bounded page size for a route-repair reconciliation pass. */
export const ROUTE_REPAIR_PAGE_SIZE = 50;

/** Max attempts before a repair record is surfaced as unresolvable. */
export const ROUTE_REPAIR_MAX_ATTEMPTS = 20;

/**
 * Resolves the owning thread for a provider message id from a send-intent
 * projection row. Returns the owning thread/mailbox/intent when known, or null
 * when the provider id has no projection (the send was never accepted, or the
 * projection itself is missing). Never fabricates a route.
 */
export function resolveOwnerFromSendIntent(input: {
  providerMessageId: string;
  rows: Array<{
    providerMessageId: string | null;
    threadId: string;
    mailboxId: string;
    intentId: string;
    state: string;
  }>;
}): { threadId: string; mailboxId: string; intentId: string; state: string } | null {
  if (!input.providerMessageId) return null;
  const match = input.rows.find((row) => row.providerMessageId === input.providerMessageId);
  if (!match) return null;
  return {
    threadId: match.threadId,
    mailboxId: match.mailboxId,
    intentId: match.intentId,
    state: match.state,
  };
}

/**
 * Decides the next state for a route-repair request after one bounded attempt.
 * A resolved repair (owning thread found and route re-enqueued) is "resolved".
 * A request whose owner cannot be identified stays pending until attempts are
 * exhausted, then surfaces as "unresolvable" for operator action. Never
 * invents a route and never drops the record.
 */
export function nextRouteRepairState(input: {
  resolved: boolean;
  attempts: number;
  maxAttempts?: number;
}): string {
  if (input.resolved) return ROUTE_REPAIR_RESOLVED;
  const max = input.maxAttempts ?? ROUTE_REPAIR_MAX_ATTEMPTS;
  if (input.attempts >= max) return ROUTE_REPAIR_UNRESOLVABLE;
  return ROUTE_REPAIR_PENDING;
}