import { describe, expect, it } from "vitest";

import type { DeliveryRecipient } from "./delivery-status";
import {
  aggregateDeliveryState,
  deliveryStateLabel,
  groupRecipients,
} from "./delivery-status";

function recipient(
  state: DeliveryRecipient["state"],
  recipientType: DeliveryRecipient["recipientType"] = "to",
): DeliveryRecipient {
  return {
    recipientType,
    address: `${recipientType}@example.com`,
    displayName: null,
    state,
    terminal: ["delivered", "bounced", "failed", "rejected", "complained"].includes(state),
    providerEventId: null,
    eventTimestamp: null,
  };
}

describe("delivery status presentation", () => {
  it("does not claim aggregate delivery while any recipient is pending", () => {
    expect(aggregateDeliveryState([recipient("delivered"), recipient("deferred", "cc")])).toBe(
      "deferred",
    );
    expect(
      aggregateDeliveryState([recipient("delivered"), recipient("awaiting_events", "bcc")]),
    ).toBe("awaiting_events");
  });

  it("surfaces a terminal failure ahead of successful recipients", () => {
    expect(aggregateDeliveryState([recipient("delivered"), recipient("bounced", "cc")])).toBe(
      "bounced",
    );
  });

  it("groups recipients in To, CC, BCC order and uses explicit labels", () => {
    const groups = groupRecipients([
      recipient("awaiting_events", "bcc"),
      recipient("accepted", "to"),
      recipient("deferred", "cc"),
    ]);
    expect(groups.map((group) => group.label)).toEqual(["To", "CC", "BCC"]);
    expect(deliveryStateLabel(groups[0].recipients[0].state)).toBe("Queued");
    expect(deliveryStateLabel(groups[2].recipients[0].state)).toBe("Awaiting events");
  });
});
