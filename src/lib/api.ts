export interface MailboxSummary {
  id: string;
  address: string;
  name: string;
  color: string;
  productDomainId: string | null;
  unreadCount: number;
}

export interface ProductDomainSummary {
  id: string;
  name: string;
  color: string;
  unreadCount: number;
  mailboxCount: number;
}

export interface ThreadSummary {
  id: string;
  mailboxId: string;
  mailboxName: string;
  mailboxColor: string;
  subject: string;
  participantName: string | null;
  participantAddress: string;
  preview: string;
  unread: boolean;
  messageCount: number;
  status: "active" | "resolved" | "migrating" | "tombstoned";
  updatedAt: string;
}

/** Bounded cursor page for Inbox / Sent / Resolved lists. */
export interface ThreadListResponse {
  threads: ThreadSummary[];
  nextCursor: string | null;
}

/** Scoped thread counts for the three list views. Sent overlaps by design. */
export interface ThreadCounts {
  inbox: number;
  sent: number;
  resolved: number;
}

/** Result of a manual resolve/reopen action. */
export interface ThreadStatusResponse {
  threadId: string;
  status: "active" | "resolved";
  stateRevision: number;
  contentRevision: number;
  projectionSequence: number;
}

export interface AttachmentView {
  id: string;
  filename: string | null;
  mimeType: string;
  size: number | null;
  contentId: string | null;
  disposition: "attachment" | "inline" | null;
  checksum: string | null;
  canDownload: boolean;
  extractionError: string | null;
}

/**
 * Typed handle for an uploaded outbound attachment. The client stores handles
 * and submits them with send/compose/prepare requests; the Worker verifies the
 * mailbox-scoped R2 object key and exact checksum at send time.
 */
export interface AttachmentHandle {
  objectKey: string;
  filename: string;
  mimeType: string;
  size: number;
  checksum: string;
  disposition: "attachment";
}

export interface MessageView {
  id: string;
  /** Monotonic thread-local cursor used to load older canonical messages. */
  threadSeq: number;
  direction: "inbound" | "outbound";
  fromAddress: string;
  toAddress: string;
  subject: string;
  textBody: string;
  status: "received" | "pending" | "sent" | "failed";
  occurredAt: string;
  attachments: AttachmentView[];
  /**
   * Availability marker for renderable HTML.
   * - `approved_outbound`: exact outbound React Email payload (rendered directly).
   * - `sanitized_inbound`: inbound HTML is available via the on-demand HTML endpoint.
   * - `null`: no renderable HTML.
   * Raw inbound HTML is never rendered by the client.
   */
  htmlKind: "approved_outbound" | "sanitized_inbound" | null;
}

export interface ThreadDetail extends ThreadSummary {
  mailboxAddress: string;
  contentRevision: number;
  stateRevision: number;
  messages: MessageView[];
  /** Pass as `beforeSeq` to load the next older page; null means fully loaded. */
  nextBeforeSeq: number | null;
}

export interface DraftResponse {
  draft: string;
  basedOnContentRevision: number;
  latestMessageId: string | null;
}

export interface ReplyInput {
  body: string;
  idempotencyKey: string;
  basedOnContentRevision: number;
  latestMessageId?: string | null;
  attachments?: AttachmentHandle[];
}

export interface ComposeInput {
  mailboxId: string;
  to: string;
  subject: string;
  body: string;
  idempotencyKey: string;
  attachments?: AttachmentHandle[];
}

export interface SendIntentResult {
  status: "accepted";
  messageId: string;
  providerMessageId: string;
  contentRevision: number;
}

export interface ComposeResult extends SendIntentResult {
  threadId: string;
}

/** Two-phase approval, phase one result. `intentId` is the approval id. */
export interface PrepareReplyResult {
  intentId: string;
  idempotencyKey: string;
  expiresAt: number;
  preview: {
    from: { email: string; name: string };
    to: string;
    subject: string;
    text: string;
    attachments: AttachmentHandle[];
  };
}

export interface SearchResult {
  threadId: string;
  mailboxId: string;
  mailboxName: string;
  mailboxColor: string;
  subject: string;
  participantName: string | null;
  participantAddress: string;
  preview: string;
  snippet: string;
  messageCount: number;
  status: "active" | "resolved" | "migrating" | "tombstoned";
  updatedAt: string;
}

export interface SearchResponse {
  results: SearchResult[];
  fullBodyAvailable: boolean;
  nextCursor: string | null;
}

// ---------------------------------------------------------------------------
// Outbound delivery status (thread deliveries read).
// ---------------------------------------------------------------------------

export type DeliveryState =
  | "accepted"
  | "deferred"
  | "delivered"
  | "bounced"
  | "failed"
  | "rejected"
  | "complained"
  | "awaiting_events";

/**
 * Per-recipient delivery status. A missing delivery row is represented ONLY as
 * `awaiting_events` (never an invented provider state); existing `accepted`
 * rows remain `accepted`.
 */
export interface RecipientDelivery {
  recipientType: "to" | "cc" | "bcc";
  address: string;
  displayName: string | null;
  state: DeliveryState;
  terminal: boolean;
  providerEventId: string | null;
  eventTimestamp: string | null;
}

export interface OutboundDeliveryMessage {
  messageId: string;
  threadSeq: number;
  providerMessageId: string | null;
  occurredAt: string;
  /**
   * True when a provider message id exists but no visible recipient has a
   * provider event yet; the app cannot confirm queue-subscription state, only
   * the absence of events.
   */
  awaitingEvents: boolean;
  recipients: RecipientDelivery[];
}

export interface DeliveryStatusResponse {
  threadId: string;
  mailboxId: string;
  messages: OutboundDeliveryMessage[];
}

// ---------------------------------------------------------------------------
// Admin delivery-readiness (operator guidance, read-only).
// ---------------------------------------------------------------------------

export const DELIVERY_EVENT_SUFFIXES = [
  "message.delivered",
  "message.deferred",
  "message.bounced",
  "message.failed",
  "message.rejected",
  "message.complained",
] as const;

export type DeliveryReadinessStatus = "no_outbound" | "awaiting_events" | "events_received";

export interface DeliveryReadinessDomain {
  domain: string;
  status: DeliveryReadinessStatus;
  mailboxes: Array<{ id: string; address: string; name: string }>;
  /** Outbound messages (one per accepted send/outbound route) for this domain. */
  outboundMessageCount: number;
  /** Received Email Sending lifecycle-event receipts for this domain. */
  eventCount: number;
  lastEventAt: string | null;
}

export interface AdminDeliveryReadinessResponse {
  queueName: "email-hub-email-events";
  manualSetup: true;
  requiredEventTypes: typeof DELIVERY_EVENT_SUFFIXES;
  domains: DeliveryReadinessDomain[];
}

export interface AdminOperationsHealthResponse {
  checkedAt: string;
  staleAfterSeconds: number;
  staleSendIntents: number;
  staleDeliveryEvents: number;
  staleRouteRepairs: number;
  pendingMigrationJobs: number;
  lastReconciliationAt: string | null;
  reconciliationCurrent: boolean;
  healthy: boolean;
}

// ---------------------------------------------------------------------------
// Product/Domain + mailbox administration (disabled rows included).
// ---------------------------------------------------------------------------

export interface AdminProductDomain {
  id: string;
  name: string;
  color: string;
  aiInstructions: string;
  aiTone: string;
  docsSearchScope: string | null;
  routingOnboarded: boolean;
  sendingOnboarded: boolean;
  spfVerified: boolean;
  dkimVerified: boolean;
  dmarcVerified: boolean;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  mailboxCount: number;
  unreadCount: number;
}

export interface AdminProductDomainDetail extends AdminProductDomain {
  mailboxes: AdminMailbox[];
}

export interface AdminMailbox {
  id: string;
  address: string;
  name: string;
  color: string;
  active: boolean;
  productDomainId: string | null;
  createdAt: string;
  updatedAt: string;
  unreadCount: number;
  threadCount?: number;
}

export interface ProductDomainInput {
  name: string;
  color: string;
  aiInstructions?: string;
  aiTone?: string;
  docsSearchScope?: string | null;
  routingOnboarded?: boolean;
  sendingOnboarded?: boolean;
  spfVerified?: boolean;
  dkimVerified?: boolean;
  dmarcVerified?: boolean;
  active?: boolean;
}

export interface MailboxInput {
  address: string;
  name: string;
  color: string;
  productDomainId?: string;
  active?: boolean;
}
