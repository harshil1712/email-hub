import {
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const productDomains = sqliteTable("product_domains", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  color: text("color").notNull(),
  aiInstructions: text("ai_instructions").notNull().default(""),
  aiTone: text("ai_tone").notNull().default(""),
  docsSearchScope: text("docs_search_scope"),
  routingOnboarded: integer("routing_onboarded", { mode: "boolean" }).notNull().default(false),
  sendingOnboarded: integer("sending_onboarded", { mode: "boolean" }).notNull().default(false),
  spfVerified: integer("spf_verified", { mode: "boolean" }).notNull().default(false),
  dkimVerified: integer("dkim_verified", { mode: "boolean" }).notNull().default(false),
  dmarcVerified: integer("dmarc_verified", { mode: "boolean" }).notNull().default(false),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const mailboxes = sqliteTable(
  "mailboxes",
  {
    id: text("id").primaryKey(),
    address: text("address").notNull(),
    name: text("name").notNull(),
    color: text("color").notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    // Transitional, intentionally nullable. Becomes NOT NULL in a later
    // migration once every mailbox is backfilled into a Product/Domain.
    productDomainId: text("product_domain_id").references(() => productDomains.id),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    // Added in migration 0005: observable config-change time for admin/audit.
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("mailboxes_address").on(table.address),
    index("mailboxes_product_domain").on(table.productDomainId),
  ],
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
    agentName: text("agent_name"),
    status: text("status", { enum: ["active", "resolved", "migrating", "tombstoned"] })
      .notNull()
      .default("active"),
    agentContentRevision: integer("agent_content_revision").notNull().default(0),
    agentStateRevision: integer("agent_state_revision").notNull().default(0),
    projectionSequence: integer("projection_sequence").notNull().default(0),
    searchIndexRevision: integer("search_index_revision").notNull().default(0),
    searchStatus: text("search_status", {
      enum: ["not_indexed", "indexing", "indexed", "failed"],
    })
      .notNull()
      .default("not_indexed"),
    tombstoneThreadId: text("tombstone_thread_id"),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("threads_mailbox_updated").on(table.mailboxId, table.updatedAt),
    index("threads_status_mailbox_updated").on(table.status, table.mailboxId, table.updatedAt),
    index("threads_status_updated").on(table.status, table.updatedAt),
    index("threads_projection_seq").on(table.projectionSequence),
    index("threads_search_status").on(table.searchStatus),
    foreignKey({ columns: [table.tombstoneThreadId], foreignColumns: [table.id] }),
  ],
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

export const auditEvents = sqliteTable(
  "audit_events",
  {
    id: text("id").primaryKey(),
    actorSubject: text("actor_subject").notNull(),
    actorEmail: text("actor_email").notNull(),
    action: text("action").notNull(),
    mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
    threadId: text("thread_id").references(() => threads.id, { onDelete: "set null" }),
    messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
    canonicalMessageId: text("canonical_message_id"),
    idempotencyKey: text("idempotency_key"),
    metadata: text("metadata"),
    occurredAt: integer("occurred_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("audit_events_mailbox_action_idempotency").on(
      table.mailboxId,
      table.action,
      table.idempotencyKey,
    ),
    index("audit_events_action_time").on(table.action, table.occurredAt),
    index("audit_events_actor_time").on(table.actorSubject, table.occurredAt),
  ],
);

export const messageRoutes = sqliteTable(
  "message_routes",
  {
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailboxes.id, { onDelete: "cascade" }),
    routingKey: text("routing_key").notNull(),
    threadId: text("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    messageId: text("message_id"),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.mailboxId, table.routingKey] })],
);

export const outboundRoutes = sqliteTable(
  "outbound_routes",
  {
    providerMessageId: text("provider_message_id").primaryKey(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailboxes.id, { onDelete: "cascade" }),
    threadId: text("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    messageId: text("message_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("outbound_routes_thread_created").on(table.threadId, table.createdAt)],
);

export const inboundObjects = sqliteTable(
  "inbound_objects",
  {
    objectKey: text("object_key").primaryKey(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailboxes.id, { onDelete: "cascade" }),
    threadId: text("thread_id").references(() => threads.id, { onDelete: "set null" }),
    dedupeKey: text("dedupe_key"),
    processingState: text("processing_state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    // Added in migration 0004: bounded R2 raw-object recovery bookkeeping.
    lastCheckedAt: integer("last_checked_at", { mode: "timestamp" }),
    orphanState: text("orphan_state"),
    retentionEligibleAt: integer("retention_eligible_at", { mode: "timestamp" }),
  },
  (table) => [
    index("inbound_objects_mailbox_state").on(table.mailboxId, table.processingState),
    index("inbound_objects_pending_updated").on(table.processingState, table.updatedAt),
    uniqueIndex("inbound_objects_mailbox_dedupe").on(table.mailboxId, table.dedupeKey),
  ],
);

/**
 * Global send-intent projection. D1 is a rebuildable read model; canonical
 * intents live in ThreadAgent SQLite. Keyed by (thread_id, idempotency_key) so
 * listing a thread's intents or scanning for stuck `submitting`/`uncertain`
 * states never wakes every Agent. Written monotonically via the ThreadAgent
 * projection outbox (`projection_sequence`).
 */
export const sendIntentProjection = sqliteTable(
  "send_intent_projection",
  {
    threadId: text("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailboxes.id, { onDelete: "cascade" }),
    intentId: text("intent_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    state: text("state").notNull(),
    providerMessageId: text("provider_message_id"),
    lastErrorCategory: text("last_error_category"),
    basedOnContentRevision: integer("based_on_content_revision"),
    latestMessageId: text("latest_message_id"),
    actorSubject: text("actor_subject"),
    projectionSequence: integer("projection_sequence").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.threadId, table.idempotencyKey] }),
    index("send_intent_projection_state_updated").on(table.state, table.updatedAt),
    index("send_intent_projection_mailbox_state").on(table.mailboxId, table.state),
    index("send_intent_projection_provider").on(table.providerMessageId),
  ],
);

/**
 * Bounded unresolved delivery-route repair records. A delivery event whose
 * provider message id has no `outbound_routes` row (projection lost) is
 * surfaced here rather than inventing routing. When the owning thread can be
 * identified through the send-intent projection, the ThreadAgent rebuilds the
 * lost route idempotently; otherwise the row stays visible to operators.
 */
export const routeRepairRequests = sqliteTable(
  "route_repair_requests",
  {
    providerMessageId: text("provider_message_id").primaryKey(),
    mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
    threadId: text("thread_id").references(() => threads.id, { onDelete: "set null" }),
    state: text("state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("route_repair_requests_state_updated").on(table.state, table.updatedAt)],
);

export const deliveryEventReceipts = sqliteTable(
  "delivery_event_receipts",
  {
    eventId: text("event_id").primaryKey(),
    mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
    threadId: text("thread_id").references(() => threads.id, { onDelete: "set null" }),
    messageId: text("message_id"),
    // Normalized event data needed to replay an event after a Queue DLQ
    // drop/retry even when the original queue message is gone. Only identifiers
    // and delivery state are stored; subject/body/SMTP response are never.
    providerMessageId: text("provider_message_id"),
    recipientAddress: text("recipient_address"),
    deliveryState: text("delivery_state"),
    stateRank: integer("state_rank"),
    terminal: integer("terminal", { mode: "boolean" }),
    eventTimestamp: integer("event_timestamp", { mode: "timestamp" }),
    processingState: text("processing_state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("delivery_receipts_pending_state").on(
      table.processingState,
      table.updatedAt,
      table.eventId,
    ),
  ],
);

/**
 * High-entropy scoped API tokens for CLI/MCP automation. Stores only the
 * SHA-256 hash of the bearer secret plus a non-secret 12-char prefix. The
 * plaintext secret is returned once at creation and never persisted. The
 * actor identity, JSON scopes array, and optional Product/Domain + mailbox
 * boundaries are stored so authorization is derived exclusively from D1.
 */
export const apiTokens = sqliteTable(
  "api_tokens",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    actorSubject: text("actor_subject").notNull(),
    actorEmail: text("actor_email").notNull(),
    scopesJson: text("scopes_json").notNull(),
    productDomainId: text("product_domain_id").references(() => productDomains.id, { onDelete: "set null" }),
    mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
    // Records whether null boundary IDs mean "workspace-global" or whether a
    // previously scoped boundary was deleted. Authorization validates this
    // discriminator and fails closed instead of interpreting every null/null
    // pair as a global grant.
    boundaryScope: text("boundary_scope").notNull().default("global"),
    tokenHash: text("token_hash").notNull(),
    prefix: text("prefix").notNull(),
    status: text("status").notNull().default("active"),
    expiresAt: integer("expires_at", { mode: "timestamp" }),
    lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
    createdBySubject: text("created_by_subject").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("api_tokens_prefix").on(table.prefix),
    index("api_tokens_status_actor").on(table.status, table.actorSubject),
    index("api_tokens_domain").on(table.productDomainId, table.status),
  ],
);

export const reconciliationCheckpoints = sqliteTable(
  "reconciliation_checkpoints",
  {
    id: text("id").primaryKey(),
    jobKind: text("job_kind").notNull(),
    lastProcessedKey: text("last_processed_key"),
    completedAt: integer("completed_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
);

export const migrationJobs = sqliteTable(
  "migration_jobs",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    status: text("status").notNull().default("pending"),
    scopeJson: text("scope_json"),
    resultJson: text("result_json"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
);
