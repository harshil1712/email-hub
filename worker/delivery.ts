/**
 * Pure helpers for Email Sending delivery-event handling. Kept free of any
 * `agents` or `drizzle` import so event classification, monotonic state updates,
 * and queue payload validation can be unit-tested in a plain Node environment.
 *
 * Delivery states are ordered by rank so out-of-order or duplicate events can
 * never regress a recipient's delivery status. Terminal states (delivered,
 * bounced, failed, rejected, complained) are permanent for a recipient.
 */

export type DeliveryState =
  | "accepted"
  | "deferred"
  | "delivered"
  | "bounced"
  | "failed"
  | "rejected"
  | "complained";

/**
 * The six event types Email Sending publishes. `messageId`/`recipient`/`eventId`
 * live on the event `payload`; `delivery.status` carries the concrete state.
 */
export type EmailSendingEventType =
  | "cf.email.sending.message.delivered"
  | "cf.email.sending.message.deferred"
  | "cf.email.sending.message.bounced"
  | "cf.email.sending.message.failed"
  | "cf.email.sending.message.rejected"
  | "cf.email.sending.message.complained";

export const EMAIL_SENDING_EVENT_TYPES: readonly EmailSendingEventType[] = [
  "cf.email.sending.message.delivered",
  "cf.email.sending.message.deferred",
  "cf.email.sending.message.bounced",
  "cf.email.sending.message.failed",
  "cf.email.sending.message.rejected",
  "cf.email.sending.message.complained",
];

/** Event type suffix -> delivery state. */
const EVENT_TYPE_TO_STATE: Record<EmailSendingEventType, DeliveryState> = {
  "cf.email.sending.message.delivered": "delivered",
  "cf.email.sending.message.deferred": "deferred",
  "cf.email.sending.message.bounced": "bounced",
  "cf.email.sending.message.failed": "failed",
  "cf.email.sending.message.rejected": "rejected",
  "cf.email.sending.message.complained": "complained",
};

/** Monotonic rank. A higher rank is always "newer"; events never regress. */
export const DELIVERY_STATE_RANK: Record<DeliveryState, number> = {
  accepted: 0,
  deferred: 1,
  delivered: 2,
  bounced: 3,
  failed: 4,
  rejected: 5,
  complained: 6,
};

/** Terminal states never regress once reached for a recipient. */
export const TERMINAL_DELIVERY_STATES: ReadonlySet<DeliveryState> = new Set<DeliveryState>([
  "delivered",
  "bounced",
  "failed",
  "rejected",
  "complained",
]);

export function isTerminalDeliveryState(state: DeliveryState): boolean {
  return TERMINAL_DELIVERY_STATES.has(state);
}

export const DELIVERY_RECEIPT_COMPLETE = "complete";

/**
 * D1 receipt claim/dedupe decision. An event is processed only when no complete
 * receipt exists; a complete receipt means the event was already applied
 * (idempotent duplicate), so the consumer acks without re-processing. A missing
 * or in-flight (pending) receipt is processed; the ThreadAgent delivery update
 * is itself idempotent and monotonic, so a duplicate concurrent claim is safe.
 */
export function shouldProcessDeliveryEvent(
  receipt: { processingState?: string | null } | undefined,
): boolean {
  return !receipt || receipt.processingState !== DELIVERY_RECEIPT_COMPLETE;
}

/**
 * The subset of an Email Sending event that the Queue consumer needs. The full
 * event is validated before this slice is produced.
 */
export interface EmailSendingEvent {
  type: EmailSendingEventType;
  payload: {
    eventId: string;
    messageId: string;
    recipient: string;
    terminal: boolean;
    delivery: { status: string };
  };
  metadata?: { eventTimestamp?: string };
}

/**
 * Validates a raw queue message body and returns a typed EmailSendingEvent, or
 * null when the body is not a well-formed Email Sending event. Unknown event
 * types are rejected so a future schema change is not silently misrouted.
 */
export function parseEmailSendingEvent(body: unknown): EmailSendingEvent | null {
  if (typeof body !== "object" || body === null) return null;
  const candidate = body as Record<string, unknown>;
  const type = candidate.type;
  if (typeof type !== "string" || !EMAIL_SENDING_EVENT_TYPES.includes(type as EmailSendingEventType)) {
    return null;
  }
  const payload = candidate.payload;
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const eventId = p.eventId;
  const messageId = p.messageId;
  const recipient = p.recipient;
  if (typeof eventId !== "string" || !eventId) return null;
  if (typeof messageId !== "string" || !messageId) return null;
  if (typeof recipient !== "string" || !recipient) return null;
  const delivery = p.delivery;
  const status =
    typeof delivery === "object" && delivery !== null
      ? (delivery as Record<string, unknown>).status
      : undefined;
  if (typeof status !== "string" || !status) return null;
  const metadata =
    typeof candidate.metadata === "object" && candidate.metadata !== null
      ? (candidate.metadata as Record<string, unknown>)
      : undefined;
  const eventTimestamp =
    metadata && typeof metadata.eventTimestamp === "string" ? metadata.eventTimestamp : undefined;
  return {
    type: type as EmailSendingEventType,
    payload: {
      eventId,
      messageId,
      recipient,
      terminal: p.terminal === true,
      delivery: { status },
    },
    metadata: { eventTimestamp },
  };
}

/** A parsed event plus its derived classification. */
export interface ClassifiedDeliveryEvent {
  state: DeliveryState;
  rank: number;
  terminal: boolean;
  eventId: string;
  messageId: string;
  recipient: string;
  eventTimestamp: number | null;
}

function parseEventTimestamp(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

/**
 * Maps an event type to a delivery state and rank. The provider `delivery.status`
 * field is cross-checked against the event type suffix so a malformed event is
 * not silently classified.
 */
export function classifyDeliveryEvent(event: EmailSendingEvent): ClassifiedDeliveryEvent {
  const state = EVENT_TYPE_TO_STATE[event.type];
  if (!state) throw new Error(`Unknown email sending event type: ${event.type}`);
  const expectedStatus = state;
  if (event.payload.delivery.status !== expectedStatus) {
    throw new Error(
      `Delivery status "${event.payload.delivery.status}" does not match event type ${event.type}`,
    );
  }
  return {
    state,
    rank: DELIVERY_STATE_RANK[state],
    terminal: TERMINAL_DELIVERY_STATES.has(state),
    eventId: event.payload.eventId,
    messageId: event.payload.messageId,
    recipient: event.payload.recipient,
    eventTimestamp: parseEventTimestamp(event.metadata?.eventTimestamp),
  };
}

/**
 * Monotonic delivery update rule. An incoming event applies when it is strictly
 * newer than the stored state, or when it is terminal and the stored state is
 * not terminal (guaranteeing a terminal state is never regressed even if its
 * rank is lower than a later non-terminal one). Equal rank/terminal is an
 * idempotent no-op. Older or regressing events are ignored.
 */
export function shouldApplyDeliveryEvent(
  incoming: { rank: number; terminal: boolean },
  stored: { rank: number; terminal: boolean } | null,
): boolean {
  if (!stored) return true;
  if (incoming.terminal && !stored.terminal) return true;
  return incoming.rank > stored.rank;
}