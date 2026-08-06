import { describe, expect, it } from "vitest";

import {
  classifyDeliveryEvent,
  DELIVERY_STATE_RANK,
  isTerminalDeliveryState,
  parseEmailSendingEvent,
  shouldApplyDeliveryEvent,
  shouldProcessDeliveryEvent,
  TERMINAL_DELIVERY_STATES,
} from "./delivery";

describe("Email Sending event parsing and validation", () => {
  it("parses a well-formed delivered event", () => {
    const event = parseEmailSendingEvent({
      type: "cf.email.sending.message.delivered",
      source: { type: "email.sending", zoneId: "z", domain: "example.com" },
      payload: {
        eventId: "evt-1",
        messageId: "msg-1",
        recipient: "user@example.net",
        terminal: true,
        delivery: { status: "delivered", smtpStatusCode: "250" },
      },
      metadata: { eventTimestamp: "2026-06-01T02:48:57.132Z" },
    });
    expect(event).not.toBeNull();
    expect(event?.payload.eventId).toBe("evt-1");
    expect(event?.payload.messageId).toBe("msg-1");
    expect(event?.payload.recipient).toBe("user@example.net");
    expect(event?.payload.terminal).toBe(true);
    expect(event?.payload.delivery.status).toBe("delivered");
  });

  it("rejects non-object bodies", () => {
    expect(parseEmailSendingEvent(null)).toBeNull();
    expect(parseEmailSendingEvent(undefined)).toBeNull();
    expect(parseEmailSendingEvent("text")).toBeNull();
    expect(parseEmailSendingEvent(42)).toBeNull();
  });

  it("rejects unknown event types (future schema drift is not silently misrouted)", () => {
    expect(
      parseEmailSendingEvent({
        type: "cf.email.sending.message.somethingelse",
        payload: { eventId: "e", messageId: "m", recipient: "r", delivery: { status: "delivered" } },
      }),
    ).toBeNull();
  });

  it("rejects events missing required payload fields", () => {
    expect(
      parseEmailSendingEvent({ type: "cf.email.sending.message.failed", payload: {} }),
    ).toBeNull();
    expect(
      parseEmailSendingEvent({
        type: "cf.email.sending.message.failed",
        payload: { eventId: "e", messageId: "m", recipient: "r" },
      }),
    ).toBeNull();
  });

  it("classifies each of the six event types into its delivery state", () => {
    const cases = [
      ["cf.email.sending.message.delivered", "delivered"],
      ["cf.email.sending.message.deferred", "deferred"],
      ["cf.email.sending.message.bounced", "bounced"],
      ["cf.email.sending.message.failed", "failed"],
      ["cf.email.sending.message.rejected", "rejected"],
      ["cf.email.sending.message.complained", "complained"],
    ] as const;
    for (const [type, state] of cases) {
      const classified = classifyDeliveryEvent({
        type,
        payload: {
          eventId: "e",
          messageId: "m",
          recipient: "r",
          terminal: state === "deferred" ? false : true,
          delivery: { status: state },
        },
      });
      expect(classified.state).toBe(state);
      expect(classified.rank).toBe(DELIVERY_STATE_RANK[state]);
    }
  });

  it("rejects a delivery.status that does not match the event type", () => {
    expect(() =>
      classifyDeliveryEvent({
        type: "cf.email.sending.message.delivered",
        payload: { eventId: "e", messageId: "m", recipient: "r", terminal: true, delivery: { status: "bounced" } },
      }),
    ).toThrow(/does not match/);
  });
});

describe("delivery event receipt claim/dedupe", () => {
  it("processes an event with no receipt", () => {
    expect(shouldProcessDeliveryEvent(undefined)).toBe(true);
  });

  it("skips an event with a complete receipt (idempotent duplicate)", () => {
    expect(shouldProcessDeliveryEvent({ processingState: "complete" })).toBe(false);
  });

  it("processes an in-flight (pending) receipt because the Agent update is idempotent", () => {
    expect(shouldProcessDeliveryEvent({ processingState: "pending" })).toBe(true);
  });
});

describe("delivery state monotonicity", () => {
  it("orders states by rank with deferred below terminal", () => {
    expect(DELIVERY_STATE_RANK.accepted).toBe(0);
    expect(DELIVERY_STATE_RANK.deferred).toBe(1);
    expect(DELIVERY_STATE_RANK.delivered).toBe(2);
    expect(DELIVERY_STATE_RANK.complained).toBeGreaterThan(DELIVERY_STATE_RANK.delivered);
  });

  it("marks delivered/bounced/failed/rejected/complained as terminal", () => {
    expect(TERMINAL_DELIVERY_STATES.has("delivered")).toBe(true);
    expect(TERMINAL_DELIVERY_STATES.has("bounced")).toBe(true);
    expect(TERMINAL_DELIVERY_STATES.has("failed")).toBe(true);
    expect(TERMINAL_DELIVERY_STATES.has("rejected")).toBe(true);
    expect(TERMINAL_DELIVERY_STATES.has("complained")).toBe(true);
    expect(isTerminalDeliveryState("deferred")).toBe(false);
    expect(isTerminalDeliveryState("accepted")).toBe(false);
  });

  it("applies an event when nothing is stored", () => {
    expect(shouldApplyDeliveryEvent({ rank: 1, terminal: false }, null)).toBe(true);
  });

  it("applies strictly newer non-terminal events and ignores older ones", () => {
    expect(shouldApplyDeliveryEvent({ rank: 2, terminal: false }, { rank: 1, terminal: false })).toBe(true);
    expect(shouldApplyDeliveryEvent({ rank: 1, terminal: false }, { rank: 2, terminal: false })).toBe(false);
    expect(shouldApplyDeliveryEvent({ rank: 2, terminal: false }, { rank: 2, terminal: false })).toBe(false);
  });

  it("never regresses a terminal state even with a lower rank", () => {
    // complained (rank 6) is terminal; a later deferred (rank 1) must not regress it.
    expect(shouldApplyDeliveryEvent({ rank: 1, terminal: false }, { rank: 6, terminal: true })).toBe(false);
    // delivered (rank 2) terminal beats an older deferred (rank 1, non-terminal).
    expect(shouldApplyDeliveryEvent({ rank: 2, terminal: true }, { rank: 1, terminal: false })).toBe(true);
  });

  it("treats an equal terminal state as an idempotent no-op", () => {
    expect(shouldApplyDeliveryEvent({ rank: 3, terminal: true }, { rank: 3, terminal: true })).toBe(false);
  });
});