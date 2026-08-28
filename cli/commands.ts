import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { EmailHubClient } from "../src/lib/client";
import { promptApproval } from "./approval";
import { API_SCOPES, type ApiScope } from "../src/lib/token";

/**
 * Command implementations for the internal Email Hub CLI. Each command is thin:
 * parsing + output over the shared typed client. Business logic lives in the
 * Worker. `send` requires an interactive TTY `y` confirmation and never sends
 * automatically.
 */

export async function listProductDomains(client: EmailHubClient): Promise<void> {
  const domains = await client.listProductDomains();
  printTable(
    ["ID", "Name", "Color", "Mailboxes", "Unread"],
    domains.map((d) => [d.id, d.name, d.color, String(d.mailboxCount), String(d.unreadCount)]),
  );
}

export async function listMailboxes(
  client: EmailHubClient,
  flags: Record<string, string | undefined>,
): Promise<void> {
  const mailboxes = await client.listMailboxes({
    productDomainId: flags["--product-domain"],
    mailboxId: flags["--mailbox"],
  });
  printTable(
    ["ID", "Address", "Name", "Color", "Domain", "Unread"],
    mailboxes.map((m) => [
      m.id,
      m.address,
      m.name,
      m.color,
      m.productDomainId ?? "",
      String(m.unreadCount),
    ]),
  );
}

export async function listThreads(
  client: EmailHubClient,
  flags: Record<string, string | undefined>,
): Promise<void> {
  const response = await client.listThreads({
    mailbox: flags["--mailbox"],
    productDomain: flags["--product-domain"],
    cursor: flags["--cursor"],
    limit: parseIntFlag(flags["--limit"], 50),
  });
  printTable(
    ["ID", "Mailbox", "Subject", "Participant", "Unread", "Messages", "Updated"],
    response.threads.map((t) => [
      t.id,
      t.mailboxName,
      t.subject,
      t.participantAddress,
      t.unread ? "unread" : "read",
      String(t.messageCount),
      t.updatedAt,
    ]),
  );
  if (response.nextCursor) console.log(`(more: nextCursor=${response.nextCursor})`);
}

export async function exportBackup(
  client: EmailHubClient,
  outputPath: string,
): Promise<void> {
  // Exclusive create prevents accidentally overwriting the only known export.
  const file = await open(outputPath, "wx", 0o600);
  let records = 0;
  const writeRecord = async (record: unknown) => {
    await file.write(`${JSON.stringify(record)}\n`);
    records += 1;
  };

  try {
    await writeRecord({
      type: "manifest",
      format: "email-hub-export-v1",
      exportedAt: new Date().toISOString(),
      order: "thread pages are newest to oldest; only attempts with thread-end are complete",
    });
    await writeRecord({ type: "product-domains", items: await client.listProductDomains() });
    await writeRecord({ type: "mailboxes", items: await client.listMailboxes() });

    const threadIds = new Set<string>();
    for (const view of ["inbox", "resolved"] as const) {
      let cursor: string | undefined;
      do {
        const page = await client.listThreads({ view, cursor, limit: 50 });
        for (const thread of page.threads) threadIds.add(thread.id);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
    }

    for (const threadId of threadIds) {
      let completed = false;
      for (let attempt = 1; attempt <= 2 && !completed; attempt++) {
        let beforeSeq: number | undefined;
        let expectedRevision: number | null = null;
        const attemptId = randomUUID();
        await writeRecord({ type: "thread-begin", threadId, attemptId, attempt });
        do {
          const page = await client.getThread(threadId, { beforeSeq, limit: 100 });
          expectedRevision ??= page.contentRevision;
          if (page.contentRevision !== expectedRevision) break;
          await writeRecord({ type: "thread-page", threadId, attemptId, page });
          beforeSeq = page.nextBeforeSeq ?? undefined;
        } while (beforeSeq !== undefined);

        if (beforeSeq === undefined) {
          const confirmation = await client.getThread(threadId, { limit: 1 });
          if (confirmation.contentRevision !== expectedRevision) {
            await writeRecord({ type: "thread-invalidated", threadId, attemptId });
            continue;
          }
          const deliveries = await client.getThreadDeliveries(threadId);
          await writeRecord({ type: "thread-deliveries", threadId, attemptId, value: deliveries });
          await writeRecord({
            type: "thread-end",
            threadId,
            attemptId,
            contentRevision: expectedRevision,
          });
          completed = true;
        } else {
          await writeRecord({ type: "thread-invalidated", threadId, attemptId });
        }
      }
      if (!completed) throw new Error(`Thread ${threadId} changed during both export attempts`);
    }

    await file.sync();
    console.log(`Wrote ${threadIds.size} threads (${records} records) to ${outputPath}`);
  } finally {
    await file.close();
  }
}

export async function showThread(client: EmailHubClient, threadId: string): Promise<void> {
  const thread = await client.getThread(threadId);
  console.log(`Thread     : ${thread.subject}`);
  console.log(`Mailbox    : ${thread.mailboxAddress} (${thread.mailboxName})`);
  console.log(`Participant: ${thread.participantAddress}${thread.participantName ? ` (${thread.participantName})` : ""}`);
  console.log(`Content rev: ${thread.contentRevision}`);
  console.log(`State rev  : ${thread.stateRevision}`);
  console.log(`Messages   : ${thread.messageCount}`);
  console.log("");
  for (const message of thread.messages) {
    const direction = message.direction === "inbound" ? "IN " : "OUT";
    console.log(`[${direction}] ${message.subject} (${message.occurredAt})`);
    console.log(`  From: ${message.fromAddress}`);
    console.log(`  To  : ${message.toAddress}`);
    if (message.textBody) console.log(`  ${message.textBody.split("\n")[0]}`);
  }
}

export async function search(
  client: EmailHubClient,
  flags: Record<string, string | undefined>,
): Promise<void> {
  const response = await client.searchThreads({
    q: flags["--q"] ?? "",
    mailbox: flags["--mailbox"],
    productDomain: flags["--product-domain"],
    limit: parseIntFlag(flags["--limit"], 20),
  });
  printTable(
    ["Thread", "Mailbox", "Subject", "Snippet", "Updated"],
    response.results.map((r) => [
      r.threadId,
      r.mailboxName,
      r.subject,
      r.snippet,
      r.updatedAt,
    ]),
  );
  if (response.nextCursor) console.log(`(more: nextCursor=${response.nextCursor})`);
}

export async function markRead(
  client: EmailHubClient,
  threadId: string,
  read: boolean,
): Promise<void> {
  const result = await client.markRead(threadId, read);
  console.log(
    `Marked thread ${threadId} ${read ? "read" : "unread"} (stateRevision=${result.stateRevision})`,
  );
}

export async function draft(client: EmailHubClient, threadId: string, basedOn: number): Promise<void> {
  const result = await client.createDraft(threadId, basedOn);
  console.log(`Draft (based on content revision ${result.basedOnContentRevision}):`);
  console.log("------------------------------------------------");
  console.log(result.draft);
  console.log("------------------------------------------------");
  console.log("Draft is ephemeral and unsent. Review and use `send` with approval.");
}

export interface SendCommandArgs {
  threadId: string;
  body: string;
  basedOn: number;
  latestMessageId?: string | null;
  readInput?: () => Promise<string>;
  write?: (text: string) => void;
}

/**
 * Approve-and-send. Displays the exact outbound payload, requires an
 * interactive TTY `y`, and submits with a fresh `crypto.randomUUID`
 * idempotency key. There is no `--yes`/non-interactive path.
 */
export async function sendCommand(
  client: EmailHubClient,
  args: SendCommandArgs,
): Promise<void> {
  if (!args.body || !args.body.trim()) {
    throw new Error("body must not be empty");
  }
  const approved = await promptApproval(client, args.threadId, args.readInput, args.write);
  if (!approved) {
    throw new ApprovalDeclined();
  }
  const idempotencyKey = randomUUID();
  const result = await client.sendReply(args.threadId, {
    body: args.body,
    idempotencyKey,
    basedOnContentRevision: args.basedOn,
    latestMessageId: args.latestMessageId ?? null,
  });
  console.log(`Accepted: messageId=${result.messageId} providerMessageId=${result.providerMessageId}`);
}

export async function listTokens(client: EmailHubClient): Promise<void> {
  const tokens = await client.listTokens();
  printTable(
    ["ID", "Name", "Actor", "Scopes", "Domain", "Mailbox", "Status", "Expires"],
    tokens.map((t) => [
      t.id,
      t.name,
      t.actorEmail,
      t.scopes.join(","),
      t.productDomainId ?? "",
      t.mailboxId ?? "",
      t.status,
      t.expiresAt ?? "",
    ]),
  );
}

export async function createToken(
  client: EmailHubClient,
  flags: Record<string, string | undefined>,
): Promise<void> {
  const name = flags["--name"];
  if (!name) throw new Error("--name is required");
  const scopes = parseScopes(flags["--scopes"]);
  if (scopes.length === 0) {
    throw new Error(
      `--scopes is required (comma-separated: ${API_SCOPES.join(", ")})`,
    );
  }
  const result = await client.createToken({
    name,
    scopes,
    productDomainId: flags["--product-domain"] ?? null,
    mailboxId: flags["--mailbox"] ?? null,
    expiresAt: flags["--expires-at"] ? Number(flags["--expires-at"]) : null,
  });
  console.log("Token created. The secret below is shown ONLY ONCE:");
  console.log("----------------------------------------------------");
  console.log(result.secret);
  console.log("----------------------------------------------------");
  console.log(`id=${result.id} scopes=${result.scopes.join(",")}`);
}

export async function revokeToken(client: EmailHubClient, id: string): Promise<void> {
  const result = await client.revokeToken(id);
  console.log(`Revoked token ${result.id}`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export class ApprovalDeclined extends Error {
  constructor() {
    super("Send aborted: approval declined");
    this.name = "ApprovalDeclined";
  }
}

function parseIntFlag(value: string | undefined, fallback: number): number | undefined {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseScopes(value: string | undefined): ApiScope[] {
  if (!value) return [];
  const known = new Set<ApiScope>(API_SCOPES);
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is ApiScope => known.has(s as ApiScope));
}

function printTable(headers: string[], rows: string[][]): void {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => (row[i] ?? "").length)),
  );
  const pad = (s: string, w: number) => s.padEnd(w);
  console.log(headers.map((h, i) => pad(h, widths[i])).join("  "));
  for (const row of rows) {
    console.log(row.map((cell, i) => pad(cell, widths[i])).join("  "));
  }
}