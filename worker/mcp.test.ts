import { Miniflare } from "miniflare";
import { drizzle } from "drizzle-orm/d1";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { apiTokens } from "./db/schema";
import { generateTokenSecret, hashSecret, secretPrefix } from "./token-auth";
import { handleMcpRequest, internalFetch, TOOL_SCOPES } from "./mcp";

type TestEnv = {
  Bindings: { DB: D1Database };
};

/** Builds a Streamable-HTTP `tools/list` MCP request against /mcp. */
function toolsListRequest(secret: string | null) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    host: "localhost",
    origin: "http://localhost",
  };
  if (secret) headers.authorization = `Bearer ${secret}`;
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

/** Builds an MCP `tools/call` request for `email.list_product_domains`. */
function listDomainsCall(secret: string) {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      host: "localhost",
      origin: "http://localhost",
      authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "email.list_product_domains", arguments: {} },
    }),
  });
}

/** Parses the SSE `data:` payload from an MCP response into a JSON object. */
async function parseSse(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  expect(line, `expected data line in response: ${text}`).toBeTruthy();
  return JSON.parse(line!.slice("data: ".length));
}

const allScopes = ["threads:read", "threads:write", "draft:create", "send:approve"];

const ALL_TOOLS = Object.keys(TOOL_SCOPES);

describe("MCP server protocol", () => {
  let mf: Miniflare;
  let db: ReturnType<typeof drizzle>;
  let d1: D1Database;
  let readToken: string;
  let allToken: string;

  /** Stub app records the Authorization header it receives and returns empty JSON. */
  const stubApp = {
    seenAuth: [] as string[],
    fetch(request: Request) {
      this.seenAuth.push(request.headers.get("authorization") ?? "");
      return new Response("[]", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  };

  beforeAll(async () => {
    mf = new Miniflare({
      modules: [
        {
          type: "ESModule",
          path: new URL("./empty-test-module.mjs", import.meta.url).pathname,
        },
      ],
      d1Databases: ["DB"],
    });
    d1 = await mf.getD1Database("DB");
    await d1.exec(
      "CREATE TABLE api_tokens (id TEXT PRIMARY KEY, name TEXT NOT NULL, actor_subject TEXT NOT NULL, actor_email TEXT NOT NULL, scopes_json TEXT NOT NULL, product_domain_id TEXT, mailbox_id TEXT, boundary_scope TEXT NOT NULL DEFAULT 'global', token_hash TEXT NOT NULL, prefix TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', expires_at INTEGER, last_used_at INTEGER, created_by_subject TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);",
    );
    db = drizzle(d1);

    readToken = generateTokenSecret();
    allToken = generateTokenSecret();
    const now = new Date();
    const rows = [
      {
        id: "tok-read",
        name: "read-only",
        actorSubject: "read-bot",
        actorEmail: "read@example.com",
        scopesJson: JSON.stringify(["threads:read"]),
        tokenHash: await hashSecret(readToken),
        prefix: secretPrefix(readToken),
      },
      {
        id: "tok-all",
        name: "all",
        actorSubject: "all-bot",
        actorEmail: "all@example.com",
        scopesJson: JSON.stringify(allScopes),
        tokenHash: await hashSecret(allToken),
        prefix: secretPrefix(allToken),
      },
    ];
    for (const r of rows) {
      await db.insert(apiTokens).values({
        id: r.id,
        name: r.name,
        actorSubject: r.actorSubject,
        actorEmail: r.actorEmail,
        scopesJson: r.scopesJson,
        productDomainId: null,
        mailboxId: null,
        boundaryScope: "global",
        tokenHash: r.tokenHash,
        prefix: r.prefix,
        status: "active",
        expiresAt: null,
        createdBySubject: "seed",
        createdAt: now,
        updatedAt: now,
      });
    }
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it("rejects a request with no bearer token before protocol handling", async () => {
    const res = await handleMcpRequest(toolsListRequest(null), { DB: d1 } as unknown as Env, {} as ExecutionContext, stubApp);
    expect(res.status).toBe(401);
  });

  it("rejects an invalid bearer token before protocol handling", async () => {
    const res = await handleMcpRequest(
      toolsListRequest("eh_invalidtoken"),
      { DB: d1 } as unknown as Env,
      {} as ExecutionContext,
      stubApp,
    );
    expect(res.status).toBe(401);
  });

  it("never leaks the token into a rejected response", async () => {
    const res = await handleMcpRequest(
      toolsListRequest("eh_secret_token_xyz"),
      { DB: d1 } as unknown as Env,
      {} as ExecutionContext,
      stubApp,
    );
    const text = await res.text();
    expect(text).not.toContain("eh_secret_token_xyz");
  });

  it("registers only tools the token scopes allow (threads:read only)", async () => {
    const res = await handleMcpRequest(toolsListRequest(readToken), { DB: d1 } as unknown as Env, {} as ExecutionContext, stubApp);
    expect(res.status).toBe(200);
    const data = await parseSse(res);
    const result = data.result as { tools: Array<{ name: string }> };
    const names = result.tools.map((t) => t.name).sort();
    expect(names).toEqual(
      ["email.list_product_domains", "email.list_mailboxes", "email.list_threads", "email.read_thread", "email.search_threads"].sort(),
    );
  });

  it("registers all tools when the token holds every scope", async () => {
    const res = await handleMcpRequest(toolsListRequest(allToken), { DB: d1 } as unknown as Env, {} as ExecutionContext, stubApp);
    expect(res.status).toBe(200);
    const data = await parseSse(res);
    const result = data.result as { tools: Array<{ name: string }> };
    const names = result.tools.map((t) => t.name).sort();
    expect(names).toEqual(ALL_TOOLS.slice().sort());
  });

  it("marks confirm_send as destructive and prepare_reply as read-only", async () => {
    const res = await handleMcpRequest(toolsListRequest(allToken), { DB: d1 } as unknown as Env, {} as ExecutionContext, stubApp);
    const data = await parseSse(res);
    const result = data.result as { tools: Array<{ name: string; annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean } }> };
    const byName = new Map(result.tools.map((t) => [t.name, t]));
    expect(byName.get("email.confirm_send")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("email.confirm_send")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("email.prepare_reply")?.annotations?.destructiveHint).toBe(false);
    expect(byName.get("email.prepare_reply")?.annotations?.readOnlyHint).toBe(false);
  });

  it("preserves the bearer token into internal Hono API calls (boundary enforced downstream)", async () => {
    const before = stubApp.seenAuth.length;
    const res = await handleMcpRequest(listDomainsCall(allToken), { DB: d1 } as unknown as Env, {} as ExecutionContext, stubApp);
    expect(res.status).toBe(200);
    // The tool call reached the stub app (internal fetch) with the bearer header.
    expect(stubApp.seenAuth.length).toBe(before + 1);
    expect(stubApp.seenAuth[before]).toBe(`Bearer ${allToken}`);
  });
});

describe("internalFetch", () => {
  it("routes to app.fetch with the URL path/query and preserved bearer", async () => {
    const captured: Request[] = [];
    const app = {
      fetch(request: Request, _env: unknown, _ctx: unknown): Promise<Response> | Response {
        captured.push(request);
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      },
    };
    const fetchFn = internalFetch(app, {} as Env, {} as ExecutionContext, "eh_some_token");
    const res = await fetchFn("https://internal.invalid/api/threads/t1?foo=1", { method: "POST" });
    expect(res.status).toBe(200);
    expect(captured[0].url).toContain("/api/threads/t1?foo=1");
    expect(captured[0].headers.get("authorization")).toBe("Bearer eh_some_token");
    expect(captured[0].method).toBe("POST");
  });
});
