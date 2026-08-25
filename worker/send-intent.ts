/**
 * Pure helpers for the human-approved outbound send-intent state machine and the
 * exact immutable payload snapshot. Kept free of any `agents` or `drizzle`
 * import so transitions, hashing, and payload building can be unit-tested in a
 * plain Node environment.
 *
 * A send intent is an exact human-approved outbound command. It is not a
 * conversation message and never appears in canonical history until Email
 * Service accepts the send.
 */

import type { OutboundAttachmentHandle } from "./outbound-attachments";

export type SendIntentState =
  | "approved"
  | "submitting"
  | "accepted"
  | "uncertain"
  | "failed"
  | "cancelled";

export const SEND_INTENT_STATES: readonly SendIntentState[] = [
  "approved",
  "submitting",
  "accepted",
  "uncertain",
  "failed",
  "cancelled",
];

/**
 * Legal send-intent transitions. A transition not listed here is rejected.
 *
 * - approved -> submitting   (start the external send)
 * - submitting -> accepted   (Email Service returned a provider message id)
 * - submitting -> uncertain  (any exception after the external call began)
 * - submitting -> failed     (definitive rejection before acceptance)
 * - approved -> cancelled    (operator cancels an unsent intent)
 * - uncertain -> approved    (operator reconciliation re-approves for resubmit)
 * - uncertain -> cancelled   (operator abandons an uncertain intent; never send)
 * - uncertain -> accepted    (reconcile-forward: provider id known + canonical
 *                             message committed; repair state without resending)
 * - failed -> approved       (explicit operator retry)
 *
 * There is intentionally NO automatic `uncertain -> submitting`: the sending
 * API has no application idempotency contract here, so an uncertain intent is
 * never automatically retried because Email Service may already have accepted it.
 * `uncertain -> accepted` is a repair that does NOT send — it records that the
 * provider accepted (a known provider_message_id) and is only performed when a
 * canonical message was successfully committed. It is never automatic from cron.
 */
export function canTransitionIntent(from: SendIntentState, to: SendIntentState): boolean {
  switch (from) {
    case "approved":
      return to === "submitting" || to === "cancelled";
    case "submitting":
      return to === "accepted" || to === "uncertain" || to === "failed";
    case "uncertain":
      return to === "approved" || to === "cancelled" || to === "accepted";
    case "failed":
      return to === "approved";
    case "accepted":
    case "cancelled":
      return false;
  }
}

/**
 * Guards a send against racing inbound. Returns true only when BOTH the content
 * revision still matches the revision the client based the draft on AND (when
 * provided) the latest canonical message id is unchanged. Because a ThreadAgent
 * RPC can interleave with inbound across async D1/R2 awaits, this check must be
 * re-run inside the claim transaction, not just before the external send.
 */
export function isSendContextCurrent(
  basedOnContentRevision: number,
  latestMessageId: string | null | undefined,
  currentContentRevision: number,
  currentLatestMessageId: string | null,
): boolean {
  if (currentContentRevision !== basedOnContentRevision) return false;
  if (latestMessageId != null && currentLatestMessageId !== latestMessageId) return false;
  return true;
}

/** The exact immutable outbound payload, in a fixed serialization order. */
export interface SendIntentPayload {
  from: { email: string; name: string };
  to: string;
  replyTo: string;
  subject: string;
  text: string;
  inReplyTo: string | null;
  /**
   * The exact approved outbound HTML, deterministically rendered by React Email
   * from this payload BEFORE serialization so it is covered by `payload_hash`.
   * `null` denotes a legacy payload snapshot created before React Email (resent
   * text-only after verifying its raw hash); it is never re-rendered in place.
   */
  html: string | null;
  /**
   * Exact approved outbound attachment handles. Sorted deterministically before
   * serialization so the payload hash is stable regardless of client ordering.
   * Empty for text-only sends and legacy snapshots.
   */
  attachments: OutboundAttachmentHandle[];
}

/**
 * Builds the exact immutable payload for a reply send intent. The property
 * order is fixed so identical inputs always produce an identical serialized
 * payload (and therefore an identical payload hash). The body hash covers only
 * the text; the payload hash covers the whole canonical serialization.
 */
export function buildReplyPayload(input: {
  from: { email: string; name: string };
  to: string;
  replyTo: string;
  subject: string;
  text: string;
  inReplyTo: string | null;
  html?: string | null;
  attachments?: OutboundAttachmentHandle[];
}): SendIntentPayload {
  return {
    from: { email: input.from.email, name: input.from.name },
    to: input.to,
    replyTo: input.replyTo,
    subject: input.subject,
    text: input.text,
    inReplyTo: input.inReplyTo,
    html: input.html ?? null,
    attachments: input.attachments ?? [],
  };
}

/** Subject used for either a new outbound conversation or an existing-thread reply. */
export function outboundSubject(subject: string, initialMessage: boolean): string {
  const normalized = subject.trim() || "No subject";
  return initialMessage ? normalized : `Re: ${normalized}`;
}

/** A first-message command may only target an empty thread, except for replay. */
export function canSubmitInitialMessage(messageCount: number, hasExistingIntent: boolean): boolean {
  return messageCount === 0 || hasExistingIntent;
}

/** Canonical serialization of the payload in fixed key order. */
export function serializePayload(payload: SendIntentPayload): string {
  return JSON.stringify(payload);
}

/**
 * Serializes a payload in the legacy text-only form (no `html` key), matching
 * snapshots persisted before React Email outbound HTML was introduced. Used only
 * to compare a replayed submit against a persisted legacy payload_hash so the
 * same approved text is recognized as idempotent and resent text-only; it never
 * re-renders or mutates the approved snapshot.
 */
export function serializePayloadTextOnly(payload: {
  from: { email: string; name: string };
  to: string;
  replyTo: string;
  subject: string;
  text: string;
  inReplyTo: string | null;
  attachments: unknown[];
}): string {
  return JSON.stringify({
    from: payload.from,
    to: payload.to,
    replyTo: payload.replyTo,
    subject: payload.subject,
    text: payload.text,
    inReplyTo: payload.inReplyTo,
    attachments: payload.attachments,
  });
}

/**
 * Deterministic, bounded R2 object key for an immutable outbound payload
 * snapshot. Derived from a SHA-256 of the canonical payload so the key is stable
 * across retries of the same approved content and bounded regardless of body
 * length.
 */
export function payloadObjectKey(mailboxId: string, payloadHash: string): string {
  return `mailboxes/${mailboxId}/outbound/${payloadHash}.json`;
}

/** Stable error categories recorded on the intent and server logs. */
export type SendErrorCategory =
  | "disabled"
  | "stale"
  | "concurrent"
  | "uncertain"
  | "post_accept"
  | "provider";

/**
 * Decides whether an `uncertain` send intent may be safely RESUBMITTED by an
 * operator. A provider-confirmed acceptance (a known provider_message_id) must
 * never be resubmitted: the provider may already have delivered, and resending
 * would risk a duplicate. Such intents must instead be reconciled forward
 * (record as accepted) or cancelled. Only a pure timeout/connection uncertainty
 * with NO provider id may be re-submitted from its persisted payload.
 */
export function canResubmitUncertain(input: {
  providerMessageId: string | null;
  lastErrorCategory: string | null;
}): boolean {
  // A post_accept uncertainty has a known provider id -> never resubmit.
  if (input.providerMessageId) return false;
  // Any remaining uncertainty with no provider id is safe to re-approve for a
  // fresh submission, including a crash_recovery that produced no provider id.
  return true;
}

/** Concise, browser-visible error messages. Server logs add correlation IDs. */
export const SEND_ERROR_MESSAGES: Record<SendErrorCategory, string> = {
  disabled: "Email sending is disabled",
  stale: "The conversation changed; reload and try again",
  concurrent: "This reply is already being processed",
  uncertain:
    "Your reply was submitted but the provider did not confirm. Do not send it again automatically.",
  // A distinct reconciliation category for a provider-accepted send whose local
  // canonical persistence failed. The browser still sees the no-auto-retry
  // uncertain message; the stored category lets reconciliation distinguish it.
  post_accept:
    "Your reply was submitted but the provider did not confirm. Do not send it again automatically.",
  provider: "The provider could not accept this message",
};

/**
 * Time (seconds) a prepared send approval stays valid before it expires.
 * `confirm_send` refuses to submit an expired approval (no Email Service call).
 * A model may prepare a reply, but only a separate, human-confirmed confirm can
 * send, and only within this window.
 */
export const SEND_APPROVAL_TTL_SECONDS = 15 * 60;

/**
 * True when a prepared approval (created at `approvedAtEpoch`) has expired by
 * `nowEpoch`. Used by `confirm_send` to reject stale approvals without sending.
 */
export function approvalIsExpired(approvedAtEpoch: number, nowEpoch: number): boolean {
  return nowEpoch - approvedAtEpoch > SEND_APPROVAL_TTL_SECONDS;
}

/** The decision a `confirm_send` makes for a given send-intent state. */
export type ConfirmSendDecision =
  | { action: "send" }
  | { action: "replay_accepted"; providerMessageId: string }
  | { action: "conflict" }
  | { action: "uncertain" }
  | { action: "expired" }
  | { action: "rejected"; reason: string };

/**
 * Pure decision for the two-phase confirm step. `replay_accepted` is the
 * no-duplicate replay of an already-accepted intent; `conflict` is a concurrent
 * submit already in flight; `uncertain` is an unresolved previous send; `expired`
 * is an approval past its TTL (never sent); anything else is `rejected`.
 */
export function decideConfirmSend(input: {
  state: SendIntentState;
  providerMessageId: string | null;
  createdAt: number;
  nowEpoch: number;
}): ConfirmSendDecision {
  switch (input.state) {
    case "accepted":
      return input.providerMessageId
        ? { action: "replay_accepted", providerMessageId: input.providerMessageId }
        : { action: "uncertain" };
    case "submitting":
      return { action: "conflict" };
    case "uncertain":
      return { action: "uncertain" };
    case "approved":
      return approvalIsExpired(input.createdAt, input.nowEpoch) ? { action: "expired" } : { action: "send" };
    default:
      return { action: "rejected", reason: `Send intent ${input.state} cannot be confirmed` };
  }
}
