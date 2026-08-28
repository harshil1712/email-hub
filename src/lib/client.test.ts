import { describe, expect, it } from "vitest";

import { EmailHubClient, EmailHubError } from "./client";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Records requests and returns canned responses in order. */
function mockFetch(handler: (url: string, init: RequestInit) => Response): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init ?? {});
  }) as unknown as typeof fetch;
}

describe("EmailHubClient", () => {
  it("rejects a non-absolute baseUrl", () => {
    expect(() => new EmailHubClient({ baseUrl: "not-a-url" })).toThrow(EmailHubError);
  });

  it("builds a correct URL, query string, and bearer header", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com/",
      token: "eh_secret",
      fetch: mockFetch((url, init) => {
        calls.push({ url, init });
        return jsonResponse(200, { threads: [{ id: "thread-1" }], nextCursor: "cursor-2" });
      }),
    });

    const page = await client.listThreads({ mailbox: "support", productDomain: "support", cursor: "cursor-1", limit: 5 });
    expect(calls[0].url).toContain("/api/threads?");
    expect(calls[0].url).toContain("mailbox=support");
    expect(calls[0].url).toContain("productDomain=support");
    expect(calls[0].url).toContain("cursor=cursor-1");
    expect(calls[0].url).toContain("limit=5");
    expect(page.nextCursor).toBe("cursor-2");
    expect(calls[0].init.headers).toMatchObject({ Authorization: "Bearer eh_secret" });
  });

  it("passes the view parameter on listThreads", async () => {
    let capturedUrl = "";
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch((url) => {
        capturedUrl = url;
        return jsonResponse(200, { threads: [], nextCursor: null });
      }),
    });
    await client.listThreads({ view: "sent" });
    expect(capturedUrl).toContain("view=sent");
  });

  it("reads scoped thread counts", async () => {
    let capturedUrl = "";
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch((url) => {
        capturedUrl = url;
        return jsonResponse(200, { inbox: 3, sent: 2, resolved: 1 });
      }),
    });
    const result = await client.getThreadCounts({ mailbox: "support" });
    expect(capturedUrl).toBe("https://hub.example.com/api/threads/counts?mailbox=support");
    expect(result).toEqual({ inbox: 3, sent: 2, resolved: 1 });
  });

  it("resolves a thread with a state revision guard", async () => {
    let captured: RequestInit | undefined;
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch((_url, init) => {
        captured = init;
        return jsonResponse(200, { threadId: "t1", status: "resolved", stateRevision: 6, contentRevision: 2, projectionSequence: 9 });
      }),
    });
    const result = await client.resolveThread("t1", 5);
    expect(result.status).toBe("resolved");
    expect(result.stateRevision).toBe(6);
    expect(JSON.parse(String(captured?.body))).toEqual({ stateRevision: 5 });
  });

  it("reopens a thread with a state revision guard", async () => {
    let captured: RequestInit | undefined;
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch((_url, init) => {
        captured = init;
        return jsonResponse(200, { threadId: "t1", status: "active", stateRevision: 7, contentRevision: 2, projectionSequence: 10 });
      }),
    });
    const result = await client.reopenThread("t1", 6);
    expect(result.status).toBe("active");
    expect(result.stateRevision).toBe(7);
    expect(JSON.parse(String(captured?.body))).toEqual({ stateRevision: 6 });
  });

  it("passes the view parameter on searchThreads", async () => {
    let capturedUrl = "";
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch((url) => {
        capturedUrl = url;
        return jsonResponse(200, { results: [], fullBodyAvailable: false, nextCursor: null });
      }),
    });
    await client.searchThreads({ q: "refund", view: "resolved" });
    expect(capturedUrl).toContain("view=resolved");
  });

  it("omits null/undefined/empty query params", async () => {
    let url = "";
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch((u) => {
        url = u;
        return jsonResponse(200, []);
      }),
    });
    await client.searchThreads({ q: "", cursor: undefined, mailbox: undefined });
    expect(url).toBe("https://hub.example.com/api/search");
  });

  it("maps a 403 response to EmailHubError with code forbidden", async () => {
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch(() => jsonResponse(403, { error: "Insufficient scope" })),
    });
    const error = await client.listThreads().catch((e) => e);
    expect(error).toBeInstanceOf(EmailHubError);
    expect((error as EmailHubError).status).toBe(403);
    expect((error as EmailHubError).code).toBe("forbidden");
    expect((error as EmailHubError).message).toBe("Insufficient scope");
  });

  it("maps a 409 conflict (stale send) to code conflict", async () => {
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch(() => jsonResponse(409, { error: "The conversation changed; reload and try again" })),
    });
    const error = await client
      .sendReply("t1", { body: "hi", idempotencyKey: "key-123", basedOnContentRevision: 1 })
      .catch((e) => e);
    expect((error as EmailHubError).code).toBe("conflict");
  });

  it("sends a JSON body with the bearer token for send", async () => {
    let captured: RequestInit | undefined;
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      token: "eh_secret",
      fetch: mockFetch((_u, init) => {
        captured = init;
        return jsonResponse(200, {
          status: "accepted",
          messageId: "m1",
          providerMessageId: "p1",
          contentRevision: 2,
        });
      }),
    });
    const result = await client.sendReply("t1", {
      body: "reply body",
      idempotencyKey: "key-123",
      basedOnContentRevision: 1,
    });
    expect(result.status).toBe("accepted");
    expect(captured?.method).toBe("POST");
    expect(captured?.headers).toMatchObject({
      Authorization: "Bearer eh_secret",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(captured?.body))).toMatchObject({ idempotencyKey: "key-123" });
  });

  it("composes a new thread through the approval-scoped endpoint", async () => {
    let capturedUrl = "";
    let captured: RequestInit | undefined;
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch((url, init) => {
        capturedUrl = url;
        captured = init;
        return jsonResponse(201, {
          threadId: "91ec2306-0d6b-4d71-bfa4-95aeb856205a",
          status: "accepted",
          messageId: "m1",
          providerMessageId: "p1",
          contentRevision: 1,
        });
      }),
    });
    const result = await client.compose({
      mailboxId: "support",
      to: "casey@example.net",
      subject: "Account question",
      body: "Hello Casey",
      idempotencyKey: "91ec2306-0d6b-4d71-bfa4-95aeb856205a",
    });
    expect(capturedUrl).toBe("https://hub.example.com/api/compose");
    expect(captured?.method).toBe("POST");
    expect(JSON.parse(String(captured?.body))).toMatchObject({ to: "casey@example.net" });
    expect(result.threadId).toBe("91ec2306-0d6b-4d71-bfa4-95aeb856205a");
  });

  it("throws EmailHubError on a network failure", async () => {
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch(() => {
        throw new Error("boom");
      }),
    });
    const error = await client.listProductDomains().catch((e) => e);
    expect(error).toBeInstanceOf(EmailHubError);
    expect((error as EmailHubError).status).toBe(0);
  });

  it("creates a token and returns the one-time secret", async () => {
    let captured: RequestInit | undefined;
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      token: "eh_secret",
      fetch: mockFetch((_u, init) => {
        captured = init;
        return jsonResponse(201, {
          id: "tok-1",
          secret: "eh_abc",
          name: "ci",
          scopes: ["threads:read"],
          productDomainId: null,
          mailboxId: null,
          expiresAt: "2026-01-01T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
        });
      }),
    });
    const result = await client.createToken({ name: "ci", scopes: ["threads:read"] });
    expect(result.secret).toBe("eh_abc");
    expect(JSON.parse(String(captured?.body))).toMatchObject({ name: "ci" });
  });

  it("reads thread deliveries without sending an includeBcc query", async () => {
    let capturedUrl = "";
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch((url) => {
        capturedUrl = url;
        return jsonResponse(200, {
          threadId: "t1",
          mailboxId: "mb-1",
          messages: [
            {
              messageId: "m1",
              threadSeq: 2,
              providerMessageId: "p1",
              occurredAt: "2026-01-01T00:00:00.000Z",
              awaitingEvents: false,
              recipients: [
                {
                  recipientType: "to",
                  address: "casey@example.net",
                  displayName: "Casey",
                  state: "delivered",
                  terminal: true,
                  providerEventId: "evt-9",
                  eventTimestamp: "2026-01-01T00:00:01.000Z",
                },
              ],
            },
          ],
        });
      }),
    });
    const result = await client.getThreadDeliveries("t1");
    expect(capturedUrl).toBe("https://hub.example.com/api/threads/t1/deliveries");
    expect(capturedUrl).not.toContain("includeBcc");
    expect(result.messages[0].recipients[0].state).toBe("delivered");
    expect(result.messages[0].awaitingEvents).toBe(false);
  });

  it("reads delivery readiness with the fixed guidance fields", async () => {
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch(() =>
        jsonResponse(200, {
          queueName: "email-hub-email-events",
          manualSetup: true,
          requiredEventTypes: ["message.delivered", "message.deferred", "message.bounced", "message.failed", "message.rejected", "message.complained"],
          domains: [
            {
              domain: "example.com",
              status: "awaiting_events",
              mailboxes: [{ id: "mb-1", address: "support@example.com", name: "Support" }],
              outboundMessageCount: 3,
              eventCount: 0,
              lastEventAt: null,
            },
          ],
        }),
      ),
    });
    const result = await client.getDeliveryReadiness();
    expect(result.queueName).toBe("email-hub-email-events");
    expect(result.manualSetup).toBe(true);
    expect(result.requiredEventTypes).toHaveLength(6);
    expect(result.domains[0].status).toBe("awaiting_events");
  });

  it("sends an optional productDomainId filter on delivery readiness", async () => {
    let capturedUrl = "";
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch((url) => {
        capturedUrl = url;
        return jsonResponse(200, { queueName: "email-hub-email-events", manualSetup: true, requiredEventTypes: [], domains: [] });
      }),
    });
    await client.getDeliveryReadiness({ productDomainId: "pd-a" });
    expect(capturedUrl).toContain("/api/admin/delivery-readiness?");
    expect(capturedUrl).toContain("productDomainId=pd-a");
  });

  it("uploads a thread attachment as FormData and returns a typed handle", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      token: "eh_secret",
      fetch: mockFetch((url, init) => {
        capturedUrl = url;
        capturedInit = init;
        return jsonResponse(201, {
          objectKey: "mailboxes/mb-1/outbound-attachments/abc/0",
          filename: "notes.txt",
          mimeType: "text/plain",
          size: 5,
          checksum: "a".repeat(64),
          disposition: "attachment",
        });
      }),
    });
    const result = await client.uploadThreadAttachment("t1", file);
    expect(capturedUrl).toBe("https://hub.example.com/api/threads/t1/attachments");
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body instanceof FormData).toBe(true);
    expect(result.filename).toBe("notes.txt");
    expect(result.disposition).toBe("attachment");
  });

  it("uploads a compose attachment as FormData and returns a typed handle", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const file = new File(["x"], "image.png", { type: "image/png" });
    const client = new EmailHubClient({
      baseUrl: "https://hub.example.com",
      fetch: mockFetch((url, init) => {
        capturedUrl = url;
        capturedInit = init;
        return jsonResponse(201, {
          objectKey: "mailboxes/mb-2/outbound-attachments/def/0",
          filename: "image.png",
          mimeType: "image/png",
          size: 1,
          checksum: "b".repeat(64),
          disposition: "attachment",
        });
      }),
    });
    const result = await client.uploadComposeAttachment("mb-2", file);
    expect(capturedUrl).toBe("https://hub.example.com/api/compose/mb-2/attachments");
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body instanceof FormData).toBe(true);
    expect(result.mimeType).toBe("image/png");
  });
});
