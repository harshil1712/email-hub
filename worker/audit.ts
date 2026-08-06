import { drizzle } from "drizzle-orm/d1";

import type { AccessIdentity } from "./auth";
import { auditEvents } from "./db/schema";

export interface ReplyAuditInput {
  actor: AccessIdentity;
  mailboxId: string;
  threadId: string;
  messageId: string;
  idempotencyKey: string;
  providerMessageId: string;
}

/**
 * Records a successful outbound reply action. Uses a unique
 * (mailbox_id, action, idempotency_key) constraint so duplicate requests do not
 * produce duplicate audit events. Inserting uses `onConflictDoNothing()` so the
 * call is safe to run on an idempotent retry.
 */
export async function recordReplyAudit(
  db: ReturnType<typeof drizzle>,
  input: ReplyAuditInput,
): Promise<void> {
  await db
    .insert(auditEvents)
    .values({
      id: crypto.randomUUID(),
      actorSubject: input.actor.subject,
      actorEmail: input.actor.email,
      action: "reply.sent",
      mailboxId: input.mailboxId,
      threadId: input.threadId,
      messageId: input.messageId,
      idempotencyKey: input.idempotencyKey,
      metadata: JSON.stringify({ providerMessageId: input.providerMessageId }),
      occurredAt: new Date(),
    })
    .onConflictDoNothing();
}

export interface ConfigAuditInput {
  actor: AccessIdentity;
  /** One of the Product/Domain or mailbox admin action names, e.g. `product_domain.create`. */
  action: string;
  productDomainId?: string | null;
  mailboxId?: string | null;
  /** Bounded, non-secret metadata: identifiers and changed field names only. Never message content or secrets. */
  metadata?: Record<string, unknown>;
}

/**
 * Records a configuration (Product/Domain or mailbox) administration action.
 * The actor is the verified authenticated identity from the auth middleware.
 * `metadata` must only carry bounded identifiers and field names — never email
 * content, addresses lists, or secrets. A random id means the shared unique
 * (mailbox_id, action, idempotency_key) index treats each config event as
 * distinct (idempotency_key is null here, and NULLs are distinct in SQLite), so
 * every create/update/enable/disable/delete is independently auditable.
 */
export async function recordConfigAudit(
  db: ReturnType<typeof drizzle>,
  input: ConfigAuditInput,
): Promise<void> {
  await db
    .insert(auditEvents)
    .values({
      id: crypto.randomUUID(),
      actorSubject: input.actor.subject,
      actorEmail: input.actor.email,
      action: input.action,
      mailboxId: input.mailboxId ?? null,
      threadId: null,
      messageId: null,
      canonicalMessageId: null,
      idempotencyKey: null,
      metadata: JSON.stringify({
        productDomainId: input.productDomainId ?? null,
        ...(input.metadata ?? {}),
      }),
      occurredAt: new Date(),
    })
    .onConflictDoNothing();
}