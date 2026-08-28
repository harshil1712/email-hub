import { getAgentByName, routeAgentEmail } from "agents";
import { createSecureReplyEmailResolver } from "agents/email";
import { and, count, countDistinct, desc, eq, lt, ne, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono, type Context } from "hono";
import { z } from "zod";

import type { ComposeResult, DeliveryStatusResponse, DraftResponse, MailboxSummary, ProductDomainSummary, SearchResponse, SearchResult, ThreadDetail, ThreadListResponse, ThreadSummary } from "../src/lib/api";
import { createAdminRouter } from "./admin";
import { type AccessIdentity } from "./auth";
import {
  createApiAuthMiddleware,
  enforceScope,
  mailboxBoundaryConditions,
  productDomainBoundaryConditions,
  threadInBoundary,
  tokenBoundaryConditions,
  type AuthContext,
} from "./token-auth";
import { createTokenAdminRouter } from "./token-admin";
import { grantHasScope } from "./token-scopes";
import { resolveMailboxDomain } from "./admin-boundary";
import {
  createMcpOAuthProvider,
  isMcpOAuthPath,
  requiredMcpResource,
} from "./mcp-oauth";
import { mailboxes, deliveryEventReceipts, inboundObjects, auditEvents, outboundRoutes, productDomains, reconciliationCheckpoints, routeRepairRequests, sendIntentProjection, threads } from "./db/schema";
import { EmailAgent } from "./email-agent";
import { createEmailResolver } from "./email-resolver";
import { classifyDeliveryEvent, parseEmailSendingEvent, shouldProcessDeliveryEvent } from "./delivery";
import { normalizeMailboxAddress, normalizeSubject, sha256 } from "./email-utils";
import {
  buildMetadataSearchConditions,
  combineConditions,
  filtersAreConsistent,
  metadataSearchColumns,
} from "./metadata-search";
import { searchFullBody } from "./search-adapter";
import {
  parseSearchCursor,
  formatSearchCursor,
  parseSearchItemName,
} from "./search-document";
import {
  attachSnippets,
  capSearchResults,
  mergeSearchResults,
  type FullBodyHit,
  type ThreadSearchResult,
} from "./search-results";
import {
  RECONCILE_PAGE_SIZE,
  nextCursorForPage,
} from "./reconciliation";
import {
  isThreadView,
  normalizeThreadView,
  threadViewCondition,
  type ThreadView,
} from "./thread-views";
import { SEND_ERROR_MESSAGES } from "./send-intent";
import { EXPECTED_D1_MIGRATION_ID } from "./readiness";
import { ThreadAgent, type ThreadDetailResult, type ThreadDeliveriesResult } from "./thread-agent";
import {
  buildAttachmentResponseHeaders,
  isInlinePreviewSafe,
} from "./attachments";
import {
  checkUploadContentLength,
  checkUploadFileSize,
  writeOutboundAttachment,
} from "./outbound-attachments";
import {
  classifyObjectKey,
  PENDING_RECEIPT_STALE_SECONDS,
  R2_RECONCILE_PAGE_SIZE,
  rawObjectPrefix,
  stalePendingReceiptStatus,
} from "./r2-reconciliation";
import {
  nextRouteRepairState,
  resolveOwnerFromSendIntent,
  ROUTE_REPAIR_MAX_ATTEMPTS,
  ROUTE_REPAIR_PAGE_SIZE,
  ROUTE_REPAIR_PENDING,
  ROUTE_REPAIR_RESOLVED,
  ROUTE_REPAIR_UNRESOLVABLE,
} from "./route-repair";

export { EmailAgent };
export { ThreadAgent };

type AppEnv = {
  Bindings: Env;
  Variables: { actor: AccessIdentity; auth: AuthContext };
};

const app = new Hono<AppEnv>();

/** Process liveness only; does not claim dependencies are ready. */
app.get("/health/live", (context) =>
  context.json({ ok: true }, 200, { "Cache-Control": "no-store" }),
);

/**
 * Fail-closed production readiness probe. It returns no configuration details
 * publicly, but verifies required bindings/secrets and the latest D1 migration.
 */
app.get("/health", async (context) => {
  const missing: string[] = [];
  const env = context.env as Env & Record<string, unknown>;
  for (const binding of [
    "DB", "MAIL_OBJECTS", "OAUTH_KV", "EmailAgent", "ThreadAgent",
    "EMAIL_EVENTS", "EMAIL", "AI", "LOADER",
  ] as const) {
    if (!env[binding]) missing.push(binding);
  }
  for (const secret of [
    "EMAIL_SECRET", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "MCP_SERVER_URL",
    "ACCESS_CLIENT_ID", "ACCESS_CLIENT_SECRET", "ACCESS_TOKEN_URL",
    "ACCESS_AUTHORIZATION_URL", "ACCESS_JWKS_URL", "COOKIE_ENCRYPTION_KEY",
  ] as const) {
    if (!env[secret]) missing.push(secret);
  }
  if (env.AUTH_MODE !== "access") missing.push("AUTH_MODE");
  if (env.MCP_SERVER_URL) {
    try {
      requiredMcpResource(context.env);
    } catch {
      missing.push("MCP_SERVER_URL_INVALID");
    }
  }

  let migrationReady = false;
  if (env.DB) {
    try {
      const result = await context.env.DB
        .prepare("SELECT MAX(id) AS latest_id FROM d1_migrations")
        .first<{ latest_id: number | null }>();
      migrationReady = (result?.latest_id ?? 0) >= EXPECTED_D1_MIGRATION_ID;
    } catch (error) {
      console.error("Readiness D1 check failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const ok = missing.length === 0 && migrationReady;
  if (!ok) {
    console.error("Worker readiness check failed", {
      missingBindingsOrSecrets: missing,
      migrationReady,
      expectedMigrationId: EXPECTED_D1_MIGRATION_ID,
    });
  }
  return context.json(
    { ok },
    ok ? 200 : 503,
    { "Cache-Control": "no-store" },
  );
});

// Authenticate every /api/* request: valid Cloudflare Access wins; otherwise a
// Bearer API token derives actor/scopes/boundary from D1; otherwise fail closed.
app.use("/api/*", createApiAuthMiddleware());

// Scope enforcement for admin and token-management sub-routers. The read-only
// operations probe deliberately accepts `audit:read` so an external monitor
// never needs configuration-mutation authority.
app.use("/api/admin/*", async (context, next) => {
  const requiredScope =
    context.req.path === "/api/admin/operations-health" ? "audit:read" : "config:manage";
  if (!grantHasScope(context.get("auth"), requiredScope)) {
    return context.json({ error: "Insufficient scope" }, 403);
  }
  await next();
});
app.use("/api/tokens/*", enforceScope("tokens:manage"));

app.route("/api/admin", createAdminRouter());
app.route("/api/tokens", createTokenAdminRouter());

app.get("/api/mailboxes", async (context) => {
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  if (!grantHasScope(auth, "threads:read")) return context.json({ error: "Insufficient scope" }, 403);
  const conditions = mailboxBoundaryConditions(auth);
  const rows = await db
    .select({
      id: mailboxes.id,
      address: mailboxes.address,
      name: mailboxes.name,
      color: mailboxes.color,
      productDomainId: mailboxes.productDomainId,
      unreadCount: sql<number>`coalesce(sum(case when ${threads.unread} = 1 then 1 else 0 end), 0)`,
    })
    .from(mailboxes)
    .leftJoin(threads, eq(threads.mailboxId, mailboxes.id))
    .where(and(eq(mailboxes.active, true), ...conditions))
    .groupBy(mailboxes.id)
    .orderBy(mailboxes.name);
  return context.json(rows satisfies MailboxSummary[]);
});

app.get("/api/product-domains", async (context) => {
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  if (!grantHasScope(auth, "threads:read")) return context.json({ error: "Insufficient scope" }, 403);
  // A mailbox-only token must see only its owning Product/Domain, not every
  // domain name/count in the shared workspace.
  let conditions = productDomainBoundaryConditions(auth);
  if (auth.kind === "token" && auth.boundary.mailboxId && !auth.boundary.productDomainId) {
    const owningDomain = await resolveMailboxDomain(context.env, auth.boundary.mailboxId);
    conditions = owningDomain
      ? [sql`${productDomains.id} = ${owningDomain}`]
      : [sql`1 = 0`];
  }
  const rows = await db
    .select({
      id: productDomains.id,
      name: productDomains.name,
      color: productDomains.color,
      unreadCount: sql<number>`coalesce(sum(case when ${threads.unread} = 1 then 1 else 0 end), 0)`,
      mailboxCount: sql<number>`count(distinct ${mailboxes.id})`,
    })
    .from(productDomains)
    .leftJoin(mailboxes, eq(mailboxes.productDomainId, productDomains.id))
    .leftJoin(threads, eq(threads.mailboxId, mailboxes.id))
    .where(and(eq(productDomains.active, true), ...conditions))
    .groupBy(productDomains.id)
    .orderBy(productDomains.name);
  return context.json(rows satisfies ProductDomainSummary[]);
});

const threadListSchema = z.object({
  mailbox: z.string().optional().nullable(),
  productDomain: z.string().optional().nullable(),
  view: z.enum(["inbox", "sent", "resolved"]).optional().nullable(),
  cursor: z.string().optional().nullable(),
  limit: z.coerce.number().int().min(1).max(50).optional().default(30),
});

app.get("/api/threads", async (context) => {
  const parsed = threadListSchema.safeParse(context.req.query());
  if (!parsed.success) return context.json({ error: "Invalid thread list" }, 400);
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  if (!grantHasScope(auth, "threads:read")) return context.json({ error: "Insufficient scope" }, 403);
  const { mailbox: mailboxId, productDomain: productDomainId, cursor, limit } = parsed.data;
  const view = normalizeThreadView(parsed.data.view);
  const parsedCursor = parseSearchCursor(cursor);
  if (cursor && !parsedCursor) return context.json({ error: "Invalid cursor" }, 400);

  const conditions = tokenBoundaryConditions(auth);
  conditions.push(sql`${threads.messageCount} > 0`);
  conditions.push(threadViewCondition(view));
  if (mailboxId) conditions.push(eq(threads.mailboxId, mailboxId));
  if (productDomainId) {
    conditions.push(
      sql`${mailboxes.productDomainId} = ${productDomainId}`,
    );
  }
  if (parsedCursor) {
    conditions.push(
      sql`(${threads.updatedAt} < ${parsedCursor.updatedAtSeconds} OR (${threads.updatedAt} = ${parsedCursor.updatedAtSeconds} AND ${threads.id} < ${parsedCursor.threadId}))`,
    );
  }

  const query = db
    .select({
      id: threads.id,
      mailboxId: threads.mailboxId,
      mailboxName: mailboxes.name,
      mailboxColor: mailboxes.color,
      subject: threads.subject,
      participantName: threads.participantName,
      participantAddress: threads.participantAddress,
      preview: threads.preview,
      unread: threads.unread,
      messageCount: threads.messageCount,
      status: threads.status,
      updatedAt: threads.updatedAt,
    })
    .from(threads)
    .innerJoin(mailboxes, eq(mailboxes.id, threads.mailboxId))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(threads.updatedAt), desc(threads.id))
    .limit(limit + 1);
  const rows = await query;
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const summaries: ThreadSummary[] = page.map((row) => ({
    ...row,
    updatedAt: row.updatedAt.toISOString(),
  }));
  const last = page[page.length - 1];
  const response: ThreadListResponse = {
    threads: summaries,
    nextCursor:
      hasMore && last
        ? formatSearchCursor(Math.floor(last.updatedAt.getTime() / 1000), last.id)
        : null,
  };
  return context.json(response);
});

/**
 * Returns the scoped thread counts for the three list views. Sent overlaps
 * with inbox/resolved by design (a resolved thread with outbound mail is still
 * counted in sent). All counts respect the caller's Product/Domain + mailbox
 * boundary.
 */
app.get("/api/threads/counts", async (context) => {
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  if (!grantHasScope(auth, "threads:read")) return context.json({ error: "Insufficient scope" }, 403);
  const mailboxId = context.req.query("mailbox");
  const productDomainId = context.req.query("productDomain");

  const baseConditions = [...tokenBoundaryConditions(auth)];
  if (mailboxId) baseConditions.push(eq(threads.mailboxId, mailboxId));
  if (productDomainId) baseConditions.push(sql`${mailboxes.productDomainId} = ${productDomainId}`);

  const activeConditions = [...baseConditions, eq(threads.status, "active"), sql`${threads.messageCount} > 0`];
  const resolvedConditions = [...baseConditions, eq(threads.status, "resolved"), sql`${threads.messageCount} > 0`];
  const sentConditions = [
    ...baseConditions,
    ne(threads.status, "tombstoned"),
    sql`EXISTS (SELECT 1 FROM outbound_routes WHERE outbound_routes.thread_id = ${threads.id})`,
  ];

  const [inboxRow, resolvedRow, sentRow] = await Promise.all([
    db
      .select({ count: count() })
      .from(threads)
      .innerJoin(mailboxes, eq(mailboxes.id, threads.mailboxId))
      .where(and(...activeConditions))
      .then((rows) => rows[0]),
    db
      .select({ count: count() })
      .from(threads)
      .innerJoin(mailboxes, eq(mailboxes.id, threads.mailboxId))
      .where(and(...resolvedConditions))
      .then((rows) => rows[0]),
    db
      .select({ count: countDistinct(threads.id) })
      .from(threads)
      .innerJoin(mailboxes, eq(mailboxes.id, threads.mailboxId))
      .where(and(...sentConditions))
      .then((rows) => rows[0]),
  ]);

  return context.json({
    inbox: inboxRow?.count ?? 0,
    resolved: resolvedRow?.count ?? 0,
    sent: sentRow?.count ?? 0,
  } satisfies import("../src/lib/api").ThreadCounts);
});

const searchSchema = z.object({
  q: z.string().trim().max(200).optional().default(""),
  productDomain: z.string().optional().nullable(),
  mailbox: z.string().optional().nullable(),
  view: z.enum(["inbox", "sent", "resolved"]).optional().nullable(),
  cursor: z.string().optional().nullable(),
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
});

app.get("/api/search", async (context) => {
  const parsed = searchSchema.safeParse(context.req.query());
  if (!parsed.success) return context.json({ error: "Invalid search" }, 400);
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  if (!grantHasScope(auth, "threads:read")) return context.json({ error: "Insufficient scope" }, 403);
  const { q, productDomain, mailbox, view, cursor, limit } = parsed.data;
  const parsedCursor = parseSearchCursor(cursor);
  const normalizedView = normalizeThreadView(view);

  // Bounded D1 metadata search: subject, participant, preview with
  // Product/Domain/mailbox/status filters and stable cursor ordering. This is
  // the ONLY paginated source; `nextCursor` is always derived from it.
  const conditions = buildMetadataSearchConditions({
    q,
    productDomainId: productDomain,
    mailboxId: mailbox,
    cursor: parsedCursor,
  });
  conditions.push(sql`${threads.messageCount} > 0`);
  conditions.push(threadViewCondition(normalizedView));
  // Confine a token's search to its Product/Domain + mailbox boundary.
  conditions.push(...tokenBoundaryConditions(auth));
  const rows = await db
    .select({ ...metadataSearchColumns })
    .from(threads)
    .innerJoin(mailboxes, eq(mailboxes.id, threads.mailboxId))
    .where(combineConditions(conditions))
    .orderBy(desc(threads.updatedAt), desc(threads.id))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const metadataResults: ThreadSearchResult[] = page.map((row) => ({
    threadId: row.threadId,
    mailboxId: row.mailboxId,
    mailboxName: row.mailboxName,
    mailboxColor: row.mailboxColor,
    subject: row.subject,
    participantName: row.participantName,
    participantAddress: row.participantAddress,
    preview: row.preview,
    snippet: row.preview,
    messageCount: row.messageCount,
    status: row.status,
    updatedAt: row.updatedAt.toISOString(),
  }));

  // Results are capped to `limit` on every response. The full-body hybrid merge
  // runs ONLY on the first page (no cursor): later pages paginate metadata only,
  // so a merged page can never exceed `limit` or emit a misleading cursor.
  let fullBodyAvailable = false;
  let results = metadataResults;
  if (q && !parsedCursor) {
    // Full-body hybrid merge is eventual and best-effort. Any AI Search failure
    // or unprovisioned binding degrades to metadata results with an indicator,
    // never a 500. Never trust AI Search metadata as authorization.
    try {
      const chunks = await searchFullBody(context.env, q, limit);
      const hits: FullBodyHit[] = [];
      for (const chunk of chunks) {
        const id = parseSearchItemName(chunk.itemKey);
        if (!id) continue; // only identifiers emitted by this app
        hits.push({ threadId: id.threadId, messageId: id.messageId, snippet: cleanSearchSnippet(chunk.text) });
      }
      // Re-authorize every full-body hit through D1: fetch the canonical
      // thread+mailbox summary rows for the hit thread ids (non-tombstoned,
      // matching filters). Only authorized rows survive; never fabricate fields.
      const threadIds = Array.from(new Set(hits.map((hit) => hit.threadId)));
      const authorizedSummaries = await fetchAuthorizedSearchSummaries(
        db,
        threadIds,
        { productDomain, mailbox, view: normalizedView },
        auth,
      );
      const fullBodySummaries = attachSnippets(authorizedSummaries, hits);
      results = capSearchResults(mergeSearchResults(metadataResults, fullBodySummaries), limit);
      fullBodyAvailable = true;
    } catch (error) {
      console.error("Full-body search unavailable", { error: error instanceof Error ? error.message : String(error) });
      fullBodyAvailable = false;
    }
  }

  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last ? formatSearchCursor(Math.floor(last.updatedAt.getTime() / 1000), last.threadId) : null;
  return context.json({ results, fullBodyAvailable, nextCursor } satisfies SearchResponse);
});

app.get("/api/threads/:threadId", async (context) => {
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  const threadId = context.req.param("threadId");
  if (!grantHasScope(auth, "threads:read")) return context.json({ error: "Insufficient scope" }, 403);
  const [thread] = await db
    .select({
      id: threads.id,
      mailboxId: threads.mailboxId,
      mailboxName: mailboxes.name,
      mailboxAddress: mailboxes.address,
      mailboxColor: mailboxes.color,
      subject: threads.subject,
      participantName: threads.participantName,
      participantAddress: threads.participantAddress,
      preview: threads.preview,
      unread: threads.unread,
      messageCount: threads.messageCount,
      status: threads.status,
      updatedAt: threads.updatedAt,
    })
    .from(threads)
    .innerJoin(mailboxes, eq(mailboxes.id, threads.mailboxId))
    .where(eq(threads.id, threadId))
    .limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  // Thread detail comes from the ThreadAgent. Lazily backfill the legacy D1
  // thread/messages only for the explicit uninitialized/not-found Agent state
  // (getThreadDetail throws "Thread not found" when the Agent has no canonical
  // thread_state yet). Any other Agent/schema error is logged and surfaces as a
  // concise 500 — it must not be swallowed or misattributed to a missing thread.
  const detailQuery = z.object({
    beforeSeq: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  }).safeParse(context.req.query());
  if (!detailQuery.success) return context.json({ error: "Invalid message cursor" }, 400);

  const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
  let detail: ThreadDetailResult;
  try {
    detail = await agent.getThreadDetail(detailQuery.data);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === "Thread not found") {
      await agent.backfillThread({ mailboxId: thread.mailboxId });
      detail = await agent.getThreadDetail(detailQuery.data);
    } else {
      console.error("Thread detail Agent error", { threadId, error });
      return context.json({ error: "Unable to load thread" }, 500);
    }
  }

  const response: ThreadDetail = {
    ...thread,
    mailboxAddress: thread.mailboxAddress,
    unread: detail.unread,
    status: detail.status,
    messageCount: detail.messageCount,
    contentRevision: detail.contentRevision,
    stateRevision: detail.stateRevision,
    updatedAt: new Date(detail.lastActivityAt * 1000).toISOString(),
    messages: detail.messages.map((message) => ({
      id: message.id,
      threadSeq: message.threadSeq,
      direction: message.direction,
      fromAddress: message.senderIdentity,
      toAddress: message.toAddress,
      subject: message.subject,
      textBody: message.plainText,
      status: message.status,
      occurredAt: new Date(message.occurredAt * 1000).toISOString(),
      attachments: message.attachments.map((attachment) => ({
        id: attachment.id,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        size: attachment.size,
        contentId: attachment.contentId,
        disposition: attachment.disposition,
        checksum: attachment.checksum,
        canDownload: attachment.canDownload,
        extractionError: attachment.extractionError,
      })),
      htmlKind: message.htmlKind,
    })),
    nextBeforeSeq: detail.nextBeforeSeq,
  };
  return context.json(response);
});

/**
 * Per-recipient delivery status for a thread's outbound messages, served from
 * the canonical ThreadAgent read path (never a lagging/leaking D1 projection).
 * Requires `threads:read` and preserves the thread/mailbox boundary with the
 * same lazy legacy-D1 backfill behavior as thread detail. The server decides
 * `includeBcc`: Access users have it; API tokens need an explicit `bcc:read`
 * scope. The client can never request BCC inclusion. ISO timestamps at the API
 * boundary.
 */
app.get("/api/threads/:threadId/deliveries", async (context) => {
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  const threadId = context.req.param("threadId");
  if (!grantHasScope(auth, "threads:read")) return context.json({ error: "Insufficient scope" }, 403);
  const [thread] = await db
    .select({ id: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(and(eq(threads.id, threadId), ne(threads.status, "tombstoned")))
    .limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  // BCC is decided entirely server-side. Access identities hold every scope
  // (grantHasScope returns true for them); tokens require the explicit scope.
  const includeBcc = grantHasScope(auth, "bcc:read");
  const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
  let result: ThreadDeliveriesResult;
  try {
    // 200 matches the thread-detail page, so every rendered outbound message in
    // a detail page has per-recipient delivery status.
    result = await agent.getDeliveries({ limit: 200, includeBcc });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === "Thread not found") {
      await agent.backfillThread({ mailboxId: thread.mailboxId });
      result = await agent.getDeliveries({ limit: 200, includeBcc });
    } else {
      console.error("Thread deliveries Agent error", { threadId, error });
      return context.json({ error: "Unable to load delivery status" }, 500);
    }
  }

  const response: DeliveryStatusResponse = {
    threadId: result.threadId,
    mailboxId: result.mailboxId,
    messages: result.messages.map((message) => ({
      messageId: message.messageId,
      threadSeq: message.threadSeq,
      providerMessageId: message.providerMessageId,
      occurredAt: new Date(message.occurredAt * 1000).toISOString(),
      awaitingEvents: message.awaitingEvents,
      recipients: message.recipients.map((recipient) => ({
        recipientType: recipient.recipientType,
        address: recipient.address,
        displayName: recipient.displayName,
        state: recipient.state,
        terminal: recipient.terminal,
        providerEventId: recipient.providerEventId,
        eventTimestamp:
          recipient.eventTimestamp === null
            ? null
            : new Date(recipient.eventTimestamp * 1000).toISOString(),
      })),
    })),
  };
  return context.json(response);
});

/**
 * Authorized download of an inbound attachment. Verifies the thread exists and
 * is owned by the mailbox, then asks the ThreadAgent to confirm the attachment
 * belongs to this thread before returning its R2 pointer. The raw R2 URL is
 * never exposed. Responses sanitize the filename and force active/unknown
 * content to `application/octet-stream` with nosniff + CSP.
 */
app.get("/api/threads/:threadId/attachments/:attachmentId", async (context) => {
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  const threadId = context.req.param("threadId");
  const attachmentId = context.req.param("attachmentId");
  if (!grantHasScope(auth, "threads:read")) return context.json({ error: "Insufficient scope" }, 403);
  const [thread] = await db
    .select({ id: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(and(eq(threads.id, threadId), ne(threads.status, "tombstoned")))
    .limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  let attachment: Awaited<ReturnType<ThreadAgent["getAttachment"]>>;
  try {
    const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
    attachment = await agent.getAttachment({ attachmentId });
  } catch (error) {
    console.error("Attachment lookup failed", { threadId, attachmentId, error });
    return context.json({ error: "Unable to load attachment" }, 500);
  }
  if (!attachment) return context.json({ error: "Attachment not found" }, 404);

  const object = await context.env.MAIL_OBJECTS.get(attachment.objectKey);
  if (!object) return context.json({ error: "Attachment unavailable" }, 404);
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (attachment.checksum && (await sha256(bytes)) !== attachment.checksum) {
    console.error("Attachment checksum mismatch", { threadId, attachmentId });
    return context.json({ error: "Attachment unavailable" }, 500);
  }

  // Serve the body only for inline-safe allowlisted types; everything else
  // (SVG, HTML, scripts, archives, unknown) downloads as octet-stream.
  const headers = buildAttachmentResponseHeaders({
    mimeType: attachment.mimeType,
    filename: attachment.filename,
    disposition: "attachment",
  });
  const disposition = headers["content-disposition"].startsWith("inline") ? "inline" : "attachment";

  // Audit attachment access without content. Idempotency is derived from actor
  // + thread + attachment so repeated reads do not duplicate audit rows.
  await auditAttachmentAccess(context, thread, attachment.messageId, attachmentId, disposition);

  return new Response(bytes, { headers });
});

/**
 * Authorized inline preview of an inbound attachment. Only the explicit
 * conservative allowlist (PNG/JPEG/GIF/WebP/PDF) may be previewed inline;
 * anything else falls back to a download. Verification mirrors download.
 */
app.get("/api/threads/:threadId/attachments/:attachmentId/preview", async (context) => {
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  const threadId = context.req.param("threadId");
  const attachmentId = context.req.param("attachmentId");
  if (!grantHasScope(auth, "threads:read")) return context.json({ error: "Insufficient scope" }, 403);
  const [thread] = await db
    .select({ id: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(and(eq(threads.id, threadId), ne(threads.status, "tombstoned")))
    .limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  let attachment: Awaited<ReturnType<ThreadAgent["getAttachment"]>>;
  try {
    const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
    attachment = await agent.getAttachment({ attachmentId });
  } catch (error) {
    console.error("Attachment lookup failed", { threadId, attachmentId, error });
    return context.json({ error: "Unable to load attachment" }, 500);
  }
  if (!attachment) return context.json({ error: "Attachment not found" }, 404);

  const object = await context.env.MAIL_OBJECTS.get(attachment.objectKey);
  if (!object) return context.json({ error: "Attachment unavailable" }, 404);
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (attachment.checksum && (await sha256(bytes)) !== attachment.checksum) {
    console.error("Attachment checksum mismatch", { threadId, attachmentId });
    return context.json({ error: "Attachment unavailable" }, 500);
  }

  // Not inline-safe -> force a download by redirecting to the download endpoint.
  if (!isInlinePreviewSafe(attachment.mimeType)) {
    return context.redirect(
      `/api/threads/${encodeURIComponent(threadId)}/attachments/${encodeURIComponent(attachmentId)}`,
      302,
    );
  }
  await auditAttachmentAccess(context, thread, attachment.messageId, attachmentId, "inline");

  return new Response(bytes, {
    headers: buildAttachmentResponseHeaders({
      mimeType: attachment.mimeType,
      filename: attachment.filename,
      disposition: "inline",
    }),
  });
});

/**
 * Authorized upload of an outbound attachment for a reply thread. The bytes are
 * stored in R2 under a deterministic mailbox-scoped key and a typed handle is
 * returned. The client submits the handle with send/prepare requests.
 */
app.post("/api/threads/:threadId/attachments", async (context) => {
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  const threadId = context.req.param("threadId");
  if (!grantHasScope(auth, "send:approve")) return context.json({ error: "Insufficient scope" }, 403);
  const [thread] = await db
    .select({ id: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(and(eq(threads.id, threadId), ne(threads.status, "tombstoned")))
    .limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  const sizeGate = checkUploadContentLength(context.req.header("Content-Length"));
  if (!sizeGate.ok) {
    return context.json({ error: sizeGate.reason }, 413);
  }

  let file: File | null = null;
  try {
    const formData = await context.req.formData();
    file = formData.get("file") as File | null;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error("Attachment upload parse failed", { threadId, reason });
    return context.json({ error: "Invalid upload" }, 400);
  }
  if (!file || typeof file.name !== "string") {
    return context.json({ error: "Missing file" }, 400);
  }

  const fileSizeGate = checkUploadFileSize(file.size);
  if (!fileSizeGate.ok) {
    return context.json({ error: fileSizeGate.reason }, 413);
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
  try {
    const handle = await agent.uploadAttachment({
      bytes,
      filename: file.name,
      mimeType: file.type || "application/octet-stream",
    });
    return context.json(handle, 201);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error("Attachment upload failed", { threadId, reason });
    return context.json({ error: "Unable to upload attachment" }, 500);
  }
});

/**
 * Authorized upload of an outbound attachment for a new compose message. Stores
 * bytes in a deterministic mailbox-scoped R2 key and returns a typed handle.
 * The client submits handles with the compose request.
 */
app.post("/api/compose/:mailboxId/attachments", async (context) => {
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  const mailboxId = context.req.param("mailboxId");
  if (!grantHasScope(auth, "send:approve")) return context.json({ error: "Insufficient scope" }, 403);
  if (!(await threadInBoundary(context.env, auth, { mailboxId }))) {
    return context.json({ error: "Mailbox not found" }, 404);
  }
  const [mailbox] = await db
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(and(eq(mailboxes.id, mailboxId), eq(mailboxes.active, true)))
    .limit(1);
  if (!mailbox) return context.json({ error: "Mailbox not found" }, 404);

  const sizeGate = checkUploadContentLength(context.req.header("Content-Length"));
  if (!sizeGate.ok) {
    return context.json({ error: sizeGate.reason }, 413);
  }

  let file: File | null = null;
  try {
    const formData = await context.req.formData();
    file = formData.get("file") as File | null;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error("Attachment upload parse failed", { mailboxId, reason });
    return context.json({ error: "Invalid upload" }, 400);
  }
  if (!file || typeof file.name !== "string") {
    return context.json({ error: "Missing file" }, 400);
  }

  const fileSizeGate = checkUploadFileSize(file.size);
  if (!fileSizeGate.ok) {
    return context.json({ error: fileSizeGate.reason }, 413);
  }

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const handle = await writeOutboundAttachment(context.env.MAIL_OBJECTS, mailboxId, {
      bytes,
      filename: file.name,
      mimeType: file.type || "application/octet-stream",
    });
    return context.json(handle, 201);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error("Attachment upload failed", { mailboxId, reason });
    return context.json({ error: "Unable to upload attachment" }, 500);
  }
});

/**
 * Authorized access to a canonical message's renderable HTML.
 *
 * - `approved_outbound`: the exact immutable React Email payload derivation;
 *   returned for outbound messages.
 * - `sanitized_inbound`: the server-sanitized version of untrusted inbound HTML;
 *   raw inbound HTML is never served. Pre-v6 rows are lazily sanitized on first
 *   read and cached.
 *
 * Responses carry nosniff/no-store and a restrictive CSP so the JSON payload
 * cannot be misused as active content.
 */
app.get("/api/threads/:threadId/messages/:messageId/html", async (context) => {
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  const threadId = context.req.param("threadId");
  const messageId = context.req.param("messageId");
  if (!grantHasScope(auth, "threads:read")) return context.json({ error: "Insufficient scope" }, 403);
  const [thread] = await db
    .select({ id: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(and(eq(threads.id, threadId), ne(threads.status, "tombstoned")))
    .limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  try {
    const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
    const result = await agent.getMessageHtml({ messageId });
    if (!result) return context.json({ error: "Message not found" }, 404);
    return context.json(
      result,
      200,
      {
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      },
    );
  } catch (error) {
    const errorCategory = error instanceof Error ? error.name : "unknown_error";
    console.error("Message HTML lookup failed", { threadId, messageId, errorCategory });
    return context.json({ error: "Unable to load message" }, 500);
  }
});

/** Records an attachment access audit event without attachment content. */
async function auditAttachmentAccess(
  context: Context<AppEnv>,
  thread: { id: string; mailboxId: string },
  messageId: string,
  attachmentId: string,
  mode: string,
): Promise<void> {
  try {
    const db = drizzle(context.env.DB);
    const actor = context.get("actor");
    await db
      .insert(auditEvents)
      .values({
        id: crypto.randomUUID(),
        actorSubject: actor.subject,
        actorEmail: actor.email,
        action: "attachment.access",
        mailboxId: thread.mailboxId,
        threadId: thread.id,
        canonicalMessageId: messageId,
        // Deterministic idempotency key (mailbox-scoped) so repeated accesses to
        // the same attachment do not accumulate duplicate audit rows.
        idempotencyKey: `attachment.access:${attachmentId}`,
        metadata: JSON.stringify({ attachmentId, mode }),
        occurredAt: new Date(),
      })
      .onConflictDoNothing();
  } catch (error) {
    // Audit must never block a download; log identifiers only.
    console.error("Attachment audit failed", { threadId: thread.id, attachmentId, error });
  }
}

const markReadSchema = z.object({ read: z.boolean() });

app.post("/api/threads/:threadId/read", async (context) => {
  const parsed = markReadSchema.safeParse(await context.req.json().catch(() => null));
  if (!parsed.success) return context.json({ error: "Invalid read state" }, 400);
  const threadId = context.req.param("threadId");
  const auth = context.get("auth");
  if (!grantHasScope(auth, "threads:write")) return context.json({ error: "Insufficient scope" }, 403);

  const db = drizzle(context.env.DB);
  const [thread] = await db.select({ id: threads.id, mailboxId: threads.mailboxId }).from(threads).where(eq(threads.id, threadId)).limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  try {
    const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
    return context.json(await agent.markRead({ read: parsed.data.read }));
  } catch (error) {
    console.error("Mark read failed", { threadId, error });
    return context.json({ error: "Unable to update read state" }, 500);
  }
});

const statusChangeSchema = z.object({ stateRevision: z.number().int().nonnegative() });

/**
 * Resolves (archives/closes) an active thread. Requires `threads:write` and
 * preserves the Product/Domain + mailbox boundary. The `stateRevision` guard
 * rejects stale clients with a concise 409 so they can reload and confirm.
 */
app.post("/api/threads/:threadId/resolve", async (context) => {
  const parsed = statusChangeSchema.safeParse(await context.req.json().catch(() => null));
  if (!parsed.success) return context.json({ error: "Invalid state revision" }, 400);
  const threadId = context.req.param("threadId");
  const auth = context.get("auth");
  if (!grantHasScope(auth, "threads:write")) return context.json({ error: "Insufficient scope" }, 403);

  const db = drizzle(context.env.DB);
  const [thread] = await db
    .select({ id: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(and(eq(threads.id, threadId), ne(threads.status, "tombstoned")))
    .limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  try {
    const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
    const result = await agent.resolveThread({ stateRevision: parsed.data.stateRevision, actor: context.get("actor") });
    return context.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to resolve thread";
    if (message === "Thread state changed; reload and try again" || message === "Thread status cannot be changed") {
      return context.json({ error: message }, 409);
    }
    if (message === "Thread not found") return context.json({ error: message }, 404);
    console.error("Resolve thread failed", { threadId, error });
    return context.json({ error: "Unable to resolve thread" }, 500);
  }
});

/**
 * Reopens a resolved thread back to active. Requires `threads:write` and
 * preserves the Product/Domain + mailbox boundary. The `stateRevision` guard
 * rejects stale clients with a concise 409 so they can reload and confirm.
 */
app.post("/api/threads/:threadId/reopen", async (context) => {
  const parsed = statusChangeSchema.safeParse(await context.req.json().catch(() => null));
  if (!parsed.success) return context.json({ error: "Invalid state revision" }, 400);
  const threadId = context.req.param("threadId");
  const auth = context.get("auth");
  if (!grantHasScope(auth, "threads:write")) return context.json({ error: "Insufficient scope" }, 403);

  const db = drizzle(context.env.DB);
  const [thread] = await db
    .select({ id: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(and(eq(threads.id, threadId), ne(threads.status, "tombstoned")))
    .limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  try {
    const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
    const result = await agent.reopenThread({ stateRevision: parsed.data.stateRevision, actor: context.get("actor") });
    return context.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to reopen thread";
    if (message === "Thread state changed; reload and try again" || message === "Thread status cannot be changed") {
      return context.json({ error: message }, 409);
    }
    if (message === "Thread not found") return context.json({ error: message }, 404);
    console.error("Reopen thread failed", { threadId, error });
    return context.json({ error: "Unable to reopen thread" }, 500);
  }
});

const draftSchema = z.object({ basedOnContentRevision: z.number().int().nonnegative() });

app.post("/api/threads/:threadId/draft", async (context) => {
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  const threadId = context.req.param("threadId");
  if (!grantHasScope(auth, "draft:create")) return context.json({ error: "Insufficient scope" }, 403);
  const [thread] = await db.select({ id: threads.id, mailboxId: threads.mailboxId }).from(threads).where(eq(threads.id, threadId)).limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  const parsed = draftSchema.safeParse(await context.req.json().catch(() => null));
  if (!parsed.success) return context.json({ error: "Missing basedOnContentRevision" }, 400);

  try {
    const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
    const result = await agent.createDraft({
      basedOnContentRevision: parsed.data.basedOnContentRevision,
      actorSubject: context.get("actor").subject,
    });
    const response: DraftResponse = {
      draft: result.draft,
      basedOnContentRevision: result.basedOnContentRevision,
      latestMessageId: result.latestMessageId,
    };
    return context.json(response);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to generate a draft";
    if (message.includes("Thread changed")) return context.json({ error: message }, 409);
    if (message === "AI draft rate limit exceeded") {
      return context.json({ error: "Too many AI draft requests; try again later" }, 429);
    }
    console.error("Draft generation failed", { threadId, error });
    return context.json({ error: "Unable to generate a draft" }, 502);
  }
});

const attachmentHandleSchema = z.object({
  objectKey: z.string().min(1).max(500),
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(200),
  size: z.number().int().nonnegative(),
  checksum: z.string().length(64).regex(/^[a-f0-9]+$/),
  disposition: z.enum(["attachment"]).default("attachment"),
});

const sendIntentSchema = z.object({
  body: z.string().trim().min(1).max(20_000),
  idempotencyKey: z.string().min(8).max(100),
  basedOnContentRevision: z.number().int().nonnegative(),
  latestMessageId: z.string().optional().nullable(),
  attachments: z.array(attachmentHandleSchema).max(32).optional().default([]),
});

const composeSchema = z.object({
  mailboxId: z.string().min(1).max(100),
  to: z.email().max(320),
  subject: z.string().trim().min(1).max(998),
  body: z.string().trim().min(1).max(20_000),
  idempotencyKey: z.uuid(),
  attachments: z.array(attachmentHandleSchema).max(32).optional().default([]),
});

/** Creates a provisional thread and sends its first human-approved message. */
app.post("/api/compose", async (context) => {
  const parsed = composeSchema.safeParse(await context.req.json().catch(() => null));
  if (!parsed.success) return context.json({ error: "Invalid compose request" }, 400);
  const auth = context.get("auth");
  if (!grantHasScope(auth, "send:approve")) return context.json({ error: "Insufficient scope" }, 403);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: parsed.data.mailboxId }))) {
    return context.json({ error: "Mailbox not found" }, 404);
  }

  const db = drizzle(context.env.DB);
  const [mailbox] = await db
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(and(eq(mailboxes.id, parsed.data.mailboxId), eq(mailboxes.active, true)))
    .limit(1);
  if (!mailbox) return context.json({ error: "Mailbox not found" }, 404);

  // A single random UUID is both the thread id and send idempotency key. A
  // network retry therefore resolves to the same ThreadAgent and cannot create
  // a second conversation.
  const threadId = parsed.data.idempotencyKey;
  const participantAddress = normalizeMailboxAddress(parsed.data.to);
  const subject = normalizeSubject(parsed.data.subject);
  const now = new Date();
  await db.insert(threads).values({
    id: threadId,
    mailboxId: mailbox.id,
    subject,
    participantAddress,
    preview: "",
    unread: false,
    messageCount: 0,
    agentName: threadId,
    updatedAt: now,
    createdAt: now,
  }).onConflictDoNothing();

  const [thread] = await db.select({
    mailboxId: threads.mailboxId,
    subject: threads.subject,
    participantAddress: threads.participantAddress,
  }).from(threads).where(eq(threads.id, threadId)).limit(1);
  if (
    !thread ||
    thread.mailboxId !== mailbox.id ||
    thread.subject !== subject ||
    thread.participantAddress !== participantAddress
  ) {
    return context.json({ error: "Compose request conflicts with an existing conversation" }, 409);
  }

  const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
  try {
    await agent.initializeProvisionalThread({ mailboxId: mailbox.id, subject, participantAddress });
    const result = await agent.submitSendIntent({
      body: parsed.data.body,
      idempotencyKey: parsed.data.idempotencyKey,
      basedOnContentRevision: 0,
      latestMessageId: null,
      attachments: parsed.data.attachments,
      actor: context.get("actor"),
      initialMessage: true,
    });
    return context.json({ threadId, ...result } satisfies ComposeResult, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to send email";
    if (message === SEND_ERROR_MESSAGES.disabled) return context.json({ error: message }, 403);
    if (message === SEND_ERROR_MESSAGES.stale || message === SEND_ERROR_MESSAGES.concurrent) {
      return context.json({ error: message }, 409);
    }
    if (message === "Thread identity conflict") {
      return context.json({ error: "Compose request conflicts with an existing conversation" }, 409);
    }
    if (message === SEND_ERROR_MESSAGES.uncertain) return context.json({ error: message }, 503);
    console.error("Compose send failed", { threadId, error });
    return context.json({ error: "Unable to send email" }, 500);
  }
});

/**
 * Human-approved send-intent submission. The verified actor is supplied by the
 * auth middleware; client-supplied actor fields are never trusted. Returns the
 * canonical message id and provider id when Email Service accepts the send.
 * Error mapping is concise and stable for the browser:
 *   - 409  stale content revision, or a submit is already in flight
 *   - 403  sending is disabled
 *   - 503  provider acceptance is uncertain; do NOT retry automatically
 */
app.post("/api/threads/:threadId/send", async (context) => {
   const parsed = sendIntentSchema.safeParse(await context.req.json().catch(() => null));
   if (!parsed.success) return context.json({ error: "Invalid send request" }, 400);

   const db = drizzle(context.env.DB);
   const auth = context.get("auth");
   const threadId = context.req.param("threadId");
   if (!grantHasScope(auth, "send:approve")) return context.json({ error: "Insufficient scope" }, 403);
   const [thread] = await db.select({ mailboxId: threads.mailboxId }).from(threads).where(eq(threads.id, threadId)).limit(1);
   if (!thread) return context.json({ error: "Thread not found" }, 404);
   if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
     return context.json({ error: "Thread not found" }, 404);
   }

   const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
   try {
      const result = await agent.submitSendIntent({
        body: parsed.data.body,
        idempotencyKey: parsed.data.idempotencyKey,
        basedOnContentRevision: parsed.data.basedOnContentRevision,
        latestMessageId: parsed.data.latestMessageId ?? null,
        attachments: parsed.data.attachments,
        actor: context.get("actor"),
      });
     return context.json(result);
   } catch (error) {
     const message = error instanceof Error ? error.message : "Unable to send reply";
     if (message === SEND_ERROR_MESSAGES.disabled) return context.json({ error: message }, 403);
     if (message === SEND_ERROR_MESSAGES.stale) return context.json({ error: message }, 409);
     if (message === SEND_ERROR_MESSAGES.concurrent) return context.json({ error: message }, 409);
     if (message === SEND_ERROR_MESSAGES.uncertain) return context.json({ error: message }, 503);
     console.error("Send intent failed", { threadId, error });
     return context.json({ error: "Unable to send reply" }, 500);
   }
 });

const prepareReplySchema = z.object({
  body: z.string().trim().min(1).max(20_000),
  basedOnContentRevision: z.number().int().nonnegative(),
  latestMessageId: z.string().optional().nullable(),
  attachments: z.array(attachmentHandleSchema).max(32).optional().default([]),
});

/**
 * Two-phase approval: phase one. Prepares a human-approved outbound reply and
 * returns an approval (intent) id plus an exact from/to/subject/text preview and
 * an expiry. It does NOT call Email Service and creates no canonical message. A
 * model may prepare, but only `confirm_send` sends.
 */
app.post("/api/threads/:threadId/prepare", async (context) => {
  const parsed = prepareReplySchema.safeParse(await context.req.json().catch(() => null));
  if (!parsed.success) return context.json({ error: "Invalid prepare request" }, 400);

  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  const threadId = context.req.param("threadId");
  if (!grantHasScope(auth, "send:approve")) return context.json({ error: "Insufficient scope" }, 403);
  const [thread] = await db.select({ mailboxId: threads.mailboxId }).from(threads).where(eq(threads.id, threadId)).limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
  try {
    return context.json(
      await agent.prepareSendIntent({
        body: parsed.data.body,
        basedOnContentRevision: parsed.data.basedOnContentRevision,
        latestMessageId: parsed.data.latestMessageId ?? null,
        attachments: parsed.data.attachments,
        actor: context.get("actor"),
      }),
      201,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to prepare reply";
    if (message === SEND_ERROR_MESSAGES.stale) return context.json({ error: message }, 409);
    if (message === SEND_ERROR_MESSAGES.disabled) return context.json({ error: message }, 403);
    console.error("Prepare reply failed", { threadId, error });
    return context.json({ error: "Unable to prepare reply" }, 500);
  }
});

/**
 * Lists a thread's send intents (from the D1 send-intent projection). Used by
 * operators to inspect stuck `submitting`/`uncertain` intents without waking the
 * ThreadAgent. Returns only non-secret intent metadata; never bodies/payloads.
 */
app.get("/api/threads/:threadId/send-intents", async (context) => {
  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  const threadId = context.req.param("threadId");
  if (!grantHasScope(auth, "send:approve")) return context.json({ error: "Insufficient scope" }, 403);
  const [thread] = await db
    .select({ id: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(eq(threads.id, threadId))
    .limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  const rows = await db
    .select({
      intentId: sendIntentProjection.intentId,
      idempotencyKey: sendIntentProjection.idempotencyKey,
      state: sendIntentProjection.state,
      providerMessageId: sendIntentProjection.providerMessageId,
      lastErrorCategory: sendIntentProjection.lastErrorCategory,
      basedOnContentRevision: sendIntentProjection.basedOnContentRevision,
      latestMessageId: sendIntentProjection.latestMessageId,
      projectionSequence: sendIntentProjection.projectionSequence,
      updatedAt: sendIntentProjection.updatedAt,
    })
    .from(sendIntentProjection)
    .where(eq(sendIntentProjection.threadId, threadId))
    .orderBy(desc(sendIntentProjection.updatedAt))
    .limit(100);
  return context.json(
    rows.map((row) => ({
      ...row,
      updatedAt: row.updatedAt?.toISOString(),
    })),
  );
});

const resolveIntentSchema = z.object({
  action: z.enum(["cancel", "reconcileAccepted", "resubmit"]),
});

/**
 * Explicitly resolves an uncertain send intent. This is an audited operator
 * decision and is NEVER invoked by cron automatically.
 *
 * - `cancel`: abandon the intent (never send; no message created).
 * - `reconcileAccepted`: repair-forward when the provider accepted but the local
 *   canonical commit failed; commits the message from the persisted snapshot
 *   with the known provider id (no resend).
 * - `resubmit`: re-approve and resend ONLY when the provider has NOT confirmed
 *   acceptance (no provider message id). Reuses the exact persisted payload and
 *   the intent's stable idempotency key. Post-accept intents must use
 *   `reconcileAccepted` or `cancel`, never `resubmit`, to avoid duplicates.
 */
app.post("/api/threads/:threadId/send-intents/:intentId/resolve", async (context) => {
  const parsed = resolveIntentSchema.safeParse(await context.req.json().catch(() => null));
  if (!parsed.success) return context.json({ error: "Invalid resolve action" }, 400);

  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  const threadId = context.req.param("threadId");
  const intentId = context.req.param("intentId");
  if (!grantHasScope(auth, "send:approve")) return context.json({ error: "Insufficient scope" }, 403);
  const [thread] = await db
    .select({ id: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(eq(threads.id, threadId))
    .limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  // Verify the intent belongs to this thread/mailbox through the projection
  // (mailbox boundary preserved; never resolve an intent from another thread).
  const [projected] = await db
    .select({ intentId: sendIntentProjection.intentId, state: sendIntentProjection.state })
    .from(sendIntentProjection)
    .where(and(eq(sendIntentProjection.threadId, threadId), eq(sendIntentProjection.intentId, intentId)))
    .limit(1);
  if (!projected) return context.json({ error: "Send intent not found" }, 404);
  if (projected.state !== "uncertain") {
    return context.json({ error: `Send intent is ${projected.state}; only uncertain intents can be resolved` }, 409);
  }

  const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
  try {
    const result = await agent.resolveUncertainSend({
      intentId,
      action: parsed.data.action,
      actor: context.get("actor"),
    });
    return context.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to resolve send intent";
    if (message === SEND_ERROR_MESSAGES.uncertain) return context.json({ error: message }, 503);
    console.error("Resolve send intent failed", { threadId, intentId, action: parsed.data.action, error });
    return context.json({ error: message }, 400);
  }
});

const confirmSendSchema = z.object({
  intentId: z.string().min(1).max(100),
});

/**
 * Two-phase approval: phase two. Confirms a previously prepared approval and
 * sends the EXACT persisted snapshot. Accepts only the approval id returned by
 * `prepare`. The intent must be `approved` and unexpired; the snapshot hash and
 * content revision/latest message are re-verified before the external call.
 * Double confirmation never duplicates (an `accepted` intent returns the same
 * accepted result; a `submitting` intent returns a conflict). Expired approvals
 * are cancelled/failed without calling Email Service.
 */
app.post("/api/threads/:threadId/send-intents/:intentId/confirm", async (context) => {
  const parsed = confirmSendSchema.safeParse(await context.req.json().catch(() => null));
  if (!parsed.success) return context.json({ error: "Invalid confirm request" }, 400);

  const db = drizzle(context.env.DB);
  const auth = context.get("auth");
  const threadId = context.req.param("threadId");
  const intentId = context.req.param("intentId");
  if (!grantHasScope(auth, "send:approve")) return context.json({ error: "Insufficient scope" }, 403);
  const [thread] = await db
    .select({ id: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(eq(threads.id, threadId))
    .limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);
  if (!(await threadInBoundary(context.env, auth, { mailboxId: thread.mailboxId }))) {
    return context.json({ error: "Thread not found" }, 404);
  }

  const agent = await getAgentByName<Env, ThreadAgent>(context.env.ThreadAgent, threadId);
  try {
    const result = await agent.confirmSendIntent({
      intentId,
      actor: context.get("actor"),
    });
    return context.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to confirm send";
    if (message === SEND_ERROR_MESSAGES.disabled) return context.json({ error: message }, 403);
    if (message === SEND_ERROR_MESSAGES.stale) return context.json({ error: message }, 409);
    if (message === SEND_ERROR_MESSAGES.concurrent) return context.json({ error: message }, 409);
    if (message === SEND_ERROR_MESSAGES.uncertain) return context.json({ error: message }, 503);
    if (message === "Send approval expired") return context.json({ error: message }, 409);
    console.error("Confirm send failed", { threadId, intentId, error });
    return context.json({ error: message }, 400);
  }
});

/** Compacts a raw full-body snippet into a bounded, single-line preview. */
function cleanSearchSnippet(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 180);
}

/**
 * Re-authorizes candidate thread ids through D1 by fetching their canonical
 * thread+mailbox summary rows. Only active, non-tombstoned threads that match
 * the requested filters survive. AI Search metadata is never trusted as
 * authorization; this is the authoritative allow-list. Thread ids are
 * app-emitted safe identifiers (bound as parameters, never interpolated).
 */
async function fetchAuthorizedSearchSummaries(
  db: ReturnType<typeof drizzle>,
  threadIds: string[],
  filters: { productDomain?: string | null; mailbox?: string | null; view?: ThreadView },
  auth: AuthContext,
): Promise<ThreadSearchResult[]> {
  if (threadIds.length === 0) return [];
  const conditions: SQL[] = [
    sql`${threads.id} IN (${sql.join(threadIds, sql`, `)})`,
  ];
  conditions.push(threadViewCondition(filters.view ?? "inbox"));
  if (filters.mailbox) conditions.push(eq(threads.mailboxId, filters.mailbox));
  if (filters.productDomain) conditions.push(eq(mailboxes.productDomainId, filters.productDomain));
  // A token may never see a full-body hit outside its Product/Domain + mailbox
  // boundary, even when AI Search surfaced it.
  conditions.push(...tokenBoundaryConditions(auth));
  const rows = await db
    .select({
      threadId: threads.id,
      mailboxId: threads.mailboxId,
      mailboxName: mailboxes.name,
      mailboxColor: mailboxes.color,
      subject: threads.subject,
      participantName: threads.participantName,
      participantAddress: threads.participantAddress,
      preview: threads.preview,
      messageCount: threads.messageCount,
      status: threads.status,
      updatedAt: threads.updatedAt,
    })
    .from(threads)
    .innerJoin(mailboxes, eq(mailboxes.id, threads.mailboxId))
    .where(and(...conditions));
  return rows.map((row) => ({
    threadId: row.threadId,
    mailboxId: row.mailboxId,
    mailboxName: row.mailboxName,
    mailboxColor: row.mailboxColor,
    subject: row.subject,
    participantName: row.participantName,
    participantAddress: row.participantAddress,
    preview: row.preview,
    snippet: row.preview,
    messageCount: row.messageCount,
    status: row.status,
    updatedAt: row.updatedAt.toISOString(),
  }));
}

app.notFound((context) => context.json({ error: "Not found" }, 404));

/**
 * Reads a reconciliation checkpoint's cursor for a job kind, or undefined when
 * no checkpoint exists yet.
 */
async function readCheckpoint(
  db: ReturnType<typeof drizzle>,
  jobKind: string,
): Promise<{ lastProcessedKey: string | null } | undefined> {
  const [row] = await db
    .select({ lastProcessedKey: reconciliationCheckpoints.lastProcessedKey })
    .from(reconciliationCheckpoints)
    .where(eq(reconciliationCheckpoints.jobKind, jobKind))
    .limit(1);
  return row;
}

/** Persists a reconciliation checkpoint cursor, idempotent per job kind. */
async function writeCheckpoint(
  db: ReturnType<typeof drizzle>,
  jobKind: string,
  nextKey: string | null,
  now: Date,
): Promise<void> {
  await db
    .insert(reconciliationCheckpoints)
    .values({ id: jobKind, jobKind, lastProcessedKey: nextKey, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: reconciliationCheckpoints.id,
      set: { lastProcessedKey: nextKey, updatedAt: now },
    });
}

/**
 * Bounded scheduled reconciliation/backfill. Each run processes a bounded page
 * (RECONCILE_PAGE_SIZE) of legacy threads needing lazy backfill (agent revision
 * 0 with canonical legacy rows) and a bounded page of ALL active non-tombstoned
 * threads needing general reconciliation, calling the deterministic
 * ThreadAgents. The `threads.id > checkpoint` predicate is applied in the D1
 * WHERE clause BEFORE the LIMIT so progress never stalls past the first 200-row
 * subset. When a page returns fewer rows than the page size, the set is
 * exhausted and the cursor resets to null so the next run revisits from the
 * start (failures are retried). A failure on one thread never stops the batch.
 */
async function runScheduledReconciliation(env: Env): Promise<{
  backfill: { processed: number; nextKey: string | null };
  reconcile: { processed: number; nextKey: string | null };
  deliveryReceipts: { processed: number; nextKey: string | null };
  sendIntents: { processed: number };
  inboundR2: { processed: number; deleted: number };
  routeRepairs: { processed: number; resolved: number };
}> {
  const db = drizzle(env.DB);
  const now = new Date();

  // 1. Lazy backfill: bounded page of agent-revision-0 threads with legacy rows,
  //    cursor applied in the WHERE before LIMIT.
  const backfillCheckpoint = await readCheckpoint(db, "backfill_threads");
  const backfillCursor = backfillCheckpoint?.lastProcessedKey ?? null;
  const backfillConditions: SQL[] = [
    eq(threads.agentContentRevision, 0),
    sql`${threads.messageCount} > 0`,
    ne(threads.status, "tombstoned"),
  ];
  if (backfillCursor) backfillConditions.push(sql`${threads.id} > ${backfillCursor}`);
  const backfillRows = await db
    .select({ threadId: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(and(...backfillConditions))
    .orderBy(threads.id)
    .limit(RECONCILE_PAGE_SIZE);
  for (const candidate of backfillRows) {
    try {
      const agent = await getAgentByName<Env, ThreadAgent>(env.ThreadAgent, candidate.threadId);
      await agent.backfillThread({ mailboxId: candidate.mailboxId });
    } catch (error) {
      console.error("Lazy backfill thread failed", {
        threadId: candidate.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const backfillNextKey = nextCursorForPage(
    backfillRows.map((row) => row.threadId),
    RECONCILE_PAGE_SIZE,
  );
  await writeCheckpoint(db, "backfill_threads", backfillNextKey, now);

  // 2. General reconciliation: visit ALL active non-tombstoned threads in
  //    bounded pages. Non-search D1/audit/outbound-route outbox rows may be
  //    pending without a D1 indicator, so reconcile() runs on every thread.
  const reconcileCheckpoint = await readCheckpoint(db, "reconcile_threads");
  const reconcileCursor = reconcileCheckpoint?.lastProcessedKey ?? null;
  const reconcileConditions: SQL[] = [ne(threads.status, "tombstoned")];
  if (reconcileCursor) reconcileConditions.push(sql`${threads.id} > ${reconcileCursor}`);
  const reconcileRows = await db
    .select({ threadId: threads.id })
    .from(threads)
    .where(and(...reconcileConditions))
    .orderBy(threads.id)
    .limit(RECONCILE_PAGE_SIZE);
  for (const candidate of reconcileRows) {
    try {
      const agent = await getAgentByName<Env, ThreadAgent>(env.ThreadAgent, candidate.threadId);
      await agent.reconcile();
    } catch (error) {
      console.error("Search reconcile thread failed", {
        threadId: candidate.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const reconcileNextKey = nextCursorForPage(
    reconcileRows.map((row) => row.threadId),
    RECONCILE_PAGE_SIZE,
  );
  await writeCheckpoint(db, "reconcile_threads", reconcileNextKey, now);

  // 3. Delivery-receipt reconciliation: replay stale/pending delivery receipts
  //    (e.g. events lost to the Queue DLQ, or whose route was missing when the
  //    event was claimed). Only bounded pages of non-complete receipts are
  //    scanned; each is resolved against the CURRENT outbound_routes projection
  //    and applied to the owning ThreadAgent idempotently. A missing route or a
  //    failed apply increments the receipt attempts so the receipt stays
  //    pending for a later cycle and never blocks the batch. A receipt is marked
  //    complete only after the ThreadAgent accepted the event.
  const receiptConditions: SQL[] = [ne(deliveryEventReceipts.processingState, "complete")];
  const receiptRows = await db
    .select({
      eventId: deliveryEventReceipts.eventId,
      providerMessageId: deliveryEventReceipts.providerMessageId,
      recipientAddress: deliveryEventReceipts.recipientAddress,
      deliveryState: deliveryEventReceipts.deliveryState,
      stateRank: deliveryEventReceipts.stateRank,
      terminal: deliveryEventReceipts.terminal,
      eventTimestamp: deliveryEventReceipts.eventTimestamp,
    })
    .from(deliveryEventReceipts)
    .where(and(...receiptConditions))
    // Failures update updated_at below, moving them behind other pending rows.
    // This bounded round-robin avoids permanently skipping an unresolved
    // receipt after a cursor advances past it.
    .orderBy(deliveryEventReceipts.updatedAt, deliveryEventReceipts.eventId)
    .limit(RECONCILE_PAGE_SIZE);
  for (const receipt of receiptRows) {
    try {
      // Skip receipts without the normalized event data needed to apply them;
      // the queue consumer is the only source and always persists it.
      if (
        !receipt.providerMessageId ||
        !receipt.recipientAddress ||
        !receipt.deliveryState ||
        receipt.stateRank === null ||
        receipt.terminal === null
      ) {
        // A partially persisted receipt is a defect; record it and move on so
        // it never blocks the batch. It stays pending for visibility.
        console.error("Delivery receipt missing normalized event data", { eventId: receipt.eventId });
        await db
          .update(deliveryEventReceipts)
          .set({ attempts: sql`${deliveryEventReceipts.attempts} + 1`, updatedAt: new Date() })
          .where(eq(deliveryEventReceipts.eventId, receipt.eventId));
        continue;
      }
      const [route] = await db
        .select({
          threadId: outboundRoutes.threadId,
          mailboxId: outboundRoutes.mailboxId,
          messageId: outboundRoutes.messageId,
        })
        .from(outboundRoutes)
        .where(eq(outboundRoutes.providerMessageId, receipt.providerMessageId))
        .limit(1);
      if (!route || !route.messageId) {
        // No resolvable route yet (or a message-id gap). Surface a bounded
        // route-repair request so the scheduled route-repair pass can attempt to
        // rebuild the lost outbound-route projection from the owning ThreadAgent
        // (resolved via the send-intent projection's provider_message_id). Never
        // invent routing and never mark the receipt complete.
        await db
          .insert(routeRepairRequests)
          .values({
            providerMessageId: receipt.providerMessageId,
            mailboxId: route?.mailboxId ?? null,
            threadId: route?.threadId ?? null,
            state: ROUTE_REPAIR_PENDING,
            attempts: 0,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: routeRepairRequests.providerMessageId,
            set: { mailboxId: route?.mailboxId ?? null, threadId: route?.threadId ?? null, updatedAt: now },
          });
        await db
          .update(deliveryEventReceipts)
          .set({
            mailboxId: route?.mailboxId ?? null,
            threadId: route?.threadId ?? null,
            messageId: route?.messageId ?? null,
            attempts: sql`${deliveryEventReceipts.attempts} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(deliveryEventReceipts.eventId, receipt.eventId));
        continue;
      }

      const agent = await getAgentByName<Env, ThreadAgent>(env.ThreadAgent, route.threadId);
      await agent.applyDeliveryEvent({
        eventId: receipt.eventId,
        messageId: route.messageId,
        recipient: receipt.recipientAddress,
        state: receipt.deliveryState,
        rank: receipt.stateRank,
        terminal: receipt.terminal,
        eventTimestamp: receipt.eventTimestamp ? Math.floor(receipt.eventTimestamp.getTime() / 1000) : null,
      });

      await db
        .update(deliveryEventReceipts)
        .set({
          mailboxId: route.mailboxId,
          threadId: route.threadId,
          messageId: route.messageId,
          processingState: "complete",
          updatedAt: new Date(),
        })
        .where(eq(deliveryEventReceipts.eventId, receipt.eventId));
    } catch (error) {
      // A failure never blocks the batch: bump attempts and keep the receipt
      // pending for the next cycle. Log identifiers only.
      console.error("Delivery receipt reconciliation failed", {
        eventId: receipt.eventId,
        error: error instanceof Error ? error.message : String(error),
      });
      await db
        .update(deliveryEventReceipts)
        .set({ attempts: sql`${deliveryEventReceipts.attempts} + 1`, updatedAt: new Date() })
        .where(eq(deliveryEventReceipts.eventId, receipt.eventId));
    }
  }
  // Pending receipts are a mutable retry set, so a durable keyset cursor is
  // unsafe: unresolved rows behind the cursor would be stranded. Keep this
  // checkpoint cursorless and use updated_at ordering for fair bounded retries.
  const receiptNextKey = null;
  await writeCheckpoint(db, "reconcile_delivery_receipts", receiptNextKey, now);

  // 4. Stuck send-intent scan: bounded page of D1 `submitting`/`uncertain`
  //    intents (global, no per-Agent fan-out). Each is reconciled on its owning
  //    ThreadAgent WITHOUT sending (crash-recovery `submitting -> uncertain`,
  //    fresh re-projection for uncertain). Logs stuck uncertain intents for
  //    operator action. A failure on one intent never stops the batch.
  const sendIntentConditions: SQL[] = [
    sql`${sendIntentProjection.state} IN ('submitting', 'uncertain')`,
  ];
  const sendIntentRows = await db
    .select({
      threadId: sendIntentProjection.threadId,
      intentId: sendIntentProjection.intentId,
      state: sendIntentProjection.state,
    })
    .from(sendIntentProjection)
    .where(and(...sendIntentConditions))
    .orderBy(sendIntentProjection.updatedAt, sendIntentProjection.intentId)
    .limit(RECONCILE_PAGE_SIZE);
  for (const row of sendIntentRows) {
    try {
      const agent = await getAgentByName<Env, ThreadAgent>(env.ThreadAgent, row.threadId);
      const result = await agent.reconcileSendIntent({ intentId: row.intentId });
      if (result.state === "uncertain" && result.repaired === false) {
        console.warn("Stuck uncertain send intent awaiting operator decision", {
          threadId: row.threadId,
          intentId: row.intentId,
        });
      }
    } catch (error) {
      console.error("Stuck send-intent reconciliation failed", {
        threadId: row.threadId,
        intentId: row.intentId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 5. Route-repair pass: bounded page of pending route-repair requests. Each is
  //    resolved by re-joining the provider message id to the owning thread via
  //    the send-intent projection; the ThreadAgent then rebuilds the lost
  //    outbound-route projection idempotently. Unresolvable requests surface for
  //    operator action (state 'unresolvable'), never dropped.
  const repairConditions: SQL[] = [eq(routeRepairRequests.state, ROUTE_REPAIR_PENDING)];
  const repairRows = await db
    .select({
      providerMessageId: routeRepairRequests.providerMessageId,
      attempts: routeRepairRequests.attempts,
    })
    .from(routeRepairRequests)
    .where(and(...repairConditions))
    .orderBy(routeRepairRequests.updatedAt)
    .limit(ROUTE_REPAIR_PAGE_SIZE);
  let routeRepairsResolved = 0;
  for (const repair of repairRows) {
    try {
      const owner = await resolveOwnerFromSendIntentForProvider(db, repair.providerMessageId);
      let resolved = false;
      if (owner) {
        const agent = await getAgentByName<Env, ThreadAgent>(env.ThreadAgent, owner.threadId);
        const result = await agent.repairOutboundRoute({ providerMessageId: repair.providerMessageId });
        resolved = result.found;
        if (resolved) routeRepairsResolved++;
      }
      const nextState = nextRouteRepairState({
        resolved,
        attempts: repair.attempts,
        maxAttempts: ROUTE_REPAIR_MAX_ATTEMPTS,
      });
      await db
        .update(routeRepairRequests)
        .set({
          mailboxId: owner?.mailboxId ?? null,
          threadId: owner?.threadId ?? null,
          state: nextState,
          attempts: sql`${routeRepairRequests.attempts} + 1`,
          lastError: resolved ? null : "owning thread not identifiable",
          updatedAt: new Date(),
        })
        .where(eq(routeRepairRequests.providerMessageId, repair.providerMessageId));
      if (nextState === ROUTE_REPAIR_UNRESOLVABLE) {
        console.warn("Unresolvable delivery route surfaced for operator action", {
          providerMessageId: repair.providerMessageId,
        });
      }
    } catch (error) {
      console.error("Route repair failed", {
        providerMessageId: repair.providerMessageId,
        error: error instanceof Error ? error.message : String(error),
      });
      await db
        .update(routeRepairRequests)
        .set({ attempts: sql`${routeRepairRequests.attempts} + 1`, updatedAt: new Date() })
        .where(eq(routeRepairRequests.providerMessageId, repair.providerMessageId));
    }
  }

  // 6. Inbound R2 raw-object recovery: bounded scan of stale/pending
  //    inbound_objects. Raw ownership is proven by the deterministic D1
  //    object_key row; a missing raw object is surfaced as an orphan (never
  //    deleted — nothing to delete). A stale pending receipt whose raw object
  //    still exists is recoverable via re-reading the immutable R2 object and is
  //    re-dispatched idempotently. Nothing is deleted here; outbound
  //    payload/attachment/search objects are never globally deleted because
  //    their authoritative references are Agent-local.
  const staleThreshold = new Date((Math.floor(now.getTime() / 1000) - PENDING_RECEIPT_STALE_SECONDS) * 1000);
  const inboundRows = await db
    .select({
      objectKey: inboundObjects.objectKey,
      mailboxId: inboundObjects.mailboxId,
      threadId: inboundObjects.threadId,
      attempts: inboundObjects.attempts,
      updatedAt: inboundObjects.updatedAt,
      processingState: inboundObjects.processingState,
    })
    .from(inboundObjects)
    .where(
      and(
        ne(inboundObjects.processingState, "complete"),
        lt(inboundObjects.updatedAt, staleThreshold),
        sql`${inboundObjects.updatedAt} IS NOT NULL`,
      ),
    )
    .orderBy(inboundObjects.updatedAt)
    .limit(R2_RECONCILE_PAGE_SIZE);
  for (const row of inboundRows) {
    try {
      const raw = await env.MAIL_OBJECTS.get(row.objectKey);
      const status = stalePendingReceiptStatus({
        rawObjectExists: raw !== null,
        attempts: row.attempts ?? 0,
        updatedAt: Math.floor((row.updatedAt?.getTime() ?? 0) / 1000),
        now: Math.floor(now.getTime() / 1000),
      });
      if (status === "orphan_missing_raw") {
        // Raw MIME was never preserved (or was already removed). Surface it;
        // there is nothing safe to delete.
        await db
          .update(inboundObjects)
          .set({ orphanState: "orphan_missing_raw", lastError: "raw object missing", updatedAt: now })
          .where(eq(inboundObjects.objectKey, row.objectKey));
        console.warn("Inbound raw object missing for receipt", { mailboxId: row.mailboxId, objectKey: row.objectKey });
        continue;
      }
      if (status === "recoverable" && row.threadId) {
        // Re-dispatch from the immutable R2 object idempotently (the receipt's
        // thread was already resolved). Mark recoverable and re-run ingest.
        await db
          .update(inboundObjects)
          .set({ orphanState: "recoverable", updatedAt: now })
          .where(eq(inboundObjects.objectKey, row.objectKey));
        const agent = await getAgentByName<Env, import("./email-agent").EmailAgent>(env.EmailAgent, row.mailboxId);
        await agent.recoverInboundDispatch({ objectKey: row.objectKey, threadId: row.threadId });
        console.log("Recovered stale inbound dispatch", { mailboxId: row.mailboxId, threadId: row.threadId });
      } else {
        // Fresh or no thread resolved yet: leave for a later pass.
        await db
          .update(inboundObjects)
          .set({ lastCheckedAt: now, updatedAt: now })
          .where(eq(inboundObjects.objectKey, row.objectKey));
      }
    } catch (error) {
      console.error("Inbound R2 recovery failed", {
        objectKey: row.objectKey,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    backfill: { processed: backfillRows.length, nextKey: backfillNextKey },
    reconcile: { processed: reconcileRows.length, nextKey: reconcileNextKey },
    deliveryReceipts: { processed: receiptRows.length, nextKey: receiptNextKey },
    sendIntents: { processed: sendIntentRows.length },
    inboundR2: { processed: inboundRows.length, deleted: 0 },
    routeRepairs: { processed: repairRows.length, resolved: routeRepairsResolved },
  };
}

/**
 * Resolves the owning thread for a provider message id through the send-intent
 * projection. The projection carries `provider_message_id` for accepted /
 * post-accept uncertain intents. Returns the owning thread/mailbox or null when
 * the provider id has no projection (never fabricates a route).
 */
async function resolveOwnerFromSendIntentForProvider(
  db: ReturnType<typeof drizzle>,
  providerMessageId: string,
): Promise<{ threadId: string; mailboxId: string } | null> {
  const rows = await db
    .select({
      providerMessageId: sendIntentProjection.providerMessageId,
      threadId: sendIntentProjection.threadId,
      mailboxId: sendIntentProjection.mailboxId,
      intentId: sendIntentProjection.intentId,
      state: sendIntentProjection.state,
    })
    .from(sendIntentProjection)
    .where(and(eq(sendIntentProjection.providerMessageId, providerMessageId), sql`${sendIntentProjection.providerMessageId} IS NOT NULL`))
    .limit(10);
  const owner = resolveOwnerFromSendIntent({ providerMessageId, rows });
  return owner ? { threadId: owner.threadId, mailboxId: owner.mailboxId } : null;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (isMcpOAuthPath(url.pathname)) {
      try {
        const resource = requiredMcpResource(env);
        if (url.origin !== resource.origin) return new Response("Not found", { status: 404 });
        return createMcpOAuthProvider(resource, app).fetch(request, env, ctx);
      } catch (error) {
        console.error("MCP OAuth configuration error", {
          error: error instanceof Error ? error.message : String(error),
        });
        return Response.json({ error: "MCP authentication is not configured" }, { status: 503 });
      }
    }
    return app.fetch(request, env, ctx);
  },

  async email(message, env): Promise<void> {
    const secureReply = createSecureReplyEmailResolver(env.EMAIL_SECRET);
    const mailboxIngress = createEmailResolver(env);
    await routeAgentEmail(message, env, {
      resolver: async (email, resolverEnv) =>
        (await secureReply(email, resolverEnv)) ?? (await mailboxIngress(email, resolverEnv)),
      onNoRoute(email) {
        email.setReject("Unknown recipient");
      },
    });
  },

  async scheduled(controller, env): Promise<void> {
    try {
      const result = await runScheduledReconciliation(env);
      console.log("Scheduled reconciliation complete", {
        cron: controller.cron,
        backfillProcessed: result.backfill.processed,
        backfillCursor: result.backfill.nextKey,
        reconcileProcessed: result.reconcile.processed,
        reconcileCursor: result.reconcile.nextKey,
        deliveryReceiptsProcessed: result.deliveryReceipts.processed,
        deliveryReceiptsCursor: result.deliveryReceipts.nextKey,
        sendIntentsProcessed: result.sendIntents.processed,
        inboundR2Processed: result.inboundR2.processed,
        inboundR2Deleted: result.inboundR2.deleted,
        routeRepairsProcessed: result.routeRepairs.processed,
        routeRepairsResolved: result.routeRepairs.resolved,
      });
    } catch (error) {
      console.error("Scheduled reconciliation failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },

  async queue(batch, env): Promise<void> {
    const db = drizzle(env.DB);
    for (const message of batch.messages) {
      const event = parseEmailSendingEvent(message.body);
      if (!event) {
        // Not a well-formed Email Sending event; never retry a malformed body.
        // Log only an identifier (never the full body, which is untrusted data).
        const messageId =
          typeof message.body === "object" && message.body !== null
            ? (message.body as { payload?: { messageId?: unknown } }).payload?.messageId
            : undefined;
        console.error("Dropping malformed Email Sending event", {
          messageId: typeof messageId === "string" ? messageId : "unknown",
        });
        message.ack();
        continue;
      }
      let classified;
      try {
        classified = classifyDeliveryEvent(event);
      } catch (error) {
        console.error("Dropping invalid Email Sending event", { eventId: event.payload.eventId, error });
        message.ack();
        continue;
      }

      // Actual receipt claim: insert/upsert a PENDING receipt with the
      // normalized event data and attempts BEFORE applying the event, so a
      // durable record exists even if the Agent call fails or the queue message
      // is later lost to the DLQ. A complete receipt is an idempotent duplicate
      // -> ack. Only identifiers/delivery state are persisted: never
      // subject/body/SMTP response.
      const [receipt] = await db
        .select({ processingState: deliveryEventReceipts.processingState })
        .from(deliveryEventReceipts)
        .where(eq(deliveryEventReceipts.eventId, classified.eventId))
        .limit(1);
      if (!shouldProcessDeliveryEvent(receipt)) {
        message.ack();
        continue;
      }
      const now = new Date();
      await db
        .insert(deliveryEventReceipts)
        .values({
          eventId: classified.eventId,
          providerMessageId: classified.messageId,
          recipientAddress: normalizeMailboxAddress(classified.recipient),
          deliveryState: classified.state,
          stateRank: classified.rank,
          terminal: classified.terminal,
          eventTimestamp: classified.eventTimestamp ? new Date(classified.eventTimestamp * 1000) : null,
          processingState: "pending",
          attempts: message.attempts,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: deliveryEventReceipts.eventId,
          // Preserve any route/identity already resolved and the normalized
          // event data; refresh the pending state and attempt count.
          set: {
            providerMessageId: classified.messageId,
            recipientAddress: normalizeMailboxAddress(classified.recipient),
            deliveryState: classified.state,
            stateRank: classified.rank,
            terminal: classified.terminal,
            eventTimestamp: classified.eventTimestamp ? new Date(classified.eventTimestamp * 1000) : null,
            processingState: "pending",
            attempts: message.attempts,
            updatedAt: now,
          },
        });

      // Route by provider message id to the owning ThreadAgent.
      const [route] = await db
        .select({
          threadId: outboundRoutes.threadId,
          mailboxId: outboundRoutes.mailboxId,
          messageId: outboundRoutes.messageId,
        })
        .from(outboundRoutes)
        .where(eq(outboundRoutes.providerMessageId, classified.messageId))
        .limit(1);
      if (!route) {
        // Event arrived before its route projection; retry with bounded backoff.
        // max_retries / dead-letter handling in wrangler bounds this. Bump the
        // receipt attempt/timestamp so the scheduled receipt reconciliation can
        // eventually resolve the route and apply the event.
        await db
          .update(deliveryEventReceipts)
          .set({ attempts: sql`${deliveryEventReceipts.attempts} + 1`, updatedAt: new Date() })
          .where(eq(deliveryEventReceipts.eventId, classified.eventId));
        message.retry({ delaySeconds: 5 });
        continue;
      }

      // The route's message id is nullable; never call the Agent with an empty
      // id. A missing message id is a reconciliation gap, not a route. Record
      // the resolved route on the receipt so reconciliation can retry it.
      if (!route.messageId) {
        console.error("Outbound route has no canonical message id", {
          eventId: classified.eventId,
          providerMessageId: classified.messageId,
          threadId: route.threadId,
        });
        await db
          .update(deliveryEventReceipts)
          .set({
            mailboxId: route.mailboxId,
            threadId: route.threadId,
            attempts: sql`${deliveryEventReceipts.attempts} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(deliveryEventReceipts.eventId, classified.eventId));
        message.retry({ delaySeconds: 5 });
        continue;
      }

      try {
        const agent = await getAgentByName<Env, ThreadAgent>(env.ThreadAgent, route.threadId);
        await agent.applyDeliveryEvent({
          eventId: classified.eventId,
          messageId: route.messageId,
          recipient: classified.recipient,
          state: classified.state,
          rank: classified.rank,
          terminal: classified.terminal,
          eventTimestamp: classified.eventTimestamp,
        });

        // Mark the receipt complete (idempotent; a duplicate later event acks).
        await db
          .update(deliveryEventReceipts)
          .set({
            mailboxId: route.mailboxId,
            threadId: route.threadId,
            messageId: route.messageId,
            processingState: "complete",
            attempts: message.attempts,
            updatedAt: new Date(),
          })
          .where(eq(deliveryEventReceipts.eventId, classified.eventId));
        message.ack();
      } catch (error) {
        await db
          .update(deliveryEventReceipts)
          .set({
            mailboxId: route.mailboxId,
            threadId: route.threadId,
            messageId: route.messageId,
            attempts: sql`${deliveryEventReceipts.attempts} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(deliveryEventReceipts.eventId, classified.eventId));
        console.error("Failed to apply delivery event", { eventId: classified.eventId, error });
        message.retry();
      }
    }
  },
} satisfies ExportedHandler<Env>;
