import { Agent, callable, getAgentByName } from "agents";
import type { AgentEmail } from "agents/email";
import { and, desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import PostalMime from "postal-mime";

import { inboundObjects, mailboxes, messages, productDomains, threads } from "./db/schema";
import type { AccessIdentity } from "./auth";
import { recordReplyAudit } from "./audit";
import { resolveThreadCandidates } from "./email-resolver";
import {
  buildDedupeKey,
  cleanPreview,
  MAX_RAW_EMAIL_BYTES,
  normalizeMailboxAddress,
  normalizeSubject,
  normalizedSenderMatchesThreadParticipant,
  orderedReferenceCandidates,
  r2RawObjectKey,
  resolveOccurredAt,
  splitReferencesHeader,
  toAttachmentBytes,
} from "./email-utils";
import type { InboundDraft } from "./thread-agent";

interface ReplyRequest {
  threadId: string;
  text: string;
  idempotencyKey: string;
  actor: AccessIdentity;
}

const INBOUND_PENDING = "pending";
const INBOUND_COMPLETE = "complete";

interface AddressLike {
  address?: string | undefined;
  name?: string | undefined;
}

/**
 * The mailbox ingress Agent. One instance per mailbox id. It is not the
 * canonical conversation store: it preserves raw MIME, claims an idempotent
 * inbound receipt, resolves the thread, and dispatches canonical data to the
 * owning ThreadAgent. The class name stays `EmailAgent` for Durable Object
 * migration compatibility.
 */
export class EmailAgent extends Agent<Env> {
  async onEmail(email: AgentEmail): Promise<void> {
    if (email.rawSize > MAX_RAW_EMAIL_BYTES) {
      email.setReject("Message too large");
      return;
    }

    const db = drizzle(this.env.DB);
    const [mailbox] = await db
      .select({
        id: mailboxes.id,
        address: mailboxes.address,
        name: mailboxes.name,
        active: mailboxes.active,
      })
      .from(mailboxes)
      .innerJoin(productDomains, eq(productDomains.id, mailboxes.productDomainId))
      .where(
        and(
          eq(mailboxes.id, this.name.toLowerCase()),
          eq(mailboxes.active, true),
          eq(productDomains.active, true),
          eq(productDomains.routingOnboarded, true),
        ),
      )
      .limit(1);
    if (!mailbox) {
      email.setReject("Unknown mailbox");
      return;
    }

    // Read the raw stream exactly once.
    const raw = await email.getRaw();
    // Enforce the size bound on the actual bytes, not just the envelope claim.
    if (raw.byteLength > MAX_RAW_EMAIL_BYTES) {
      email.setReject("Message too large");
      return;
    }

    // Derive the dedupe Message-ID from the raw headers (normalized) BEFORE
    // any parsing or downstream work so raw MIME is preserved first.
    const headerMessageId = email.headers.get("message-id")?.trim() || null;
    const dedupeKey = await buildDedupeKey(mailbox.id, headerMessageId, raw);
    const objectKey = await r2RawObjectKey(mailbox.id, dedupeKey);

    const now = new Date();
    // Preserve raw MIME in R2 BEFORE parsing/downstream work. Object key is
    // deterministic so a retry addresses the same object. Conditional PUT
    // (If-None-Match) keeps the object immutable: a duplicate delivery returns
    // null (already exists) which is a successful no-op, so the first preserved
    // evidence is never overwritten.
    await this.env.MAIL_OBJECTS.put(objectKey, raw, {
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: { contentType: "message/rfc822" },
      customMetadata: { mailboxId: mailbox.id },
    });

    // Idempotent processing claim. Honor a previously resolved thread id so a
    // retry replays into the same thread.
    const [receipt] = await db
      .select({
        objectKey: inboundObjects.objectKey,
        processingState: inboundObjects.processingState,
        threadId: inboundObjects.threadId,
      })
      .from(inboundObjects)
      .where(eq(inboundObjects.objectKey, objectKey))
      .limit(1);

    if (receipt?.processingState === INBOUND_COMPLETE) {
      // Already fully dispatched and committed; nothing further to do.
      return;
    }

    // Now parse (raw already preserved).
    const parsed = await PostalMime.parse(raw);
    const providerMessageId = headerMessageId ?? (parsed.messageId?.trim() || null);

    // Resolve an existing thread by In-Reply-To, then References newest-first.
    // A previously resolved thread id (from a prior retry) always wins.
    const candidates = orderedReferenceCandidates(parsed.inReplyTo, splitReferencesHeader(parsed.references));
    const participantAddress = parsed.from?.address || email.from;
    const normalizedSender = normalizeMailboxAddress(participantAddress);
    let resolvedThreadId = receipt?.threadId ?? null;
    if (!resolvedThreadId && candidates.length > 0) {
      const candidateThreadId = await resolveThreadCandidates(db, mailbox.id, candidates);
      if (candidateThreadId) {
        // Unsigned RFC references are untrusted hints only. When they resolve an
        // existing thread, the message is only appended to that thread if the
        // normalized sender still matches the thread's single current participant
        // address. A mismatch means the references were repurposed or forged; do
        // NOT append — start a fresh thread instead.
        const [candidateThread] = await db
          .select({ participantAddress: threads.participantAddress })
          .from(threads)
          .where(eq(threads.id, candidateThreadId))
          .limit(1);
        const participant = candidateThread?.participantAddress ?? null;
        if (participant !== null && normalizedSenderMatchesThreadParticipant(normalizedSender, participant)) {
          resolvedThreadId = candidateThreadId;
        }
      }
    }
    resolvedThreadId = resolvedThreadId ?? crypto.randomUUID();

    // Create a D1 thread directory row when the thread is new.
    const subject = normalizeSubject(parsed.subject || "No subject");
    const participantName = parsed.from?.name || null;
    const [existingThread] = await db
      .select({ id: threads.id })
      .from(threads)
      .where(eq(threads.id, resolvedThreadId))
      .limit(1);
    if (!existingThread) {
      await db
        .insert(threads)
        .values({
          id: resolvedThreadId,
          mailboxId: mailbox.id,
          subject,
          participantName,
          participantAddress,
          preview: cleanPreview(parsed.text || ""),
          unread: true,
          messageCount: 0,
          updatedAt: now,
          createdAt: now,
        })
        .onConflictDoNothing();
    }

    // Persist the selected thread id on the receipt before dispatch so a
    // retry replays into the same thread (never regenerate it).
    await db
      .insert(inboundObjects)
      .values({
        objectKey,
        mailboxId: mailbox.id,
        threadId: resolvedThreadId,
        dedupeKey,
        processingState: INBOUND_PENDING,
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: inboundObjects.objectKey,
        set: { threadId: resolvedThreadId, processingState: INBOUND_PENDING, updatedAt: now },
      });

    const textBody = (parsed.text?.trim() || "This message has no plain-text body.").slice(0, 200_000);
    // Normalize sender/recipient addresses before canonical storage; display
    // names are preserved separately where available.
    const recipients: InboundDraft["recipients"] = [
      { type: "to", normalizedAddress: normalizeMailboxAddress(mailbox.address), displayName: mailbox.name },
      ...toRecipients(parsed.to, "to"),
      ...toRecipients(parsed.cc, "cc"),
    ];
    const inboxDraft: InboundDraft = {
      dedupeKey,
      objectKey,
      mailboxId: mailbox.id,
      providerMessageId,
      rfcMessageId: providerMessageId,
      inReplyTo: parsed.inReplyTo?.trim() || null,
      references: splitReferencesHeader(parsed.references),
      senderIdentity: normalizedSender,
      replyTo: parsed.replyTo?.[0]?.address ? normalizeMailboxAddress(parsed.replyTo[0].address) : null,
      subject: parsed.subject || subject,
      plainText: textBody,
      html: parsed.html || null,
      occurredAt: resolveOccurredAt(parsed.date, now),
      recipients,
      attachments: (parsed.attachments ?? []).map((attachment) => {
        const content = toAttachmentBytes(attachment.content);
        return {
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          size: content?.byteLength ?? null,
          contentId: attachment.contentId ?? null,
          disposition: attachment.disposition,
          content,
        };
      }),
    };

    try {
      const agent = await getAgentByName<Env, import("./thread-agent").ThreadAgent>(
        this.env.ThreadAgent,
        resolvedThreadId,
      );
      await agent.ingestInbound(inboxDraft);
      await db
        .update(inboundObjects)
        .set({ processingState: INBOUND_COMPLETE, updatedAt: now })
        .where(eq(inboundObjects.objectKey, objectKey));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Ingestion failed";
      await db
        .update(inboundObjects)
        .set({ lastError: message.slice(0, 500), updatedAt: now })
        .where(eq(inboundObjects.objectKey, objectKey));
      console.error("Mailbox ingress dispatch failed", { mailboxId: mailbox.id, threadId: resolvedThreadId, error });
      throw error;
    }
  }

  /**
   * Recovers a stale pending inbound dispatch from the immutable R2 raw object.
   * Called by scheduled reconciliation when a receipt is stale but its raw MIME
   * still exists. Re-reads the object exactly once, re-parses, and re-dispatches
   * idempotently to the resolved ThreadAgent (the same dedupe/thread semantics
   * as a normal delivery). Marks the receipt complete only after the ThreadAgent
   * confirms commit. Never deletes the object.
   */
  @callable()
  async recoverInboundDispatch(input: { objectKey: string; threadId: string }): Promise<{
    complete: boolean;
    messageId: string | null;
  }> {
    const db = drizzle(this.env.DB);
    const [receipt] = await db
      .select({ dedupeKey: inboundObjects.dedupeKey, mailboxId: inboundObjects.mailboxId, threadId: inboundObjects.threadId, processingState: inboundObjects.processingState })
      .from(inboundObjects)
      .where(eq(inboundObjects.objectKey, input.objectKey))
      .limit(1);
    if (!receipt) return { complete: false, messageId: null };
    if (receipt.processingState === "complete") return { complete: true, messageId: null };

    const raw = await this.env.MAIL_OBJECTS.get(input.objectKey);
    if (!raw) {
      // Raw MIME is gone; nothing recoverable. Surface as missing and move on.
      await db
        .update(inboundObjects)
        .set({ orphanState: "orphan_missing_raw", lastError: "raw object missing", updatedAt: new Date() })
        .where(eq(inboundObjects.objectKey, input.objectKey));
      return { complete: false, messageId: null };
    }
    const rawBytes = new Uint8Array(await raw.arrayBuffer());
    const parsed = await PostalMime.parse(rawBytes);
    const providerMessageId = parsed.messageId?.trim() || null;
    const dedupeKey = receipt.dedupeKey ?? (await buildDedupeKey(receipt.mailboxId, providerMessageId, rawBytes));
    const objectKey = input.objectKey;
    const normalizedSender = normalizeMailboxAddress(parsed.from?.address || "");
    const now = new Date();
    const draft: InboundDraft = {
      dedupeKey,
      objectKey,
      mailboxId: receipt.mailboxId,
      providerMessageId,
      rfcMessageId: providerMessageId,
      inReplyTo: parsed.inReplyTo?.trim() || null,
      references: splitReferencesHeader(parsed.references),
      senderIdentity: normalizedSender,
      replyTo: parsed.replyTo?.[0]?.address ? normalizeMailboxAddress(parsed.replyTo[0].address) : null,
      subject: parsed.subject || "No subject",
      plainText: (parsed.text?.trim() || "This message has no plain-text body.").slice(0, 200_000),
      html: parsed.html || null,
      occurredAt: resolveOccurredAt(parsed.date, now),
      recipients: [
        ...toRecipients(parsed.to, "to"),
        ...toRecipients(parsed.cc, "cc"),
      ],
      attachments: (parsed.attachments ?? []).map((attachment) => {
        const content = toAttachmentBytes(attachment.content);
        return {
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          size: content?.byteLength ?? null,
          contentId: attachment.contentId ?? null,
          disposition: attachment.disposition,
          content,
        };
      }),
    };

    try {
      const agent = await getAgentByName<Env, import("./thread-agent").ThreadAgent>(
        this.env.ThreadAgent,
        receipt.threadId || input.threadId,
      );
      const result = await agent.ingestInbound(draft);
      await db
        .update(inboundObjects)
        .set({
          processingState: "complete",
          threadId: receipt.threadId || input.threadId,
          dedupeKey,
          objectKey,
          orphanState: null,
          lastError: null,
          updatedAt: now,
        })
        .where(eq(inboundObjects.objectKey, objectKey));
      return { complete: true, messageId: result.messageId };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Recovery ingest failed";
      await db
        .update(inboundObjects)
        .set({ lastError: message.slice(0, 500), updatedAt: now })
        .where(eq(inboundObjects.objectKey, objectKey));
      console.error("Inbound recovery dispatch failed", { mailboxId: receipt.mailboxId, objectKey, error });
      return { complete: false, messageId: null };
    }
  }

  /**
   * @deprecated Retained only for rollback. The human-approved send-intent flow
   * (`ThreadAgent.submitSendIntent`) is now the only live outbound route; this
   * legacy method wrote outbound messages to the D1 `messages` table, which new
   * outbound no longer does. There is no live HTTP route calling this method.
   */
  async sendReply(input: ReplyRequest): Promise<{ messageId: string }> {
    if (String(this.env.SEND_ENABLED) !== "true") throw new Error("Email sending is disabled");

    const db = drizzle(this.env.DB);
    const [thread] = await db
      .select({
        id: threads.id,
        subject: threads.subject,
        participantAddress: threads.participantAddress,
        mailboxId: threads.mailboxId,
        mailboxAddress: mailboxes.address,
        mailboxName: mailboxes.name,
        messageCount: threads.messageCount,
      })
      .from(threads)
      .innerJoin(mailboxes, eq(mailboxes.id, threads.mailboxId))
      .where(and(eq(threads.id, input.threadId), eq(threads.mailboxId, this.name.toLowerCase())))
      .limit(1);
    if (!thread) throw new Error("Thread not found");

    const dedupeKey = `outbound:${input.idempotencyKey}`;
    const [existing] = await db
      .select({ id: messages.id, providerMessageId: messages.providerMessageId, status: messages.status })
      .from(messages)
      .where(and(eq(messages.mailboxId, thread.mailboxId), eq(messages.dedupeKey, dedupeKey)))
      .limit(1);
    if (existing?.providerMessageId) {
      await recordReplyAudit(db, {
        actor: input.actor,
        mailboxId: thread.mailboxId,
        threadId: thread.id,
        messageId: existing.id,
        idempotencyKey: input.idempotencyKey,
        providerMessageId: existing.providerMessageId,
      });
      return { messageId: existing.providerMessageId };
    }
    if (existing?.status === "pending") throw new Error("This reply is already being processed");

    const [latest] = await db
      .select({ providerMessageId: messages.providerMessageId })
      .from(messages)
      .where(eq(messages.threadId, thread.id))
      .orderBy(desc(messages.occurredAt))
      .limit(1);
    const id = existing?.id || crypto.randomUUID();
    const now = new Date();

    if (existing) {
      await db
        .update(messages)
        .set({ textBody: input.text, status: "pending", occurredAt: now })
        .where(eq(messages.id, existing.id));
    } else {
      await db.insert(messages).values({
        id,
        threadId: thread.id,
        mailboxId: thread.mailboxId,
        direction: "outbound",
        fromAddress: thread.mailboxAddress,
        toAddress: thread.participantAddress,
        subject: `Re: ${thread.subject}`,
        textBody: input.text,
        inReplyTo: latest?.providerMessageId || null,
        dedupeKey,
        status: "pending",
        occurredAt: now,
      });
    }

    // Only an Email Service send failure marks the outbound message failed. A
    // delivered message must never be marked failed by a downstream persistence
    // or audit error, so those steps live outside this try/catch.
    let sent: { messageId: string };
    try {
      sent = await this.sendEmail({
        binding: this.env.EMAIL,
        to: thread.participantAddress,
        from: { email: thread.mailboxAddress, name: thread.mailboxName },
        replyTo: thread.mailboxAddress,
        subject: `Re: ${thread.subject}`,
        text: input.text,
        inReplyTo: latest?.providerMessageId || undefined,
        secret: this.env.EMAIL_SECRET,
      });
    } catch (error) {
      await db.update(messages).set({ status: "failed" }).where(eq(messages.id, id));
      throw error;
    }

    await db.update(messages).set({ status: "sent", providerMessageId: sent.messageId }).where(eq(messages.id, id));
    await db
      .update(threads)
      .set({
        preview: cleanPreview(input.text),
        unread: false,
        messageCount: thread.messageCount + 1,
        updatedAt: now,
      })
      .where(eq(threads.id, thread.id));
    await recordReplyAudit(db, {
      actor: input.actor,
      mailboxId: thread.mailboxId,
      threadId: thread.id,
      messageId: id,
      idempotencyKey: input.idempotencyKey,
      providerMessageId: sent.messageId,
    });

    // Dual-write: make the accepted outbound message visible in canonical
    // ThreadAgent detail until the reply route moves fully into ThreadAgent.
    try {
      const agent = await getAgentByName<Env, import("./thread-agent").ThreadAgent>(
        this.env.ThreadAgent,
        thread.id,
      );
      await agent.commitOutbound({
        mailboxId: thread.mailboxId,
        senderIdentity: normalizeMailboxAddress(thread.mailboxAddress),
        dedupeKey,
        providerMessageId: sent.messageId,
        inReplyTo: latest?.providerMessageId || null,
        subject: `Re: ${thread.subject}`,
        text: input.text,
        occurredAt: now.getTime() / 1000,
      });
    } catch (error) {
      console.error("Outbound ThreadAgent commit failed", { threadId: thread.id, error });
    }

    return { messageId: sent.messageId };
  }
}

/** Normalizes To/CC address lists into recipient rows (deduplicated by type). */
function toRecipients(
  addresses: AddressLike[] | undefined,
  type: "to" | "cc",
): InboundDraft["recipients"] {
  if (!addresses) return [];
  const seen = new Set<string>();
  const out: InboundDraft["recipients"] = [];
  for (const address of addresses) {
    if (!address.address) continue;
    const normalized = normalizeMailboxAddress(address.address);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push({ type, normalizedAddress: normalized, displayName: address.name || null });
  }
  return out;
}