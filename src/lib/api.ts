export interface MailboxSummary {
  id: string;
  address: string;
  name: string;
  color: string;
  unreadCount: number;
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

export interface MessageView {
  id: string;
  direction: "inbound" | "outbound";
  fromAddress: string;
  toAddress: string;
  subject: string;
  textBody: string;
  status: "received" | "pending" | "sent" | "failed";
  occurredAt: string;
}

export interface ThreadDetail extends ThreadSummary {
  mailboxAddress: string;
  messages: MessageView[];
}

export interface DraftResponse {
  draft: string;
}

export interface ReplyInput {
  text: string;
  idempotencyKey: string;
}
