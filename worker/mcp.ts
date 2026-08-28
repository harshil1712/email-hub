import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { EmailHubClient, EmailHubError } from "../src/lib/client";
import type { ApiScope } from "../src/lib/token";
import { extractBearer, authenticateToken, type AuthContext } from "./token-auth";
import { grantHasScope } from "./token-scopes";

/**
 * Stateless Streamable HTTP MCP server for Email Hub, served inside the same
 * Worker at `/mcp`. Uses the current Cloudflare guidance: `createMcpHandler`
 * from `agents/mcp/server` with `@modelcontextprotocol/server` (SDK v2). One
 * fresh server is created per request; no McpAgent/SDK v1.
 *
 * Authentication: ONLY an existing `eh_` bearer token. The derived AuthContext
 * (actor, scopes, Product/Domain + mailbox boundary) is captured per request and
 * used to (a) register only tools the token's scopes allow and (b) re-check
 * scope in each handler. No token is ever logged or returned.
 *
 * Every tool reuses the Hono business API through the shared `EmailHubClient`,
 * with an injected internal fetch that calls `app.fetch(...)` directly (no
 * external self-fetch/service binding). The bearer header is preserved into
 * those internal calls, so the Hono API enforces scopes and boundaries as usual.
 */

const SERVER_NAME = "Email Hub";
const SERVER_VERSION = "1.0.0";

type McpApp = {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response;
};

/** Required scope per tool. Tools are registered only when the token holds it. */
const TOOL_SCOPES: Record<string, ApiScope> = {
  "email.list_product_domains": "threads:read",
  "email.list_mailboxes": "threads:read",
  "email.list_threads": "threads:read",
  "email.search_threads": "threads:read",
  "email.read_thread": "threads:read",
  "email.mark_read": "threads:write",
  "email.mark_unread": "threads:write",
  "email.draft_reply": "draft:create",
  "email.prepare_reply": "send:approve",
  "email.confirm_send": "send:approve",
};

/**
 * Builds an internal fetch that calls the Hono `app` directly (same Worker,
 * same D1/Agent/R2 bindings) instead of making an external HTTP request. The
 * `Authorization: Bearer` header is preserved so the Hono `/api/*` auth derives
 * the same actor/scopes/boundary from D1.
 */
function internalFetch(
  app: McpApp,
  env: Env,
  ctx: ExecutionContext,
  bearer: string,
): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    const request = new Request(url.toString(), init ?? {});
    request.headers.set("Authorization", `Bearer ${bearer}`);
    return app.fetch(request, env, ctx);
  };
}

/** Bounds an object for a concise tool result (truncates long text fields). */
function boundForMcp(value: unknown): unknown {
  if (typeof value === "string") return value.length > 4000 ? `${value.slice(0, 4000)}\u2026[truncated]` : value;
  if (Array.isArray(value)) return value.map(boundForMcp);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) out[key] = boundForMcp(v);
    return out;
  }
  return value;
}

/** Builds an MCP text tool result from any serializable value. */
function toolResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(boundForMcp(value)) }],
  };
}

/** Maps a client error to a concise MCP tool error. */
function toolError(error: unknown): never {
  if (error instanceof EmailHubError) {
    throw new Error(`EmailHubError ${error.status}: ${error.message}`);
  }
  throw error instanceof Error ? error : new Error(String(error));
}

/**
 * Builds the per-request MCP server factory. `auth` is the already-validated
 * bearer-token grant; only scoped tools are registered.
 */
function createFactory(opts: {
  auth: AuthContext;
  client: EmailHubClient;
}) {
  const { auth, client } = opts;
  return () => {
    const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

    // Read-only listing/search/read tools (threads:read).
    register(server, "email.list_product_domains", "List Product/Domain groups the token can read", {},
      () => client.listProductDomains(), auth, client, { readOnly: true });
    register(server, "email.list_mailboxes", "List mailboxes (optionally filtered) the token can read", {
      productDomainId: z.string().optional().describe("Filter by Product/Domain id"),
      mailboxId: z.string().optional().describe("Filter by mailbox id"),
    }, (a) => client.listMailboxes({ productDomainId: a.productDomainId, mailboxId: a.mailboxId }), auth, client, { readOnly: true });
    register(server, "email.list_threads", "List threads (optionally filtered, bounded)", {
      mailbox: z.string().optional().describe("Mailbox id"),
      productDomain: z.string().optional().describe("Product/Domain id"),
      cursor: z.string().optional().describe("Cursor returned by a previous page"),
      limit: z.number().int().min(1).max(50).optional().describe("Max results"),
    }, (a) => client.listThreads({ mailbox: a.mailbox, productDomain: a.productDomain, cursor: a.cursor, limit: a.limit }), auth, client, { readOnly: true });
    register(server, "email.search_threads", "Search threads by query (bounded)", {
      q: z.string().describe("Search query"),
      mailbox: z.string().optional().describe("Mailbox id"),
      productDomain: z.string().optional().describe("Product/Domain id"),
      limit: z.number().int().min(1).max(50).optional().describe("Max results"),
    }, (a) => client.searchThreads({ q: a.q, mailbox: a.mailbox, productDomain: a.productDomain, limit: a.limit }), auth, client, { readOnly: true });
    register(server, "email.read_thread", "Read a thread's bounded detail and messages", {
      threadId: z.string().describe("Thread id"),
    }, (a) => client.getThread(a.threadId), auth, client, { readOnly: true });

    // State tools (threads:write).
    register(server, "email.mark_read", "Mark a thread read", {
      threadId: z.string().describe("Thread id"),
    }, async (a) => client.markRead(a.threadId, true), auth, client);
    register(server, "email.mark_unread", "Mark a thread unread", {
      threadId: z.string().describe("Thread id"),
    }, async (a) => client.markRead(a.threadId, false), auth, client);

    // Draft tool (draft:create). Ephemeral; never persisted, never sends.
    register(server, "email.draft_reply", "Generate an ephemeral AI reply draft for a thread (never sends, never persists)", {
      threadId: z.string().describe("Thread id"),
      basedOnContentRevision: z.number().int().nonnegative().describe("Content revision the draft is based on"),
    }, async (a) => client.createDraft(a.threadId, a.basedOnContentRevision), auth, client);

    // Two-phase approval (send:approve). prepare NEVER sends; only the separate
    // confirm tool sends, and only after explicit human confirmation.
    register(server, "email.prepare_reply", "Prepare a human-approved reply for a thread. Returns an approval (intent) id, an exact from/to/subject/text preview, and an expiry. It does NOT send and creates no message. Call this to draft the exact payload, then obtain explicit human confirmation before calling email.confirm_send.", {
      threadId: z.string().describe("Thread id"),
      body: z.string().describe("Exact reply body text"),
      basedOnContentRevision: z.number().int().nonnegative().describe("Content revision the reply is based on"),
      latestMessageId: z.string().optional().nullable().describe("Latest canonical message id the reply is based on"),
    }, async (a) => client.prepareReply(a.threadId, {
      body: a.body,
      basedOnContentRevision: a.basedOnContentRevision,
      latestMessageId: a.latestMessageId ?? null,
    }), auth, client);
    register(server, "email.confirm_send", "SEND a previously prepared reply (email.confirm_send). DESTRUCTIVE: sends email to the recipient. MUST NOT be invoked unless a human has explicitly confirmed the exact prepared payload. Only accepts an approval id returned by email.prepare_reply; expired approvals cannot send. Double confirmation never duplicates.", {
      threadId: z.string().describe("Thread id"),
      intentId: z.string().describe("Approval (intent) id from email.prepare_reply"),
    }, async (a) => client.confirmSend(a.threadId, a.intentId), auth, client, { destructive: true });

    return server;
  };
}

type ZodRecord = Record<string, z.ZodTypeAny>;

/**
 * Registers a tool only when the token's grant includes its required scope, and
 * enforces the scope again inside the handler. The handler calls the shared
 * client and maps errors to concise MCP tool errors.
 */
function register(
  server: McpServer,
  name: string,
  description: string,
  inputSchema: ZodRecord,
  handler: (args: any) => Promise<unknown> | unknown,
  auth: AuthContext,
  client: EmailHubClient,
  annotations?: { destructive?: boolean; readOnly?: boolean },
): void {
  const scope = TOOL_SCOPES[name];
  if (!scope || !grantHasScope(auth, scope)) {
    return; // only register tools the token's scopes allow
  }
  server.registerTool(
    name,
    {
      title: name.replace("email.", "").replace(/_/g, " "),
      description,
      inputSchema,
      annotations: {
        destructiveHint: annotations?.destructive === true,
        readOnlyHint: annotations?.readOnly === true,
      },
    },
    async (args) => {
      if (!grantHasScope(auth, scope)) throw new Error("Insufficient scope");
      try {
        return toolResult(await handler(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );
}

/**
 * Handles an `/mcp` request. Authenticates ONLY via an existing `eh_` bearer
 * token (rejecting missing/invalid tokens before protocol handling), then builds
 * a fresh stateless MCP server with scoped tools and an internal fetch into the
 * Hono app. Never logs or returns the token.
 */
export async function handleMcpRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  app: McpApp,
): Promise<Response> {
  const bearer = extractBearer(request.headers.get("authorization"));
  if (!bearer) {
    return new Response(JSON.stringify({ error: "Missing bearer token" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  const outcome = await authenticateToken(env, bearer);
  if (!outcome.ok) {
    // Fail closed before any protocol handling.
    return new Response(JSON.stringify({ error: "Invalid token" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }
  const auth = outcome.auth;

  const client = new EmailHubClient({
    baseUrl: "https://internal.invalid",
    token: bearer,
    fetch: internalFetch(app, env, ctx, bearer),
  });

  const handler = createMcpHandler(createFactory({ auth, client }), { route: "/mcp" });
  return handler(request, env, ctx);
}

export { SERVER_NAME, SERVER_VERSION, TOOL_SCOPES, internalFetch };
