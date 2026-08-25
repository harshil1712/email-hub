import { describe, expect, it } from "vitest";

import {
  buildOutboundDeliveries,
  type DeliveryMessageRow,
  type DeliveryRecipientRow,
} from "./delivery-read";

const message = (overrides: Partial<DeliveryMessageRow> = {}): DeliveryMessageRow => ({
  id: "m1",
  thread_seq: 2,
  provider_message_id: "provider-1",
  occurred_at: 1_700_000_000,
  ...overrides,
});

const recipient = (
  overrides: Partial<DeliveryRecipientRow>,
): DeliveryRecipientRow => ({
  message_id: "m1",
  recipient_type: "to",
  normalized_address: "casey@example.net",
  display_name: "Casey",
  delivery_state: null,
  terminal: null,
  provider_event_id: null,
  event_timestamp: null,
  ...overrides,
});

describe("buildOutboundDeliveries", () => {
  it("joins each recipient to its delivery row with provider event id/timestamp", () => {
    const result = buildOutboundDeliveries(
      [message()],
      [
        recipient({
          recipient_type: "to",
          normalized_address: "casey@example.net",
          display_name: "Casey",
          delivery_state: "delivered",
          terminal: 1,
          provider_event_id: "evt-9",
          event_timestamp: 1_700_000_100,
        }),
      ],
      false,
    );
    expect(result).toHaveLength(1);
    const view = result[0];
    expect(view.messageId).toBe("m1");
    expect(view.providerMessageId).toBe("provider-1");
    expect(view.occurredAt).toBe(1_700_000_000);
    expect(view.awaitingEvents).toBe(false);
    expect(view.recipients).toEqual([
      {
        recipientType: "to",
        address: "casey@example.net",
        displayName: "Casey",
        state: "delivered",
        terminal: true,
        providerEventId: "evt-9",
        eventTimestamp: 1_700_000_100,
      },
    ]);
  });

  it("represents a missing delivery row only as awaiting_events", () => {
    const result = buildOutboundDeliveries([message()], [recipient({})], true);
    expect(result[0].recipients[0]).toEqual({
      recipientType: "to",
      address: "casey@example.net",
      displayName: "Casey",
      state: "awaiting_events",
      terminal: false,
      providerEventId: null,
      eventTimestamp: null,
    });
    expect(result[0].awaitingEvents).toBe(true);
  });

  it("keeps an existing accepted row as accepted, not awaiting_events", () => {
    const result = buildOutboundDeliveries(
      [message()],
      [
        recipient({
          delivery_state: "accepted",
          terminal: 0,
          provider_event_id: null,
          event_timestamp: null,
        }),
      ],
      true,
    );
    expect(result[0].recipients[0].state).toBe("accepted");
    expect(result[0].recipients[0].terminal).toBe(false);
    // Accepted rows have no provider event, so the message is still awaiting
    // lifecycle events.
    expect(result[0].awaitingEvents).toBe(true);
  });

  it("sets message-level awaitingEvents when providerMessageId exists but no recipient has an event", () => {
    const deferred = buildOutboundDeliveries(
      [message()],
      [recipient({ delivery_state: "deferred", terminal: 0, provider_event_id: null })],
      true,
    );
    expect(deferred[0].awaitingEvents).toBe(true);

    const withEvent = buildOutboundDeliveries(
      [message()],
      [recipient({ delivery_state: "deferred", terminal: 0, provider_event_id: "evt-1" })],
      true,
    );
    expect(withEvent[0].awaitingEvents).toBe(false);
  });

  it("does not set awaitingEvents when no provider message id exists", () => {
    const result = buildOutboundDeliveries(
      [message({ provider_message_id: null })],
      [recipient({})],
      true,
    );
    expect(result[0].awaitingEvents).toBe(false);
    expect(result[0].providerMessageId).toBeNull();
  });

  it("defensively drops BCC recipients when includeBcc is false", () => {
    const result = buildOutboundDeliveries(
      [message()],
      [
        recipient({ recipient_type: "to", normalized_address: "casey@example.net", delivery_state: "delivered", terminal: 1, provider_event_id: "evt-1" }),
        recipient({ recipient_type: "cc", normalized_address: "cc@example.net", delivery_state: "deferred", terminal: 0 }),
        recipient({ recipient_type: "bcc", normalized_address: "hidden@example.net" }),
      ],
      false,
    );
    expect(result[0].recipients.map((r) => r.recipientType)).toEqual(["to", "cc"]);
    expect(result[0].recipients.map((r) => r.address)).not.toContain("hidden@example.net");
  });

  it("includes BCC recipients and their delivery state when includeBcc is true", () => {
    const result = buildOutboundDeliveries(
      [message()],
      [
        recipient({ recipient_type: "bcc", normalized_address: "hidden@example.net", display_name: null, delivery_state: "complained", terminal: 1, provider_event_id: "evt-7" }),
      ],
      true,
    );
    expect(result[0].recipients).toEqual([
      {
        recipientType: "bcc",
        address: "hidden@example.net",
        displayName: null,
        state: "complained",
        terminal: true,
        providerEventId: "evt-7",
        eventTimestamp: null,
      },
    ]);
    expect(result[0].awaitingEvents).toBe(false);
  });

  it("preserves the input message order for stable paging", () => {
    const result = buildOutboundDeliveries(
      [message({ id: "m1", thread_seq: 1 }), message({ id: "m2", thread_seq: 2 })],
      [],
      true,
    );
    expect(result.map((m) => m.messageId)).toEqual(["m1", "m2"]);
  });
});