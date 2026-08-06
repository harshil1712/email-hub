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
        return jsonResponse(200, [{ id: "mb-1" }]);
      }),
    });

    await client.listThreads({ mailbox: "support", productDomain: "support", limit: 5 });
    expect(calls[0].url).toContain("/api/threads?");
    expect(calls[0].url).toContain("mailbox=support");
    expect(calls[0].url).toContain("productDomain=support");
    expect(calls[0].url).toContain("limit=5");
    expect(calls[0].init.headers).toMatchObject({ Authorization: "Bearer eh_secret" });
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
});
