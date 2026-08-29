import type { Executor } from "@cloudflare/codemode";
import { describe, expect, it } from "vitest";

import type { AccessVerifier } from "./auth";
import { authenticateApiRequest, type AuthContext } from "./token-auth";
import { handleMcpRequest, internalFetch, MCP_SCOPES } from "./mcp";

type ResolvedProvider = {
  name: string;
  fns: Record<string, (...args: unknown[]) => Promise<unknown>>;
};

const PROTOCOL_VERSION = "2026-07-28";
const CLIENT_META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "email-hub-test", version: "1.0.0" },
};

function mcpRequest(
  method: string,
  params: Record<string, unknown> = {},
  id = 1,
  modern = true,
  withAccessAssertion = true,
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    host: "localhost",
    origin: "http://localhost",
    authorization: "Bearer managed-oauth-token",
  };
  if (withAccessAssertion) headers["cf-access-jwt-assertion"] = "signed-access-jwt";
  if (modern) {
    headers["mcp-protocol-version"] = PROTOCOL_VERSION;
    headers["mcp-method"] = method;
    if (method === "tools/call" && typeof params.name === "string") headers["mcp-name"] = params.name;
  }
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: modern ? { ...params, _meta: CLIENT_META } : params,
    }),
  });
}

async function parseResponse(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const line = text.split("\n").find((value) => value.startsWith("data: "));
    expect(line, `expected SSE data line in response: ${text}`).toBeTruthy();
    return JSON.parse(line!.slice("data: ".length));
  }
  return JSON.parse(text);
}

const fakeExecutor: Executor = {
  async execute(_code, providersOrFns) {
    const providers = providersOrFns as ResolvedProvider[];
    const listProductDomains = providers[0]?.fns.listProductDomains;
    if (!listProductDomains) return { result: null, error: "listProductDomains unavailable" };
    return { result: await listProductDomains({}) };
  },
};

const accessIdentity = { subject: "access-user", email: "user@example.com" };
const accessVerifier: AccessVerifier = {
  async verify() {
    return accessIdentity;
  },
};
const env = {
  AUTH_MODE: "access",
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_AUD: "email-hub-audience",
} as unknown as Env;

function context(): ExecutionContext {
  return {} as ExecutionContext;
}

describe("MCP 2026-07-28 Code Mode server", () => {
  const stubApp = {
    seenAuth: [] as Array<AuthContext | null>,
    seenAuthorization: [] as Array<string | null>,
    async fetch(request: Request, requestEnv: Env) {
      this.seenAuthorization.push(request.headers.get("authorization"));
      const outcome = await authenticateApiRequest(request, requestEnv);
      this.seenAuth.push(outcome.ok ? outcome.auth : null);
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    },
  };

  const handle = (request: Request) => handleMcpRequest(
    request,
    env,
    context(),
    stubApp,
    { executor: fakeExecutor, accessVerifier },
  );

  it("fails closed without the Access assertion even when a bearer token is present", async () => {
    const response = await handle(mcpRequest("tools/list", {}, 1, true, false));
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("managed-oauth-token");
  });

  it("rejects an invalid Access assertion before protocol handling", async () => {
    const response = await handleMcpRequest(
      mcpRequest("tools/list"),
      env,
      context(),
      stubApp,
      {
        executor: fakeExecutor,
        accessVerifier: { verify: async () => { throw new Error("invalid"); } },
      },
    );
    expect(response.status).toBe(403);
  });

  it("supports stateless server/discover without initialize", async () => {
    const response = await handle(mcpRequest("server/discover"));
    expect(response.status).toBe(200);
    const message = await parseResponse(response);
    expect(message.result).toMatchObject({
      supportedVersions: [PROTOCOL_VERSION],
      resultType: "complete",
      cacheScope: "private",
      ttlMs: 0,
      _meta: {
        "io.modelcontextprotocol/serverInfo": { name: "Email Hub", version: "2.0.0" },
      },
    });
  });

  it("rejects legacy 2025-style requests", async () => {
    const response = await handle(mcpRequest("tools/list", {}, 1, false));
    expect(response.status).toBe(400);
    expect((await parseResponse(response)).error).toBeTruthy();
  });

  it("exposes the MCP operation set to an Access-authorized workspace user", async () => {
    const response = await handle(mcpRequest("tools/list"));
    const message = await parseResponse(response);
    const result = message.result as {
      tools: Array<{ name: string; description?: string }>;
      resultType: string;
      cacheScope: string;
      ttlMs: number;
    };
    expect(result).toMatchObject({ resultType: "complete", cacheScope: "private", ttlMs: 0 });
    expect(result.tools.map((entry) => entry.name)).toEqual(["code", "email.confirm_send"]);
    const description = result.tools[0].description ?? "";
    expect(description).toContain("listProductDomains");
    expect(description).toContain("readThread");
    expect(description).toContain("markRead");
    expect(description).toContain("draftReply");
    expect(description).toContain("prepareReply");
  });

  it("keeps destructive sending outside Code Mode", async () => {
    const response = await handle(mcpRequest("tools/list"));
    const message = await parseResponse(response);
    const result = message.result as {
      tools: Array<{ name: string; description?: string; annotations?: Record<string, boolean> }>;
    };
    expect(result.tools.map((entry) => entry.name)).toEqual(["code", "email.confirm_send"]);
    const byName = new Map(result.tools.map((entry) => [entry.name, entry]));
    expect(byName.get("code")?.description).toContain("prepareReply");
    expect(byName.get("email.confirm_send")?.annotations).toMatchObject({
      destructiveHint: true,
      idempotentHint: true,
    });
  });

  it("keeps the Managed OAuth token out of generated code and propagates trusted identity internally", async () => {
    const before = stubApp.seenAuth.length;
    const response = await handle(mcpRequest("tools/call", {
      name: "code",
      arguments: { code: "return await codemode.listProductDomains({});" },
    }, 2));
    expect(response.status).toBe(200);
    expect((await parseResponse(response)).error).toBeUndefined();
    expect(stubApp.seenAuthorization.slice(before)).toEqual([null]);
    expect(stubApp.seenAuth.slice(before)).toEqual([expect.objectContaining({
      kind: "mcp",
      identity: accessIdentity,
      scopes: [...MCP_SCOPES],
    })]);
  });
});

describe("internalFetch", () => {
  it("grants its trusted auth exactly once without forwarding a credential", async () => {
    const captured: Request[] = [];
    const outcomes: Array<AuthContext | null> = [];
    const app = {
      async fetch(request: Request, requestEnv: Env): Promise<Response> {
        captured.push(request);
        const outcome = await authenticateApiRequest(request, requestEnv);
        outcomes.push(outcome.ok ? outcome.auth : null);
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      },
    };
    const auth: AuthContext = {
      identity: { subject: "access-user", email: "user@example.com" },
      kind: "mcp",
      scopes: ["threads:read"],
      boundary: { productDomainId: null, mailboxId: null },
      expiresAt: null,
    };
    const fetchFn = internalFetch(app, env, context(), auth);
    const response = await fetchFn("https://internal.invalid/api/threads/t1?foo=1", { method: "POST" });
    expect(response.status).toBe(200);
    expect(captured[0].headers.get("authorization")).toBeNull();
    expect(outcomes).toEqual([auth]);
    expect((await authenticateApiRequest(captured[0], env)).ok).toBe(false);
  });
});
