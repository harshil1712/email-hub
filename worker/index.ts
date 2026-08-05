import { getAgentByName, routeAgentEmail } from "agents";
import { createAddressBasedEmailResolver, createSecureReplyEmailResolver } from "agents/email";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { z } from "zod";

import type { DraftResponse, MailboxSummary, ThreadDetail, ThreadSummary } from "../src/lib/api";
import { mailboxes, messages, threads } from "./db/schema";
import { EmailAgent } from "./email-agent";

export { EmailAgent };

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (context) => context.json({ ok: true }));

app.get("/api/mailboxes", async (context) => {
  const db = drizzle(context.env.DB);
  const rows = await db
    .select({
      id: mailboxes.id,
      address: mailboxes.address,
      name: mailboxes.name,
      color: mailboxes.color,
      unreadCount: sql<number>`coalesce(sum(case when ${threads.unread} = 1 then 1 else 0 end), 0)`,
    })
    .from(mailboxes)
    .leftJoin(threads, eq(threads.mailboxId, mailboxes.id))
    .where(eq(mailboxes.active, true))
    .groupBy(mailboxes.id)
    .orderBy(mailboxes.name);
  return context.json(rows satisfies MailboxSummary[]);
});

app.get("/api/threads", async (context) => {
  const db = drizzle(context.env.DB);
  const mailboxId = context.req.query("mailbox");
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
      updatedAt: threads.updatedAt,
    })
    .from(threads)
    .innerJoin(mailboxes, eq(mailboxes.id, threads.mailboxId))
    .where(mailboxId ? eq(threads.mailboxId, mailboxId) : undefined)
    .orderBy(desc(threads.updatedAt));
  const rows = await query;
  const response: ThreadSummary[] = rows.map((row) => ({
    ...row,
    updatedAt: row.updatedAt.toISOString(),
  }));
  return context.json(response);
});

app.get("/api/threads/:threadId", async (context) => {
  const db = drizzle(context.env.DB);
  const threadId = context.req.param("threadId");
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
      updatedAt: threads.updatedAt,
    })
    .from(threads)
    .innerJoin(mailboxes, eq(mailboxes.id, threads.mailboxId))
    .where(eq(threads.id, threadId))
    .limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);

  const threadMessages = await db
    .select({
      id: messages.id,
      direction: messages.direction,
      fromAddress: messages.fromAddress,
      toAddress: messages.toAddress,
      subject: messages.subject,
      textBody: messages.textBody,
      status: messages.status,
      occurredAt: messages.occurredAt,
    })
    .from(messages)
    .where(eq(messages.threadId, threadId))
    .orderBy(asc(messages.occurredAt));

  if (thread.unread) {
    await db.update(threads).set({ unread: false }).where(eq(threads.id, threadId));
  }

  const response: ThreadDetail = {
    ...thread,
    unread: false,
    updatedAt: thread.updatedAt.toISOString(),
    messages: threadMessages.map((message) => ({
      ...message,
      occurredAt: message.occurredAt.toISOString(),
    })),
  };
  return context.json(response);
});

app.post("/api/threads/:threadId/draft", async (context) => {
  const db = drizzle(context.env.DB);
  const threadId = context.req.param("threadId");
  const [thread] = await db.select({ mailboxId: threads.mailboxId }).from(threads).where(eq(threads.id, threadId)).limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);

  const agent = await getAgentByName<Env, EmailAgent>(context.env.EmailAgent, thread.mailboxId);
  try {
    const response: DraftResponse = { draft: await agent.createDraft(threadId) };
    return context.json(response);
  } catch (error) {
    console.error("Draft generation failed", { threadId, error });
    return context.json({ error: "Unable to generate a draft" }, 502);
  }
});

const replySchema = z.object({
  text: z.string().trim().min(1).max(20_000),
  idempotencyKey: z.string().min(8).max(100),
});

app.post("/api/threads/:threadId/reply", async (context) => {
  const parsed = replySchema.safeParse(await context.req.json().catch(() => null));
  if (!parsed.success) return context.json({ error: "Invalid reply" }, 400);

  const db = drizzle(context.env.DB);
  const threadId = context.req.param("threadId");
  const [thread] = await db.select({ mailboxId: threads.mailboxId }).from(threads).where(eq(threads.id, threadId)).limit(1);
  if (!thread) return context.json({ error: "Thread not found" }, 404);

  const agent = await getAgentByName<Env, EmailAgent>(context.env.EmailAgent, thread.mailboxId);
  try {
    return context.json(await agent.sendReply({ threadId, ...parsed.data }));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to send reply";
    if (message === "Email sending is disabled") return context.json({ error: message }, 403);
    if (message === "This reply is already being processed") return context.json({ error: message }, 409);
    console.error("Reply failed", { threadId, error });
    return context.json({ error: "Unable to send reply" }, 500);
  }
});

app.notFound((context) => context.json({ error: "Not found" }, 404));

export default {
  async fetch(request, env, ctx): Promise<Response> {
    return app.fetch(request, env, ctx);
  },

  async email(message, env): Promise<void> {
    const secureReply = createSecureReplyEmailResolver(env.EMAIL_SECRET);
    const addressBased = createAddressBasedEmailResolver("EmailAgent");
    await routeAgentEmail(message, env, {
      resolver: async (email, resolverEnv) =>
        (await secureReply(email, resolverEnv)) ?? (await addressBased(email, resolverEnv)),
      onNoRoute(email) {
        email.setReject("Unknown recipient");
      },
    });
  },
} satisfies ExportedHandler<Env>;
