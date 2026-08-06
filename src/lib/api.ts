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
  updatedAt: string;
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

export interface MessageView {
  id: string;
  direction: "inbound" | "outbound";
  fromAddress: string;
  toAddress: string;
  subject: string;
  textBody: string;
  status: "received" | "pending" | "sent" | "failed";
  occurredAt: string;
  attachments: AttachmentView[];
  /** NULL / 'untrusted_inbound' HTML is never rendered by the client. */
  htmlKind: "untrusted_inbound" | "approved_outbound" | null;
}

export interface ThreadDetail extends ThreadSummary {
  mailboxAddress: string;
  contentRevision: number;
  stateRevision: number;
  messages: MessageView[];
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
}

export interface ComposeInput {
  mailboxId: string;
  to: string;
  subject: string;
  body: string;
  idempotencyKey: string;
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
  updatedAt: string;
}

export interface SearchResponse {
  results: SearchResult[];
  fullBodyAvailable: boolean;
  nextCursor: string | null;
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
