import { and, eq, inArray, lt, ne, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { z } from "zod";

import type { AccessIdentity } from "./auth";
import { recordConfigAudit } from "./audit";
import {
  adminDomainConditions,
  adminMailboxConditions,
  canAssignMailboxDomain,
  canCreateDomain,
  canCreateMailbox,
  canManageDomain,
  canManageMailbox,
  resolveMailboxDomain,
} from "./admin-boundary";
import type { AuthContext } from "./token-auth";
import {
  DELIVERY_EVENT_SUFFIXES,
  type AdminDeliveryReadinessResponse,
  type AdminOperationsHealthResponse,
  type DeliveryReadinessDomain,
  type DeliveryReadinessStatus,
} from "../src/lib/api";
import {
  deliveryEventReceipts,
  inboundObjects,
  mailboxes,
  messageRoutes,
  migrationJobs,
  outboundRoutes,
  productDomains,
  reconciliationCheckpoints,
  routeRepairRequests,
  sendIntentProjection,
  threads,
} from "./db/schema";
import { normalizeMailboxAddress } from "./email-utils";
import { ROUTE_REPAIR_PENDING } from "./route-repair";

type AdminEnv = {
  Bindings: Env;
  Variables: { actor: AccessIdentity; auth: AuthContext };
};

const NAME_MAX = 80;
const INSTRUCTIONS_MAX = 4000;
const TONE_MAX = 400;
const SCOPE_MAX = 200;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const productDomainCreateSchema = z.object({
  name: z.string().trim().min(1).max(NAME_MAX),
  color: z.string().regex(COLOR_RE, "Color must be a #RRGGBB hex value"),
  aiInstructions: z.string().trim().max(INSTRUCTIONS_MAX).optional().default(""),
  aiTone: z.string().trim().max(TONE_MAX).optional().default(""),
  docsSearchScope: z.string().trim().max(SCOPE_MAX).nullish(),
  routingOnboarded: z.boolean().optional().default(false),
  sendingOnboarded: z.boolean().optional().default(false),
  spfVerified: z.boolean().optional().default(false),
  dkimVerified: z.boolean().optional().default(false),
  dmarcVerified: z.boolean().optional().default(false),
  active: z.boolean().optional().default(true),
});

// Keep update fields free of defaults. Applying `.partial()` to the create
// schema preserves Zod's inner defaults, which would reset omitted readiness
// flags during an otherwise single-field update.
export const productDomainUpdateSchema = z.object({
  name: z.string().trim().min(1).max(NAME_MAX).optional(),
  color: z.string().regex(COLOR_RE, "Color must be a #RRGGBB hex value").optional(),
  aiInstructions: z.string().trim().max(INSTRUCTIONS_MAX).optional(),
  aiTone: z.string().trim().max(TONE_MAX).optional(),
  docsSearchScope: z.string().trim().max(SCOPE_MAX).nullish(),
  routingOnboarded: z.boolean().optional(),
  sendingOnboarded: z.boolean().optional(),
  spfVerified: z.boolean().optional(),
  dkimVerified: z.boolean().optional(),
  dmarcVerified: z.boolean().optional(),
  active: z.boolean().optional(),
});

export const mailboxCreateSchema = z.object({
  address: z.string().trim().toLowerCase().regex(EMAIL_RE, "Address must be a valid email"),
  name: z.string().trim().min(1).max(NAME_MAX),
  color: z.string().regex(COLOR_RE, "Color must be a #RRGGBB hex value"),
  productDomainId: z.string().min(1),
  active: z.boolean().optional().default(true),
});

export const mailboxUpdateSchema = z.object({
  address: z.string().trim().toLowerCase().regex(EMAIL_RE, "Address must be a valid email").optional(),
  name: z.string().trim().min(1).max(NAME_MAX).optional(),
  color: z.string().regex(COLOR_RE, "Color must be a #RRGGBB hex value").optional(),
  productDomainId: z.string().min(1).optional(),
  active: z.boolean().optional(),
});

/**
 * Normalizes a color by uppercasing hex digits for canonical comparison and
 * display. Accepts only values already validated by the schema regex.
 */
export function normalizeColor(color: string): string {
  return color.toUpperCase();
}

/**
 * True when a mailbox can be hard-deleted: it has no threads (and therefore no
 * messages, which cascade only from threads) and no operational routing rows.
 * The `threads` foreign key has no ON DELETE clause (RESTRICT), so an attempted
 * delete is the final safety net — this pre-check gives operators a clear 409
 * instead of a raw FK error. Deleting email data is never cascaded.
 */
export function assertMailboxDeletable(
  threadCount: number,
  operationalCount: number,
): void {
  if (threadCount > 0 || operationalCount > 0) {
    throw new AdminConflict(
      "Mailbox has threads or routing/operational rows; disable it instead of deleting",
    );
  }
}

/**
 * True when a Product/Domain can be hard-deleted: it has no child mailboxes.
 * Because every child mailbox would retain threads/messages (which are never
 * cascade-deleted), refusing deletion whenever any child exists prevents an
 * accidental mass-cascade and forces the safe disable path.
 */
export function assertProductDomainDeletable(mailboxCount: number): void {
  if (mailboxCount > 0) {
    throw new AdminConflict(
      "Product/Domain has mailboxes; disable it instead of deleting",
    );
  }
}

/** A user-facing concise admin conflict with a stable HTTP status. */
export class AdminConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminConflict";
  }
}

/**
 * Extracts the sending domain from a normalized mailbox address. Mailbox
 * addresses are validated on create, so the `@` is always present; an
 * unexpected shape degrades to the empty string (never a crash).
 */
export function mailboxAddressDomain(address: string): string {
  const at = address.lastIndexOf("@");
  return at === -1 ? "" : address.slice(at + 1).toLowerCase();
}

/**
 * Pure delivery-readiness status derivation for one sending domain. The app
 * cannot confirm queue-subscription state, only observable outcomes: no
 * outbound yet, outbound with zero received events (awaiting the manual
 * per-domain subscription), or events received.
 */
export function deriveDeliveryReadinessStatus(input: {
  outboundMessageCount: number;
  eventCount: number;
}): DeliveryReadinessStatus {
  if (input.outboundMessageCount === 0) return "no_outbound";
  if (input.eventCount === 0) return "awaiting_events";
  return "events_received";
}

/** Splits an array into bounded chunks so aggregate queries stay under bind limits. */
function chunk<T>(items: readonly T[], size = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Returns the Hono sub-app that implements the authenticated Product/Domain and
 * mailbox administration API. It is mounted by the Worker under `/api/admin`
 * (which is already covered by the `/api/*` auth middleware). All responses are
 * concise and stable for the browser; implementation details are logged
 * server-side by the Worker's error boundary.
 */
export function createAdminRouter() {
  const admin = new Hono<AdminEnv>();

  admin.get("/product-domains", async (context) => {
    const db = drizzle(context.env.DB);
    const auth = context.get("auth");
    // A mailbox-scoped config token sees only its owning Product/Domain.
    const owningDomain = auth.boundary.mailboxId
      ? await resolveMailboxDomain(context.env, auth.boundary.mailboxId)
      : null;
    const boundary = adminDomainConditions(auth, owningDomain);
    // Includes disabled rows. `mailbox_count` counts all child mailboxes,
    // regardless of active state; `unread_count` is over active mailboxes only.
    const rows = await db
      .select({
        id: productDomains.id,
        name: productDomains.name,
        color: productDomains.color,
        aiInstructions: productDomains.aiInstructions,
        aiTone: productDomains.aiTone,
        docsSearchScope: productDomains.docsSearchScope,
        routingOnboarded: productDomains.routingOnboarded,
        sendingOnboarded: productDomains.sendingOnboarded,
        spfVerified: productDomains.spfVerified,
        dkimVerified: productDomains.dkimVerified,
        dmarcVerified: productDomains.dmarcVerified,
        active: productDomains.active,
        createdAt: productDomains.createdAt,
        updatedAt: productDomains.updatedAt,
        mailboxCount: sql<number>`count(distinct ${mailboxes.id})`,
        unreadCount: sql<number>`coalesce(sum(case when ${threads.unread} = 1 then 1 else 0 end), 0)`,
      })
      .from(productDomains)
      .leftJoin(mailboxes, eq(mailboxes.productDomainId, productDomains.id))
      .leftJoin(threads, eq(threads.mailboxId, mailboxes.id))
      .where(and(...boundary))
      .groupBy(productDomains.id)
      .orderBy(productDomains.name);
    return context.json(
      rows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      })),
    );
  });

  admin.post("/product-domains", async (context) => {
    const parsed = productDomainCreateSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) {
      return context.json({ error: "Invalid product/domain", details: zodMessage(parsed) }, 400);
    }
    if (!canCreateDomain(context.get("auth"))) {
      return context.json({ error: "Insufficient scope" }, 403);
    }
    const db = drizzle(context.env.DB);
    const { routingOnboarded, sendingOnboarded, ...rest } = parsed.data;
    const id = crypto.randomUUID();
    const now = new Date();
    await db.insert(productDomains).values({
      ...rest,
      color: normalizeColor(rest.color),
      routingOnboarded,
      sendingOnboarded,
      id,
      createdAt: now,
      updatedAt: now,
    });
    await recordConfigAudit(db, {
      actor: context.get("actor"),
      action: "product_domain.create",
      productDomainId: id,
      metadata: { name: rest.name, active: rest.active ?? true },
    });
    return context.json({ id }, 201);
  });

  admin.get("/product-domains/:id", async (context) => {
    const db = drizzle(context.env.DB);
    const id = context.req.param("id");
    if (!canManageDomain(context.get("auth"), id)) {
      return context.json({ error: "Product/domain not found" }, 404);
    }
    const [domain] = await db
      .select()
      .from(productDomains)
      .where(eq(productDomains.id, id))
      .limit(1);
    if (!domain) return context.json({ error: "Product/domain not found" }, 404);
    const mailboxesForDomain = await db
      .select({
        id: mailboxes.id,
        address: mailboxes.address,
        name: mailboxes.name,
        color: mailboxes.color,
        active: mailboxes.active,
        productDomainId: mailboxes.productDomainId,
        createdAt: mailboxes.createdAt,
        updatedAt: mailboxes.updatedAt,
        unreadCount: sql<number>`coalesce(sum(case when ${threads.unread} = 1 then 1 else 0 end), 0)`,
        threadCount: sql<number>`count(distinct ${threads.id})`,
      })
      .from(mailboxes)
      .leftJoin(threads, eq(threads.mailboxId, mailboxes.id))
      .where(eq(mailboxes.productDomainId, id))
      .groupBy(mailboxes.id)
      .orderBy(mailboxes.name);
    return context.json({
      ...domain,
      createdAt: domain.createdAt.toISOString(),
      updatedAt: domain.updatedAt.toISOString(),
      mailboxes: mailboxesForDomain.map((mailbox) => ({
        ...mailbox,
        createdAt: mailbox.createdAt.toISOString(),
        updatedAt: mailbox.updatedAt.toISOString(),
      })),
    });
  });

  admin.put("/product-domains/:id", async (context) => {
    const parsed = productDomainUpdateSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) {
      return context.json({ error: "Invalid product/domain", details: zodMessage(parsed) }, 400);
    }
    const db = drizzle(context.env.DB);
    const id = context.req.param("id");
    if (!canManageDomain(context.get("auth"), id)) {
      return context.json({ error: "Product/domain not found" }, 404);
    }
    const [existing] = await db
      .select({ id: productDomains.id })
      .from(productDomains)
      .where(eq(productDomains.id, id))
      .limit(1);
    if (!existing) return context.json({ error: "Product/domain not found" }, 404);

    const changes = parsed.data;
    const now = new Date();
    await db
      .update(productDomains)
      .set({
        ...changes,
        ...(changes.color ? { color: normalizeColor(changes.color) } : {}),
        updatedAt: now,
      })
      .where(eq(productDomains.id, id));
    await recordConfigAudit(db, {
      actor: context.get("actor"),
      action: changes.active === false ? "product_domain.disable" : changes.active === true ? "product_domain.enable" : "product_domain.update",
      productDomainId: id,
      metadata: { changed: Object.keys(changes) },
    });
    return context.json({ id });
  });

  admin.delete("/product-domains/:id", async (context) => {
    const db = drizzle(context.env.DB);
    const id = context.req.param("id");
    if (!canManageDomain(context.get("auth"), id)) {
      return context.json({ error: "Product/domain not found" }, 404);
    }
    const [existing] = await db
      .select({ id: productDomains.id, name: productDomains.name })
      .from(productDomains)
      .where(eq(productDomains.id, id))
      .limit(1);
    if (!existing) return context.json({ error: "Product/domain not found" }, 404);

    const [childCount] = await db
      .select({ count: sql<number>`count(*)` })
      .from(mailboxes)
      .where(eq(mailboxes.productDomainId, id));
    try {
      assertProductDomainDeletable(childCount?.count ?? 0);
    } catch (error) {
      if (error instanceof AdminConflict) return context.json({ error: error.message }, 409);
      throw error;
    }

    await recordConfigAudit(db, {
      actor: context.get("actor"),
      action: "product_domain.delete",
      productDomainId: id,
      metadata: { name: existing.name },
    });
    await db.delete(productDomains).where(eq(productDomains.id, id));
    return context.json({ id });
  });

  admin.get("/mailboxes", async (context) => {
    const db = drizzle(context.env.DB);
    const boundary = adminMailboxConditions(context.get("auth"));
    // Includes disabled rows.
    const rows = await db
      .select({
        id: mailboxes.id,
        address: mailboxes.address,
        name: mailboxes.name,
        color: mailboxes.color,
        active: mailboxes.active,
        productDomainId: mailboxes.productDomainId,
        createdAt: mailboxes.createdAt,
        updatedAt: mailboxes.updatedAt,
        unreadCount: sql<number>`coalesce(sum(case when ${threads.unread} = 1 then 1 else 0 end), 0)`,
      })
      .from(mailboxes)
      .leftJoin(threads, eq(threads.mailboxId, mailboxes.id))
      .where(and(...boundary))
      .groupBy(mailboxes.id)
      .orderBy(mailboxes.name);
    return context.json(
      rows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      })),
    );
  });

  admin.post("/mailboxes", async (context) => {
    const parsed = mailboxCreateSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) {
      return context.json({ error: "Invalid mailbox", details: zodMessage(parsed) }, 400);
    }
    const db = drizzle(context.env.DB);
    const { address, productDomainId } = parsed.data;

    const [domain] = await db
      .select({ id: productDomains.id })
      .from(productDomains)
      .where(eq(productDomains.id, productDomainId))
      .limit(1);
    if (!domain) return context.json({ error: "Product/domain not found" }, 404);

    // A bounded config token may create a mailbox only within its own
    // Product/Domain, and never when it is mailbox-scoped.
    if (!canCreateMailbox(context.get("auth"), productDomainId)) {
      return context.json({ error: "Insufficient scope" }, 403);
    }

    const normalized = normalizeMailboxAddress(address);
    const [duplicate] = await db
      .select({ id: mailboxes.id })
      .from(mailboxes)
      .where(eq(mailboxes.address, normalized))
      .limit(1);
    if (duplicate) {
      return context.json({ error: "Mailbox address already exists" }, 409);
    }

    const id = crypto.randomUUID();
    const now = new Date();
    try {
      await db.insert(mailboxes).values({
        id,
        address: normalized,
        name: parsed.data.name,
        color: normalizeColor(parsed.data.color),
        active: parsed.data.active ?? true,
        productDomainId,
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      // The unique index is the concurrency-safe authority. The preflight query
      // above only improves the common error path; a racing create still maps
      // to the same stable conflict instead of leaking a raw D1 error.
      if (isMailboxAddressConflict(error)) {
        return context.json({ error: "Mailbox address already exists" }, 409);
      }
      throw error;
    }
    await recordConfigAudit(db, {
      actor: context.get("actor"),
      action: "mailbox.create",
      productDomainId,
      mailboxId: id,
      metadata: { name: parsed.data.name, address: normalized, active: parsed.data.active ?? true },
    });
    return context.json({ id }, 201);
  });

  admin.put("/mailboxes/:id", async (context) => {
    const parsed = mailboxUpdateSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) {
      return context.json({ error: "Invalid mailbox", details: zodMessage(parsed) }, 400);
    }
    const db = drizzle(context.env.DB);
    const id = context.req.param("id");
    const [existing] = await db
      .select({ id: mailboxes.id, productDomainId: mailboxes.productDomainId })
      .from(mailboxes)
      .where(eq(mailboxes.id, id))
      .limit(1);
    if (!existing) return context.json({ error: "Mailbox not found" }, 404);

    // A bounded token may only manage a mailbox within its boundary, and may
    // only reassign it to a Product/Domain it manages.
    if (!canManageMailbox(context.get("auth"), existing)) {
      return context.json({ error: "Mailbox not found" }, 404);
    }
    if (parsed.data.productDomainId !== undefined && parsed.data.productDomainId !== existing.productDomainId) {
      if (!canAssignMailboxDomain(context.get("auth"), parsed.data.productDomainId ?? null)) {
        return context.json({ error: "Insufficient scope" }, 403);
      }
    }

    // If the address changes, enforce global normalized uniqueness.
    if (parsed.data.address) {
      const normalized = normalizeMailboxAddress(parsed.data.address);
      const [duplicate] = await db
        .select({ id: mailboxes.id })
        .from(mailboxes)
        .where(and(eq(mailboxes.address, normalized), ne(mailboxes.id, id)))
        .limit(1);
      if (duplicate) return context.json({ error: "Mailbox address already exists" }, 409);
      parsed.data.address = normalized;
    }

    // If the parent changes, require the target Product/Domain to exist.
    if (parsed.data.productDomainId) {
      const [domain] = await db
        .select({ id: productDomains.id })
        .from(productDomains)
        .where(eq(productDomains.id, parsed.data.productDomainId))
        .limit(1);
      if (!domain) return context.json({ error: "Product/domain not found" }, 404);
    }

    const changes = parsed.data;
    const now = new Date();
    try {
      await db
        .update(mailboxes)
        .set({
          ...changes,
          ...(changes.color ? { color: normalizeColor(changes.color) } : {}),
          updatedAt: now,
        })
        .where(eq(mailboxes.id, id));
    } catch (error) {
      if (isMailboxAddressConflict(error)) {
        return context.json({ error: "Mailbox address already exists" }, 409);
      }
      throw error;
    }
    const action =
      changes.active === false ? "mailbox.disable" : changes.active === true ? "mailbox.enable" : "mailbox.update";
    await recordConfigAudit(db, {
      actor: context.get("actor"),
      action,
      productDomainId: changes.productDomainId ?? null,
      mailboxId: id,
      metadata: { changed: Object.keys(changes) },
    });
    return context.json({ id });
  });

  admin.delete("/mailboxes/:id", async (context) => {
    const db = drizzle(context.env.DB);
    const id = context.req.param("id");
    const [existing] = await db
      .select({ id: mailboxes.id, name: mailboxes.name, productDomainId: mailboxes.productDomainId })
      .from(mailboxes)
      .where(eq(mailboxes.id, id))
      .limit(1);
    if (!existing) return context.json({ error: "Mailbox not found" }, 404);
    // A bounded token may only delete a mailbox within its boundary. The
    // safe-deletion pre-checks (threads/operational rows) below remain intact.
    if (!canManageMailbox(context.get("auth"), existing)) {
      return context.json({ error: "Mailbox not found" }, 404);
    }

    const [threadCount] = await db
      .select({ count: sql<number>`count(*)` })
      .from(threads)
      .where(eq(threads.mailboxId, id));
    const [routeCount] = await db
      .select({ count: sql<number>`count(*)` })
      .from(messageRoutes)
      .where(eq(messageRoutes.mailboxId, id));
    const [outboundCount] = await db
      .select({ count: sql<number>`count(*)` })
      .from(outboundRoutes)
      .where(eq(outboundRoutes.mailboxId, id));
    const [objectCount] = await db
      .select({ count: sql<number>`count(*)` })
      .from(inboundObjects)
      .where(eq(inboundObjects.mailboxId, id));
    const operationalCount =
      (routeCount?.count ?? 0) + (outboundCount?.count ?? 0) + (objectCount?.count ?? 0);
    try {
      assertMailboxDeletable(threadCount?.count ?? 0, operationalCount);
    } catch (error) {
      if (error instanceof AdminConflict) return context.json({ error: error.message }, 409);
      throw error;
    }

    await recordConfigAudit(db, {
      actor: context.get("actor"),
      action: "mailbox.delete",
      mailboxId: id,
      productDomainId: existing.productDomainId ?? null,
      metadata: { name: existing.name },
    });
    await db.delete(mailboxes).where(eq(mailboxes.id, id));
    return context.json({ id });
  });

  /**
   * Read-only operator guidance for the per-sending-domain Email Sending
   * event-subscription checklist. It infers enabled sending domains from active
   * mailboxes whose owning Product/Domain is active with sending onboarded,
   * grouped by mailbox ADDRESS domain (not Product/Domain name). For each
   * domain it returns bounded mailbox info, the outbound-message count
   * (`outboundMessageCount`, one per accepted send/outbound route), the
   * received event-receipt count/latest receipt (`eventCount`/`lastEventAt`),
   * and a status: `no_outbound` | `awaiting_events` | `events_received`.
   *
   * An optional `productDomainId` query narrows the enabled mailboxes to that
   * exact Product/Domain in addition to the caller's token boundary, so a
   * selected Product/Domain is never mixed with another that shares the same
   * address domain. An unknown or out-of-boundary domain returns an empty
   * `domains` array rather than leaking other Product/Domains.
   *
   * It is guidance only: `manualSetup` is always true, the queue name and the
   * six event suffixes are exactly what ROADMAP/PRODUCT_PLAN require, and it
   * never claims verification/automation. Recipients and event bodies are never
   * exposed — only counts and timestamps. Token boundaries are preserved with
   * the same admin boundary helpers as the rest of the router.
   */
  admin.get("/operations-health", async (context) => {
    const auth = context.get("auth");
    if (
      auth.kind !== "access" &&
      (auth.boundary.productDomainId !== null || auth.boundary.mailboxId !== null)
    ) {
      return context.json({ error: "Workspace-wide operator scope required" }, 403);
    }

    const db = drizzle(context.env.DB);
    const now = new Date();
    const staleAfterSeconds = 15 * 60;
    const staleBefore = new Date(now.getTime() - staleAfterSeconds * 1000);
    const [sendRow] = await db
      .select({ count: sql<number>`count(*)` })
      .from(sendIntentProjection)
      .where(
        and(
          or(eq(sendIntentProjection.state, "submitting"), eq(sendIntentProjection.state, "uncertain")),
          lt(sendIntentProjection.updatedAt, staleBefore),
        ),
      );
    const [deliveryRow] = await db
      .select({ count: sql<number>`count(*)` })
      .from(deliveryEventReceipts)
      .where(
        and(
          ne(deliveryEventReceipts.processingState, "complete"),
          lt(deliveryEventReceipts.updatedAt, staleBefore),
        ),
      );
    const [repairRow] = await db
      .select({ count: sql<number>`count(*)` })
      .from(routeRepairRequests)
      .where(
        and(
          eq(routeRepairRequests.state, ROUTE_REPAIR_PENDING),
          lt(routeRepairRequests.updatedAt, staleBefore),
        ),
      );
    const [migrationRow] = await db
      .select({ count: sql<number>`count(*)` })
      .from(migrationJobs)
      .where(inArray(migrationJobs.status, ["pending", "running"]));
    const [reconciliationRow] = await db
      .select({ latest: sql<number | null>`max(${reconciliationCheckpoints.updatedAt})` })
      .from(reconciliationCheckpoints);

    const staleSendIntents = sendRow?.count ?? 0;
    const staleDeliveryEvents = deliveryRow?.count ?? 0;
    const staleRouteRepairs = repairRow?.count ?? 0;
    const pendingMigrationJobs = migrationRow?.count ?? 0;
    const lastReconciliationEpoch = reconciliationRow?.latest ?? null;
    const reconciliationCurrent =
      lastReconciliationEpoch !== null &&
      now.getTime() - lastReconciliationEpoch * 1000 <= 2 * staleAfterSeconds * 1000;
    const response: AdminOperationsHealthResponse = {
      checkedAt: now.toISOString(),
      staleAfterSeconds,
      staleSendIntents,
      staleDeliveryEvents,
      staleRouteRepairs,
      pendingMigrationJobs,
      lastReconciliationAt:
        lastReconciliationEpoch === null
          ? null
          : new Date(lastReconciliationEpoch * 1000).toISOString(),
      reconciliationCurrent,
      healthy:
        reconciliationCurrent &&
        staleSendIntents === 0 &&
        staleDeliveryEvents === 0 &&
        staleRouteRepairs === 0 &&
        pendingMigrationJobs === 0,
    };
    return context.json(response, response.healthy ? 200 : 503, {
      "Cache-Control": "no-store",
    });
  });

  admin.get("/delivery-readiness", async (context) => {
    const db = drizzle(context.env.DB);
    const auth = context.get("auth");
    const boundary = adminMailboxConditions(auth);
    const productDomainId = context.req.query("productDomainId");
    const enabledMailboxes = await db
      .select({
        id: mailboxes.id,
        address: mailboxes.address,
        name: mailboxes.name,
        active: mailboxes.active,
        productDomainId: mailboxes.productDomainId,
      })
      .from(mailboxes)
      .innerJoin(productDomains, eq(productDomains.id, mailboxes.productDomainId))
      .where(
        and(
          eq(mailboxes.active, true),
          eq(productDomains.active, true),
          eq(productDomains.sendingOnboarded, true),
          ...boundary,
          ...(productDomainId ? [eq(mailboxes.productDomainId, productDomainId)] : []),
        ),
      )
      .orderBy(mailboxes.address)
      .limit(500);

    const byDomain = new Map<string, DeliveryReadinessDomain>();
    for (const mailbox of enabledMailboxes) {
      const domain = mailboxAddressDomain(mailbox.address);
      const entry = byDomain.get(domain) ?? {
        domain,
        status: "no_outbound" as DeliveryReadinessStatus,
        mailboxes: [],
        outboundMessageCount: 0,
        eventCount: 0,
        lastEventAt: null as string | null,
      };
      entry.mailboxes.push({ id: mailbox.id, address: mailbox.address, name: mailbox.name });
      byDomain.set(domain, entry);
    }

    for (const entry of byDomain.values()) {
      const mailboxIds = entry.mailboxes.map((mailbox) => mailbox.id);
      let outboundMessageCount = 0;
      for (const ids of chunk(mailboxIds)) {
        const [row] = await db
          .select({ count: sql<number>`count(*)` })
          .from(outboundRoutes)
          .where(inArray(outboundRoutes.mailboxId, ids));
        outboundMessageCount += row?.count ?? 0;
      }
      let eventCount = 0;
      let lastEventEpoch: number | null = null;
      for (const ids of chunk(mailboxIds)) {
        const [row] = await db
          .select({
            count: sql<number>`count(*)`,
            latest: sql<number | null>`max(coalesce(${deliveryEventReceipts.eventTimestamp}, ${deliveryEventReceipts.updatedAt}))`,
          })
          .from(deliveryEventReceipts)
          .where(inArray(deliveryEventReceipts.mailboxId, ids));
        eventCount += row?.count ?? 0;
        const latest = row?.latest ?? null;
        if (latest !== null && (lastEventEpoch === null || latest > lastEventEpoch)) {
          lastEventEpoch = latest;
        }
      }
      entry.outboundMessageCount = outboundMessageCount;
      entry.eventCount = eventCount;
      entry.lastEventAt = lastEventEpoch === null ? null : new Date(lastEventEpoch * 1000).toISOString();
      entry.status = deriveDeliveryReadinessStatus({ outboundMessageCount, eventCount });
    }

    const domains = Array.from(byDomain.values()).sort((a, b) => a.domain.localeCompare(b.domain));
    return context.json({
      queueName: "email-hub-email-events",
      manualSetup: true,
      requiredEventTypes: DELIVERY_EVENT_SUFFIXES,
      domains,
    } satisfies AdminDeliveryReadinessResponse);
  });

  return admin;
}

/** Extracts a concise, single-field error message from a failed zod parse. */
function zodMessage(
  parsed: { success: false; error: z.ZodError },
): string {
  const first = parsed.error.issues[0];
  if (first) {
    const path = first.path.length ? `${first.path.join(".")}: ` : "";
    return `${path}${first.message}`;
  }
  return "Invalid request";
}

/** Maps the D1/SQLite unique-index race to the public 409 response. */
export function isMailboxAddressConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unique constraint failed:\s*mailboxes\.address/i.test(message);
}
