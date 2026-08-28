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
  routingKey,
  resolveOccurredAt,
  splitReferencesHeader,
  toAttachmentBytes,
} from "./email-utils";
import {
  decideIngressReceiptClaim,
  emailAgentMigrationsToApply,
  INGRESS_CLAIM_LEASE_SECONDS,
  INGRESS_MAILBOX_RATE_LIMIT,
  INGRESS_RATE_WINDOW_SECONDS,
} from "./email-agent-schema";
import { fixedWindowStart, rateLimitAllows } from "./rate-limit";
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

interface EmailIngressAgentState {
  ingressWindowStartedAt: number;
  ingressRequestCount: number;
}

/**
 * The mailbox ingress Agent. One instance per mailbox id. It is not the
 * canonical conversation store: it preserves raw MIME, claims an idempotent
 * inbound receipt, resolves the thread, and dispatches canonical data to the
 * owning ThreadAgent. The class name stays `EmailAgent` for Durable Object
 * migration compatibility.
 */
export class EmailAgent extends Agent<Env, EmailIngressAgentState> {
  initialState: EmailIngressAgentState = {
    ingressWindowStartedAt: 0,
    ingressRequestCount: 0,
  };

  private readSchemaVersion(): number {
    try {
      return this.ctx.storage.sql
        .exec("SELECT version FROM schema_meta WHERE id = 1")
        .toArray()[0]?.version as number;
    } catch {
      return 0;
    }
  }

  private ensureSchema(): void {
    for (const migration of emailAgentMigrationsToApply(this.readSchemaVersion())) {
      this.ctx.storage.transactionSync(() => {
        for (const statement of migration.statements) this.ctx.storage.sql.exec(statement);
        this.ctx.storage.sql.exec(
          `INSERT INTO schema_meta (id, version) VALUES (1, ?)
           ON CONFLICT(id) DO UPDATE SET version = excluded.version, updated_at = unixepoch()`,
          migration.version,
        );
      });
    }
  }

  override async onStart(): Promise<void> {
    this.ensureSchema();
  }

  /**
   * Enforces a conservative mailbox-wide burst cap in built-in Agent state.
   * This needs no custom schema expansion, so a Worker rollback remains safe.
   */
  private inboundRateLimitAllows(nowEpoch: number): boolean {
    const windowStartedAt = fixedWindowStart(nowEpoch, INGRESS_RATE_WINDOW_SECONDS);
    const requestCount =
      this.state.ingressWindowStartedAt === windowStartedAt
        ? this.state.ingressRequestCount
        : 0;
    if (!rateLimitAllows(requestCount, INGRESS_MAILBOX_RATE_LIMIT)) return false;
    // setState reserves the slot before the first downstream await, including
    // when many deliveries reach this mailbox concurrently.
    this.setState({
      ingressWindowStartedAt: windowStartedAt,
      ingressRequestCount: requestCount + 1,
    });
    return true;
  }

  /**
   * Serializes a mailbox-local dedupe claim in Agent SQLite. A live lease makes
   * an interleaved duplicate a successful no-op; a stale/failed lease can be
   * reclaimed while preserving the exact same thread UUID.
   */
  private claimInboundReceipt(input: {
    dedupeKey: string;
    objectKey: string;
    preferredThreadId: string | null;
    nowEpoch: number;
  }):
    | { action: "dispatch"; claimToken: string; threadId: string; routingResolved: boolean }
    | { action: "already_complete" | "already_claimed" } {
    let result:
      | { action: "dispatch"; claimToken: string; threadId: string; routingResolved: boolean }
      | { action: "already_complete" | "already_claimed" } = { action: "already_claimed" };

    this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec(
          `SELECT thread_id, routing_resolved, processing_state, lease_expires_at
           FROM inbound_receipts WHERE dedupe_key = ?`,
          input.dedupeKey,
        )
        .toArray()[0] as
        | {
            thread_id: string;
            routing_resolved: number;
            processing_state: string;
            lease_expires_at: number | null;
          }
        | undefined;
      const decision = decideIngressReceiptClaim(
        existing
          ? {
              processingState: existing.processing_state,
              leaseExpiresAt: existing.lease_expires_at,
            }
          : null,
        input.nowEpoch,
      );
      if (decision !== "dispatch") {
        result = { action: decision };
        return;
      }

      const claimToken = crypto.randomUUID();
      const threadId = existing?.thread_id ?? input.preferredThreadId ?? crypto.randomUUID();
      const routingResolved = existing
        ? existing.routing_resolved === 1
        : input.preferredThreadId !== null;
      const leaseExpiresAt = input.nowEpoch + INGRESS_CLAIM_LEASE_SECONDS;
      if (existing) {
        this.ctx.storage.sql.exec(
          `UPDATE inbound_receipts SET claim_token = ?, lease_expires_at = ?,
             attempts = attempts + 1, last_error = NULL, updated_at = ?
           WHERE dedupe_key = ?`,
          claimToken,
          leaseExpiresAt,
          input.nowEpoch,
          input.dedupeKey,
        );
      } else {
        this.ctx.storage.sql.exec(
          `INSERT INTO inbound_receipts (
             dedupe_key, object_key, thread_id, routing_resolved,
             processing_state, claim_token, lease_expires_at, attempts,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'pending', ?, ?, 1, ?, ?)`,
          input.dedupeKey,
          input.objectKey,
          threadId,
          routingResolved ? 1 : 0,
          claimToken,
          leaseExpiresAt,
          input.nowEpoch,
          input.nowEpoch,
        );
      }
      result = { action: "dispatch", claimToken, threadId, routingResolved };
    });
    return result;
  }

  private resolveLocalRoutingCandidates(candidates: string[]): string | null {
    for (const candidate of candidates) {
      const row = this.ctx.storage.sql
        .exec("SELECT thread_id FROM routing_keys WHERE routing_key = ?", candidate)
        .toArray()[0] as { thread_id: string } | undefined;
      if (row?.thread_id) return row.thread_id;
    }
    return null;
  }

  private setResolvedThread(dedupeKey: string, claimToken: string, threadId: string): void {
    this.ctx.storage.sql.exec(
      `UPDATE inbound_receipts SET thread_id = ?, routing_resolved = 1, updated_at = unixepoch()
       WHERE dedupe_key = ? AND claim_token = ? AND processing_state = 'pending'`,
      threadId,
      dedupeKey,
      claimToken,
    );
  }

  private recordPendingDispatch(input: {
    dedupeKey: string;
    objectKey: string;
    threadId: string;
  }): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO pending_dispatches (
         dedupe_key, object_key, thread_id, state, attempts, updated_at
       ) VALUES (?, ?, ?, 'pending', 0, unixepoch())
       ON CONFLICT(dedupe_key) DO UPDATE SET
         object_key = excluded.object_key,
         thread_id = excluded.thread_id,
         state = 'pending',
         updated_at = unixepoch()`,
      input.dedupeKey,
      input.objectKey,
      input.threadId,
    );
  }

  private completeInboundReceipt(input: {
    dedupeKey: string;
    claimToken: string;
    threadId: string;
    routingKeys: string[];
  }): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `UPDATE inbound_receipts SET processing_state = 'complete', thread_id = ?,
           routing_resolved = 1, claim_token = NULL, lease_expires_at = NULL,
           last_error = NULL, updated_at = unixepoch()
         WHERE dedupe_key = ? AND claim_token = ?`,
        input.threadId,
        input.dedupeKey,
        input.claimToken,
      );
      this.ctx.storage.sql.exec(
        `UPDATE pending_dispatches SET state = 'complete', attempts = attempts + 1,
           last_error = NULL, updated_at = unixepoch() WHERE dedupe_key = ?`,
        input.dedupeKey,
      );
      for (const key of new Set(input.routingKeys.filter(Boolean))) {
        this.ctx.storage.sql.exec(
          `INSERT INTO routing_keys (routing_key, thread_id) VALUES (?, ?)
           ON CONFLICT(routing_key) DO NOTHING`,
          key,
          input.threadId,
        );
      }
    });
  }

  private failInboundReceipt(dedupeKey: string, claimToken: string, error: string): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `UPDATE inbound_receipts SET claim_token = NULL, lease_expires_at = 0,
           last_error = ?, updated_at = unixepoch()
         WHERE dedupe_key = ? AND claim_token = ?`,
        error,
        dedupeKey,
        claimToken,
      );
      this.ctx.storage.sql.exec(
        `UPDATE pending_dispatches SET attempts = attempts + 1, last_error = ?,
           updated_at = unixepoch() WHERE dedupe_key = ?`,
        error,
        dedupeKey,
      );
    });
  }

  private recordRecoveredComplete(input: {
    dedupeKey: string;
    objectKey: string;
    threadId: string;
    providerMessageId: string | null;
  }): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO inbound_receipts (
           dedupe_key, object_key, thread_id, routing_resolved, processing_state,
           attempts, created_at, updated_at
         ) VALUES (?, ?, ?, 1, 'complete', 1, unixepoch(), unixepoch())
         ON CONFLICT(dedupe_key) DO UPDATE SET
           thread_id = excluded.thread_id, routing_resolved = 1,
           processing_state = 'complete', claim_token = NULL,
           lease_expires_at = NULL, last_error = NULL, updated_at = unixepoch()`,
        input.dedupeKey,
        input.objectKey,
        input.threadId,
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO pending_dispatches (dedupe_key, object_key, thread_id, state, attempts)
         VALUES (?, ?, ?, 'complete', 1)
         ON CONFLICT(dedupe_key) DO UPDATE SET
           thread_id = excluded.thread_id, state = 'complete',
           last_error = NULL, updated_at = unixepoch()`,
        input.dedupeKey,
        input.objectKey,
        input.threadId,
      );
      if (input.providerMessageId) {
        this.ctx.storage.sql.exec(
          `INSERT INTO routing_keys (routing_key, thread_id) VALUES (?, ?)
           ON CONFLICT(routing_key) DO NOTHING`,
          routingKey(input.providerMessageId),
          input.threadId,
        );
      }
    });
  }

  async onEmail(email: AgentEmail): Promise<void> {
    this.ensureSchema();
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

    if (!this.inboundRateLimitAllows(Math.floor(Date.now() / 1000))) {
      console.warn("Inbound email rate limited", { mailboxId: mailbox.id });
      email.setReject("Mailbox is receiving mail too quickly; retry later");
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
      // Import completed legacy/D1 state into the mailbox-local receipt store so
      // later duplicates remain local no-ops. A complete row should always have
      // a thread id; if it does not, D1 still remains the conservative authority.
      if (receipt.threadId) {
        this.recordRecoveredComplete({
          dedupeKey,
          objectKey,
          threadId: receipt.threadId,
          providerMessageId: headerMessageId,
        });
      }
      return;
    }

    const claim = this.claimInboundReceipt({
      dedupeKey,
      objectKey,
      preferredThreadId: receipt?.threadId ?? null,
      nowEpoch: Math.floor(now.getTime() / 1000),
    });
    if (claim.action !== "dispatch") {
      // Another invocation for this mailbox already owns the live lease, or the
      // receipt is complete. Raw MIME is durably preserved, so acknowledging
      // this duplicate cannot lose the message.
      return;
    }

    // Now parse (raw already preserved). Release the lease on deterministic
    // pre-dispatch failures so an immediate provider retry can reclaim the same
    // mailbox-local receipt/thread instead of waiting for lease expiry.
    let parsed: Awaited<ReturnType<typeof PostalMime.parse>>;
    try {
      parsed = await PostalMime.parse(raw);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Email parse failed";
      this.failInboundReceipt(dedupeKey, claim.claimToken, message.slice(0, 500));
      throw error;
    }
    const providerMessageId = headerMessageId ?? (parsed.messageId?.trim() || null);

    // Resolve an existing thread by In-Reply-To, then References newest-first.
    // A previously resolved thread id (from a prior retry) always wins.
    const candidates = orderedReferenceCandidates(parsed.inReplyTo, splitReferencesHeader(parsed.references));
    const participantAddress = parsed.from?.address || email.from;
    const normalizedSender = normalizeMailboxAddress(participantAddress);
    let resolvedThreadId = claim.routingResolved ? claim.threadId : null;
    if (!resolvedThreadId && candidates.length > 0) {
      // The mailbox-local routing map is authoritative for recently committed
      // ingress even while its D1 projection is catching up; D1 remains the
      // global/legacy fallback.
      const candidateThreadId =
        this.resolveLocalRoutingCandidates(candidates) ??
        (await resolveThreadCandidates(db, mailbox.id, candidates));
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
    // The random UUID was allocated atomically with the local dedupe receipt;
    // every duplicate/retry reuses it rather than generating another thread.
    resolvedThreadId = resolvedThreadId ?? claim.threadId;
    this.setResolvedThread(dedupeKey, claim.claimToken, resolvedThreadId);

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
    this.recordPendingDispatch({ dedupeKey, objectKey, threadId: resolvedThreadId });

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
      this.completeInboundReceipt({
        dedupeKey,
        claimToken: claim.claimToken,
        threadId: resolvedThreadId,
        routingKeys: providerMessageId ? [routingKey(providerMessageId)] : [],
      });
      await db
        .update(inboundObjects)
        .set({ processingState: INBOUND_COMPLETE, updatedAt: now })
        .where(eq(inboundObjects.objectKey, objectKey));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Ingestion failed";
      this.failInboundReceipt(dedupeKey, claim.claimToken, message.slice(0, 500));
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
    this.ensureSchema();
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
      const resolvedThreadId = receipt.threadId || input.threadId;
      this.recordRecoveredComplete({
        dedupeKey,
        objectKey,
        threadId: resolvedThreadId,
        providerMessageId,
      });
      await db
        .update(inboundObjects)
        .set({
          processingState: "complete",
          threadId: resolvedThreadId,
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