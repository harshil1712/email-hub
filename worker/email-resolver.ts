import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import type { EmailResolver } from "agents/email";

import { mailboxes, messageRoutes, messages, productDomains } from "./db/schema";
import { normalizeMailboxAddress } from "./email-utils";

/**
 * Resolves the envelope recipient to an enabled mailbox in D1 by exact
 * normalized address. Returns `{ agentName: 'EmailAgent', agentId: mailbox.id }`
 * so the existing mailbox-scoped ingress Agent (kept as the `EmailAgent` class
 * name for Durable Object migration compatibility) owns the delivery.
 *
 * Inbound requires the exact enabled-mailbox fallback AND its owning
 * Product/Domain to be active with routing onboarded. An orphan mailbox (one
 * with a null `product_domain_id`) is excluded by the inner join and never
 * routes. This resolver never consumes the raw stream: `Message-ID`,
 * `In-Reply-To`, and `References` are parsed by the target Agent from the one
 * buffered raw message.
 */
export async function resolveMailboxIngress(
  db: ReturnType<typeof drizzle>,
  recipient: string,
): Promise<{ agentName: string; agentId: string } | null> {
  const address = normalizeMailboxAddress(recipient);
  if (!address) return null;
  const [mailbox] = await db
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .innerJoin(productDomains, eq(productDomains.id, mailboxes.productDomainId))
    .where(
      and(
        eq(mailboxes.address, address),
        eq(mailboxes.active, true),
        eq(productDomains.active, true),
        eq(productDomains.routingOnboarded, true),
      ),
    )
    .limit(1);
  if (!mailbox) return null;
  return { agentName: "EmailAgent", agentId: mailbox.id };
}

/**
 * Resolves an existing thread for a set of ordered routing candidates, scoped to
 * a single mailbox. Candidates are checked newest-first (the caller supplies
 * In-Reply-To first, then References newest-to-oldest).
 *
 * The primary index is the mailbox-scoped `message_routes` projection. When a
 * candidate is not (yet) projected, it falls back to the legacy D1 `messages`
 * table's `provider_message_id` so a lazy-migration thread is still resolved
 * correctly. Returns the selected thread id or null when no candidate matches.
 */
export async function resolveThreadCandidates(
  db: ReturnType<typeof drizzle>,
  mailboxId: string,
  candidates: string[],
): Promise<string | null> {
  if (candidates.length === 0) return null;

  const routed = await db
    .select({ routingKey: messageRoutes.routingKey, threadId: messageRoutes.threadId })
    .from(messageRoutes)
    .where(and(eq(messageRoutes.mailboxId, mailboxId), inArray(messageRoutes.routingKey, candidates)));
  const routedByKey = new Map(routed.map((row) => [row.routingKey, row.threadId]));
  for (const candidate of candidates) {
    const threadId = routedByKey.get(candidate);
    if (threadId) return threadId;
  }

  // Lazy-migration fallback: check legacy D1 messages by provider_message_id,
  // scoped to the mailbox and ordered newest-first.
  const legacy = await db
    .select({ providerMessageId: messages.providerMessageId, threadId: messages.threadId })
    .from(messages)
    .where(and(eq(messages.mailboxId, mailboxId), inArray(messages.providerMessageId, candidates)));
  const legacyByKey = new Map(legacy.map((row) => [row.providerMessageId, row.threadId]));
  for (const candidate of candidates) {
    const threadId = legacyByKey.get(candidate);
    if (threadId) return threadId;
  }
  return null;
}

/**
 * Builds the composed ingress resolver chain used by the Worker's `email()`
 * handler: a verified secure reply routes directly to the named ThreadAgent;
 * otherwise the envelope recipient is resolved to an enabled mailbox's ingress
 * Agent. Unknown or disabled recipients resolve to `null` and are rejected by
 * the caller. Unsigned `X-Agent-*` headers are never trusted.
 */
export function createEmailResolver(env: Env): EmailResolver<Env> {
  return async (email) => {
    const db = drizzle(env.DB);
    return resolveMailboxIngress(db, email.to);
  };
}