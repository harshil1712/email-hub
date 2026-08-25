import type { DeliveryState } from "./delivery";

/**
 * Pure helpers that map canonical ThreadAgent SQLite rows into the bounded
 * outbound-delivery read view. Kept free of any `agents` or `drizzle` import so
 * the join semantics (BCC filtering, `awaiting_events` representation, message-
 * level `awaitingEvents`) are unit-testable in a plain Node environment.
 *
 * Delivery rows are the per-recipient outcome of `message_deliveries`; a missing
 * delivery row is represented ONLY as `awaiting_events` (never an invented
 * provider state). Existing `accepted` rows remain `accepted` because Email
 * Service accepted the send before any lifecycle event arrived.
 */

/** Per-recipient delivery state as exposed to authorized readers. */
export type RecipientDeliveryState = DeliveryState | "awaiting_events";

export interface RecipientDeliveryView {
  recipientType: "to" | "cc" | "bcc";
  address: string;
  displayName: string | null;
  state: RecipientDeliveryState;
  terminal: boolean;
  providerEventId: string | null;
  eventTimestamp: number | null;
}

export interface OutboundDeliveryView {
  messageId: string;
  threadSeq: number;
  providerMessageId: string | null;
  occurredAt: number;
  /**
   * True when a provider message id exists but no visible recipient has a
   * provider event. The application cannot confirm subscription state, so the
   * absence of events is surfaced explicitly rather than implying a code fault.
   */
  awaitingEvents: boolean;
  recipients: RecipientDeliveryView[];
}

/** The bounded canonical outbound-delivery read result returned by ThreadAgent. */
export interface ThreadDeliveriesResult {
  threadId: string;
  mailboxId: string;
  messages: OutboundDeliveryView[];
}

/** Canonical outbound `messages` row needed by the read view. */
export interface DeliveryMessageRow {
  id: string;
  thread_seq: number;
  provider_message_id: string | null;
  occurred_at: number;
}

/**
 * One `message_recipients` row LEFT-JOINed to `message_deliveries`. A null
 * `delivery_state` means the recipient has no delivery row yet (`awaiting_events`).
 */
export interface DeliveryRecipientRow {
  message_id: string;
  recipient_type: "to" | "cc" | "bcc";
  normalized_address: string;
  display_name: string | null;
  delivery_state: string | null;
  terminal: number | null;
  provider_event_id: string | null;
  event_timestamp: number | null;
}

/**
 * Maps page-ordered outbound messages plus their joined recipient/delivery rows
 * into the serializable read view. BCC recipients are dropped defensively here
 * (in addition to SQL filtering) so a caller can never leak them through an
 * extra row.
 */
export function buildOutboundDeliveries(
  messages: DeliveryMessageRow[],
  recipients: DeliveryRecipientRow[],
  includeBcc: boolean,
): OutboundDeliveryView[] {
  const byMessage = new Map<string, DeliveryRecipientRow[]>();
  for (const row of recipients) {
    if (!includeBcc && row.recipient_type === "bcc") continue;
    const list = byMessage.get(row.message_id) ?? [];
    list.push(row);
    byMessage.set(row.message_id, list);
  }

  return messages.map((message) => {
    const recipientsFor = byMessage.get(message.id) ?? [];
    const views: RecipientDeliveryView[] = recipientsFor.map((row) => {
      const hasDelivery = row.delivery_state !== null;
      return {
        recipientType: row.recipient_type,
        address: row.normalized_address,
        displayName: row.display_name,
        state: hasDelivery ? (row.delivery_state as DeliveryState) : "awaiting_events",
        terminal: hasDelivery ? row.terminal === 1 : false,
        providerEventId: hasDelivery ? row.provider_event_id ?? null : null,
        eventTimestamp: hasDelivery ? row.event_timestamp ?? null : null,
      };
    });
    const awaitingEvents =
      message.provider_message_id !== null &&
      !views.some((view) => view.providerEventId !== null);
    return {
      messageId: message.id,
      threadSeq: message.thread_seq,
      providerMessageId: message.provider_message_id ?? null,
      occurredAt: message.occurred_at,
      awaitingEvents,
      recipients: views,
    };
  });
}