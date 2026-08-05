import { Agent } from "agents";
import type { AgentEmail } from "agents/email";
import { generateText } from "ai";
import { and, desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import PostalMime from "postal-mime";
import { createWorkersAI } from "workers-ai-provider";

import { mailboxes, messages, threads } from "./db/schema";
import { cleanPreview, normalizeSubject, sha256 } from "./email-utils";

interface ReplyRequest {
  threadId: string;
  text: string;
  idempotencyKey: string;
}

export class EmailAgent extends Agent<Env> {
  async onEmail(email: AgentEmail): Promise<void> {
    const db = drizzle(this.env.DB);
    const [mailbox] = await db
      .select()
      .from(mailboxes)
      .where(and(eq(mailboxes.id, this.name.toLowerCase()), eq(mailboxes.active, true)))
      .limit(1);

    if (!mailbox) {
      email.setReject("Unknown mailbox");
      return;
    }

    const raw = await email.getRaw();
    const parsed = await PostalMime.parse(raw);
    const providerMessageId = parsed.messageId?.trim() || null;
    const dedupeKey = providerMessageId ? `message-id:${providerMessageId}` : `sha256:${await sha256(raw)}`;

    const [duplicate] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.mailboxId, mailbox.id), eq(messages.dedupeKey, dedupeKey)))
      .limit(1);
    if (duplicate) return;

    const inReplyTo = parsed.inReplyTo?.trim() || null;
    let threadId: string | undefined;
    if (inReplyTo) {
      const [parent] = await db
        .select({ threadId: messages.threadId })
        .from(messages)
        .where(and(eq(messages.providerMessageId, inReplyTo), eq(messages.mailboxId, mailbox.id)))
        .limit(1);
      threadId = parent?.threadId;
    }

    const now = new Date();
    const messageId = crypto.randomUUID();
    const subject = normalizeSubject(parsed.subject || "No subject");
    const textBody = (parsed.text?.trim() || "This message has no plain-text body.").slice(0, 200_000);
    const participantAddress = parsed.from?.address || email.from;
    const participantName = parsed.from?.name || null;
    const resolvedThreadId = threadId || crypto.randomUUID();
    const objectKey = `mailboxes/${mailbox.id}/messages/${messageId}.eml`;

    await this.env.MAIL_OBJECTS.put(objectKey, raw, {
      httpMetadata: { contentType: "message/rfc822" },
      customMetadata: { mailboxId: mailbox.id, messageId },
    });

    if (!threadId) {
      await db.insert(threads).values({
        id: resolvedThreadId,
        mailboxId: mailbox.id,
        subject,
        participantName,
        participantAddress,
        preview: cleanPreview(textBody),
        unread: true,
        messageCount: 1,
        updatedAt: now,
        createdAt: now,
      });
    }

    await db.insert(messages).values({
      id: messageId,
      threadId: resolvedThreadId,
      mailboxId: mailbox.id,
      direction: "inbound",
      fromAddress: participantAddress,
      toAddress: mailbox.address,
      subject: parsed.subject || subject,
      textBody,
      providerMessageId,
      inReplyTo,
      dedupeKey,
      objectKey,
      status: "received",
      occurredAt: now,
    });

    if (threadId) {
      const [current] = await db
        .select({ count: threads.messageCount })
        .from(threads)
        .where(eq(threads.id, threadId))
        .limit(1);
      await db
        .update(threads)
        .set({
          preview: cleanPreview(textBody),
          unread: true,
          messageCount: (current?.count ?? 0) + 1,
          updatedAt: now,
        })
        .where(eq(threads.id, threadId));
    }
  }

  async createDraft(threadId: string): Promise<string> {
    const db = drizzle(this.env.DB);
    const [thread] = await db
      .select()
      .from(threads)
      .where(and(eq(threads.id, threadId), eq(threads.mailboxId, this.name.toLowerCase())))
      .limit(1);
    if (!thread) throw new Error("Thread not found");

    const conversation = await db
      .select({ direction: messages.direction, text: messages.textBody })
      .from(messages)
      .where(eq(messages.threadId, threadId))
      .orderBy(messages.occurredAt);

    const transcript = conversation
      .map((message) => `${message.direction === "inbound" ? "Customer" : "Team"}: ${message.text}`)
      .join("\n\n");
    const workersAI = createWorkersAI({ binding: this.env.AI });
    const result = await generateText({
      model: workersAI(this.env.AI_MODEL),
      system: "Draft a concise, helpful email reply. Do not invent facts or promise actions. Return only the reply body.",
      prompt: transcript,
      maxOutputTokens: 400,
      temperature: 0.3,
    });
    if (!result.text) throw new Error("The model did not return a draft");
    return result.text.trim();
  }

  async sendReply(input: ReplyRequest): Promise<{ messageId: string }> {
    if (String(this.env.SEND_ENABLED) !== "true") throw new Error("Email sending is disabled");

    const db = drizzle(this.env.DB);
    const [thread] = await db
      .select({
        id: threads.id,
        subject: threads.subject,
        participantAddress: threads.participantAddress,
        mailboxId: threads.mailboxId,
        mailboxAddress: mailboxes.address,
        mailboxName: mailboxes.name,
        messageCount: threads.messageCount,
      })
      .from(threads)
      .innerJoin(mailboxes, eq(mailboxes.id, threads.mailboxId))
      .where(and(eq(threads.id, input.threadId), eq(threads.mailboxId, this.name.toLowerCase())))
      .limit(1);
    if (!thread) throw new Error("Thread not found");

    const dedupeKey = `outbound:${input.idempotencyKey}`;
    const [existing] = await db
      .select({ id: messages.id, providerMessageId: messages.providerMessageId, status: messages.status })
      .from(messages)
      .where(and(eq(messages.mailboxId, thread.mailboxId), eq(messages.dedupeKey, dedupeKey)))
      .limit(1);
    if (existing?.providerMessageId) return { messageId: existing.providerMessageId };
    if (existing?.status === "pending") throw new Error("This reply is already being processed");

    const [latest] = await db
      .select({ providerMessageId: messages.providerMessageId })
      .from(messages)
      .where(eq(messages.threadId, thread.id))
      .orderBy(desc(messages.occurredAt))
      .limit(1);
    const id = existing?.id || crypto.randomUUID();
    const now = new Date();

    if (existing) {
      await db
        .update(messages)
        .set({ textBody: input.text, status: "pending", occurredAt: now })
        .where(eq(messages.id, existing.id));
    } else {
      await db.insert(messages).values({
        id,
        threadId: thread.id,
        mailboxId: thread.mailboxId,
        direction: "outbound",
        fromAddress: thread.mailboxAddress,
        toAddress: thread.participantAddress,
        subject: `Re: ${thread.subject}`,
        textBody: input.text,
        inReplyTo: latest?.providerMessageId || null,
        dedupeKey,
        status: "pending",
        occurredAt: now,
      });
    }

    try {
      const sent = await this.sendEmail({
        binding: this.env.EMAIL,
        to: thread.participantAddress,
        from: { email: thread.mailboxAddress, name: thread.mailboxName },
        replyTo: thread.mailboxAddress,
        subject: `Re: ${thread.subject}`,
        text: input.text,
        inReplyTo: latest?.providerMessageId || undefined,
        secret: this.env.EMAIL_SECRET,
      });
      await db.update(messages).set({ status: "sent", providerMessageId: sent.messageId }).where(eq(messages.id, id));
      await db
        .update(threads)
        .set({
          preview: cleanPreview(input.text),
          unread: false,
          messageCount: thread.messageCount + 1,
          updatedAt: now,
        })
        .where(eq(threads.id, thread.id));
      return { messageId: sent.messageId };
    } catch (error) {
      await db.update(messages).set({ status: "failed" }).where(eq(messages.id, id));
      throw error;
    }
  }
}
