import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const mailboxes = sqliteTable(
  "mailboxes",
  {
    id: text("id").primaryKey(),
    address: text("address").notNull(),
    name: text("name").notNull(),
    color: text("color").notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [uniqueIndex("mailboxes_address").on(table.address)],
);

export const threads = sqliteTable(
  "threads",
  {
    id: text("id").primaryKey(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailboxes.id),
    subject: text("subject").notNull(),
    participantName: text("participant_name"),
    participantAddress: text("participant_address").notNull(),
    preview: text("preview").notNull().default(""),
    unread: integer("unread", { mode: "boolean" }).notNull().default(true),
    messageCount: integer("message_count").notNull().default(1),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("threads_mailbox_updated").on(table.mailboxId, table.updatedAt)],
);

export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    threadId: text("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailboxes.id),
    direction: text("direction", { enum: ["inbound", "outbound"] }).notNull(),
    fromAddress: text("from_address").notNull(),
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    textBody: text("text_body").notNull().default(""),
    providerMessageId: text("provider_message_id"),
    inReplyTo: text("in_reply_to"),
    dedupeKey: text("dedupe_key").notNull(),
    objectKey: text("object_key"),
    status: text("status", { enum: ["received", "pending", "sent", "failed"] }).notNull(),
    occurredAt: integer("occurred_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("messages_mailbox_dedupe").on(table.mailboxId, table.dedupeKey),
    index("messages_thread_time").on(table.threadId, table.occurredAt),
    index("messages_provider_id").on(table.providerMessageId),
  ],
);
