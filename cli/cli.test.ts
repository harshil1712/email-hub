import { describe, expect, it, vi } from "vitest";

import { EmailHubClient } from "../src/lib/client";
import { ApprovalDeclined, sendCommand } from "./commands";

/** Builds a minimal stub client that satisfies the methods `sendCommand` needs. */
function stubClient(overrides: Record<string, unknown> = {}): EmailHubClient {
  return {
    getThread: overrides.getThread ??
      (async () => ({
        id: "t1",
        mailboxId: "support",
        mailboxName: "Atlas Support",
        mailboxColor: "#ef6c35",
        mailboxAddress: "support@example.com",
        subject: "Webhook retries",
        participantName: null,
        participantAddress: "maya@northwind.dev",
        preview: "",
        unread: true,
        messageCount: 2,
        updatedAt: "2026-01-01T00:00:00.000Z",
        contentRevision: 3,
        stateRevision: 0,
        messages: [
          {
            id: "m1",
            direction: "inbound",
            fromAddress: "maya@northwind.dev",
            toAddress: "support@example.com",
            subject: "Webhook retries",
            textBody: "hi",
            status: "received",
            occurredAt: "2026-01-01T00:00:00.000Z",
            attachments: [],
            htmlKind: null,
          },
        ],
      })),
    sendReply: overrides.sendReply ??
      (async () => ({
        status: "accepted",
        messageId: "m2",
        providerMessageId: "p2",
        contentRevision: 4,
      })),
  } as unknown as EmailHubClient;
}

describe("sendCommand", () => {
  it("sends with an explicit `y` and a crypto.randomUUID idempotency key", async () => {
    let sentKey: string | undefined;
    const client = stubClient({
      sendReply: async (_threadId: string, input: { idempotencyKey: string }) => {
        sentKey = input.idempotencyKey;
        return { status: "accepted", messageId: "m2", providerMessageId: "p2", contentRevision: 4 };
      },
    });

    await sendCommand(client, {
      threadId: "t1",
      body: "hello",
      basedOn: 3,
      readInput: async () => "y\n",
      write: () => {},
    });

    expect(sentKey).toBeDefined();
    // crypto.randomUUID format.
    expect(sentKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  it("aborts (does not send) when the operator declines with `n`", async () => {
    const sendReply = vi.fn(async () => ({
      status: "accepted",
      messageId: "m2",
      providerMessageId: "p2",
      contentRevision: 4,
    }));
    const client = stubClient({ sendReply });

    await expect(
      sendCommand(client, {
        threadId: "t1",
        body: "hello",
        basedOn: 3,
        readInput: async () => "n\n",
      write: () => {},
      }),
    ).rejects.toBeInstanceOf(ApprovalDeclined);
    expect(sendReply).not.toHaveBeenCalled();
  });

  it("aborts on any non-y input, including empty or partial", async () => {
    const sendReply = vi.fn(async () => ({
      status: "accepted",
      messageId: "m2",
      providerMessageId: "p2",
      contentRevision: 4,
    }));
    const client = stubClient({ sendReply });

    for (const input of ["\n", "maybe\n", "nope\n", ""]) {
      await expect(
        sendCommand(client, {
          threadId: "t1",
          body: "hello",
          basedOn: 3,
          readInput: async () => input,
          write: () => {},
        }),
      ).rejects.toBeInstanceOf(ApprovalDeclined);
    }
    expect(sendReply).not.toHaveBeenCalled();
  });

  it("accepts y/yes case-insensitively", async () => {
    const sendReply = vi.fn(async () => ({
      status: "accepted",
      messageId: "m2",
      providerMessageId: "p2",
      contentRevision: 4,
    }));
    const client = stubClient({ sendReply });
    for (const input of ["y\n", "Y\n", "yes\n", "YES\n"]) {
      await sendCommand(client, {
        threadId: "t1",
        body: "hello",
        basedOn: 3,
        readInput: async () => input,
          write: () => {},
      });
    }
    expect(sendReply).toHaveBeenCalledTimes(4);
  });

  it("rejects an empty body before prompting", async () => {
    const client = stubClient();
    await expect(
      sendCommand(client, { threadId: "t1", body: "   ", basedOn: 3, readInput: async () => "y\n", write: () => {} }),
    ).rejects.toThrow(/body must not be empty/);
  });
});