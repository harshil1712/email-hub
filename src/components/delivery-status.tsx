import { Badge } from "@cloudflare/kumo";
import { Link } from "@tanstack/react-router";

import type { AdminDeliveryReadinessResponse, DeliveryStatusResponse } from "../lib/api";

export type DeliveryRecipient = DeliveryStatusResponse["messages"][number]["recipients"][number];
export type DeliveryState = DeliveryRecipient["state"];
export type DomainReadinessStatus = AdminDeliveryReadinessResponse["domains"][number]["status"];

const DELIVERY_STATE_LABELS: Record<DeliveryState, string> = {
  accepted: "Queued",
  deferred: "Deferred",
  delivered: "Delivered",
  bounced: "Bounced",
  failed: "Failed",
  rejected: "Rejected",
  complained: "Complained",
  awaiting_events: "Awaiting events",
};

export function deliveryStateLabel(state: DeliveryState): string {
  return DELIVERY_STATE_LABELS[state];
}

export type DeliveryTone = "success" | "warning" | "danger" | "neutral";

export function deliveryStateTone(state: DeliveryState): DeliveryTone {
  switch (state) {
    case "delivered":
      return "success";
    case "deferred":
    case "awaiting_events":
      return "warning";
    case "bounced":
    case "failed":
    case "rejected":
    case "complained":
      return "danger";
    default:
      return "neutral";
  }
}

/**
 * Fixed severity ordering for the deterministic aggregate badge. Higher is
 * "worse". Terminal failures are unambiguous and surface first; non-terminal
 * states never claim success over delivered.
 */
const DELIVERY_STATE_SEVERITY: Record<DeliveryState, number> = {
  bounced: 8,
  rejected: 7,
  failed: 6,
  complained: 5,
  deferred: 4,
  awaiting_events: 3,
  accepted: 2,
  delivered: 1,
};

export function aggregateDeliveryState(recipients: DeliveryRecipient[]): DeliveryState | null {
  if (recipients.length === 0) return null;
  let aggregate: DeliveryState = recipients[0].state;
  for (let i = 1; i < recipients.length; i += 1) {
    if (DELIVERY_STATE_SEVERITY[recipients[i].state] > DELIVERY_STATE_SEVERITY[aggregate]) {
      aggregate = recipients[i].state;
    }
  }
  return aggregate;
}

export function aggregateDeliveryBadge(
  recipients: DeliveryRecipient[],
): { label: string; title: string } | null {
  const state = aggregateDeliveryState(recipients);
  if (state === null) return null;
  return {
    label: deliveryStateLabel(state),
    title: deliveryCountsTitle(recipients),
  };
}

function deliveryCountsTitle(recipients: DeliveryRecipient[]): string {
  const counts = new Map<DeliveryState, number>();
  for (const recipient of recipients) {
    counts.set(recipient.state, (counts.get(recipient.state) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => DELIVERY_STATE_SEVERITY[b] - DELIVERY_STATE_SEVERITY[a])
    .map(([state, count]) => `${deliveryStateLabel(state)}: ${count}`)
    .join(" · ");
}

export type RecipientGroup = {
  type: DeliveryRecipient["recipientType"];
  label: string;
  recipients: DeliveryRecipient[];
};

export function recipientTypeLabel(type: DeliveryRecipient["recipientType"]): string {
  switch (type) {
    case "to":
      return "To";
    case "cc":
      return "CC";
    case "bcc":
      return "BCC";
  }
}

const RECIPIENT_TYPE_ORDER: Record<DeliveryRecipient["recipientType"], number> = {
  to: 0,
  cc: 1,
  bcc: 2,
};

export function groupRecipients(recipients: DeliveryRecipient[]): RecipientGroup[] {
  const groups = new Map<DeliveryRecipient["recipientType"], DeliveryRecipient[]>();
  for (const recipient of recipients) {
    const list = groups.get(recipient.recipientType) ?? [];
    list.push(recipient);
    groups.set(recipient.recipientType, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => RECIPIENT_TYPE_ORDER[a] - RECIPIENT_TYPE_ORDER[b])
    .map(([type, list]) => ({ type, label: recipientTypeLabel(type), recipients: list }));
}

export function recipientDisplayName(recipient: DeliveryRecipient): string {
  return recipient.displayName ? `${recipient.displayName} <${recipient.address}>` : recipient.address;
}

const DOMAIN_READINESS_STATUS_LABELS: Record<DomainReadinessStatus, string> = {
  events_received: "Events received",
  awaiting_events: "Awaiting events",
  no_outbound: "No outbound yet",
};

export function domainReadinessStatusLabel(status: DomainReadinessStatus): string {
  return DOMAIN_READINESS_STATUS_LABELS[status];
}

export function mailboxDomain(address: string): string {
  const at = address.lastIndexOf("@");
  return at >= 0 ? address.slice(at + 1) : address;
}

export function DeliveryBadge({ recipients }: { recipients: DeliveryRecipient[] }) {
  const badge = aggregateDeliveryBadge(recipients);
  if (!badge) return null;
  const tone = deliveryStateTone(aggregateDeliveryState(recipients)!);
  return (
    <span className={`delivery-badge tone-${tone}`} title={badge.title}>
      {badge.label}
    </span>
  );
}

export function DeliveryBreakdown({ message }: { message: DeliveryStatusResponse["messages"][number] }) {
  if (message.recipients.length === 0) return null;
  const groups = groupRecipients(message.recipients);
  return (
    <div className="delivery-panel" role="group" aria-label="Recipient delivery status">
      <div className="delivery-head">
        <span>Delivery</span>
        {message.awaitingEvents && <Badge variant="warning">Awaiting events</Badge>}
      </div>
      <ul className="recipient-list">
        {groups.map((group) => (
          <li key={group.type} className="recipient-group">
            <span className="recipient-type">{group.label}</span>
            <ul className="recipient-rows">
              {group.recipients.map((recipient) => (
                <li key={`${recipient.recipientType}:${recipient.address}`} className="recipient-row">
                  <span className="recipient-address" title={recipient.address}>
                    {recipientDisplayName(recipient)}
                  </span>
                  <span className={`delivery-badge tone-${deliveryStateTone(recipient.state)}`}>
                    {deliveryStateLabel(recipient.state)}
                  </span>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      {message.awaitingEvents && (
        <p className="delivery-note">
          No delivery events are visible for this message yet, so status may be incomplete until they
          flow. <Link to="/admin">Check delivery setup</Link> if this persists.
        </p>
      )}
    </div>
  );
}
