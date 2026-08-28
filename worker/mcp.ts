import { DynamicWorkerExecutor, truncateResult, type Executor } from "@cloudflare/codemode";
import { createCodeTool } from "@cloudflare/codemode/ai";
import { McpServer } from "@modelcontextprotocol/server";
import { tool, type ToolSet } from "ai";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

import { EmailHubClient, EmailHubError } from "../src/lib/client";
import type { ApiScope } from "../src/lib/token";
import {
  authorizeTrustedInternalRequest,
  type AuthContext,
} from "./token-auth";
import { grantHasScope, isKnownScope } from "./token-scopes";

/** Stateless MCP 2026-07-28 server for Email Hub. */
const SERVER_NAME = "Email Hub";
const SERVER_VERSION = "2.0.0";
const MCP_ROUTE = "/mcp";
const MAX_CODE_CHARS = 16_000;
const MAX_CALLS_PER_EXECUTION = 25;

export const MCP_SCOPES = [
  "threads:read",
  "threads:write",
  "draft:create",
  "send:approve",
] as const satisfies readonly ApiScope[];

export interface McpAccessProps extends Record<string, unknown> {
  subject: string;
  email: string;
  name: string;
  scopes: ApiScope[];
}

const mailboxSchema = z.object({
  id: z.string(), address: z.string(), name: z.string(), color: z.string(),
  productDomainId: z.string().nullable(), unreadCount: z.number(),
});
const productDomainSchema = z.object({
  id: z.string(), name: z.string(), color: z.string(), unreadCount: z.number(), mailboxCount: z.number(),
});
const threadSummarySchema = z.object({
  id: z.string(), mailboxId: z.string(), mailboxName: z.string(), mailboxColor: z.string(),
  subject: z.string(), participantName: z.string().nullable(), participantAddress: z.string(),
  preview: z.string(), unread: z.boolean(), messageCount: z.number(),
  status: z.enum(["active", "resolved", "migrating", "tombstoned"]), updatedAt: z.string(),
});
const attachmentHandleSchema = z.object({
  objectKey: z.string(), filename: z.string(), mimeType: z.string(), size: z.number(),
  checksum: z.string(), disposition: z.literal("attachment"),
});
const attachmentViewSchema = z.object({
  id: z.string(), filename: z.string().nullable(), mimeType: z.string(), size: z.number().nullable(),
  contentId: z.string().nullable(), disposition: z.enum(["attachment", "inline"]).nullable(),
  checksum: z.string().nullable(), canDownload: z.boolean(), extractionError: z.string().nullable(),
});
const messageSchema = z.object({
  id: z.string(), threadSeq: z.number(), direction: z.enum(["inbound", "outbound"]),
  fromAddress: z.string(), toAddress: z.string(), subject: z.string(), textBody: z.string(),
  status: z.enum(["received", "pending", "sent", "failed"]), occurredAt: z.string(),
  attachments: z.array(attachmentViewSchema),
  htmlKind: z.enum(["approved_outbound", "sanitized_inbound"]).nullable(),
});
const searchResultSchema = threadSummarySchema.omit({ id: true, unread: true }).extend({
  threadId: z.string(), snippet: z.string(),
});

const OPERATION_SCOPES = {
  listProductDomains: "threads:read",
  listMailboxes: "threads:read",
  listThreads: "threads:read",
  searchThreads: "threads:read",
  readThread: "threads:read",
  markRead: "threads:write",
  markUnread: "threads:write",
  draftReply: "draft:create",
  prepareReply: "send:approve",
} as const satisfies Record<string, ApiScope>;

export type McpApp = {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response;
};

type McpRuntimeOptions = { executor?: Executor };

/** Calls the same Hono API without an external self-fetch or service binding. */
export function internalFetch(
  app: McpApp,
  env: Env,
  ctx: ExecutionContext,
  auth: AuthContext,
): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const source = input instanceof Request
      ? new Request(input, init)
      : new Request(typeof input === "string" ? input : input.toString(), init);
    source.headers.delete("Authorization");
    authorizeTrustedInternalRequest(source, auth);
    return app.fetch(source, env, ctx);
  };
}

function boundValue(value: unknown): unknown {
  return truncateResult(value, { maxTokens: 6_000 });
}

function toolResult(value: unknown) {
  const result = boundValue(value);
  return {
    structuredContent: { result },
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
  };
}

function toolError(error: unknown) {
  const detail = error instanceof EmailHubError
    ? { code: error.code, status: error.status, message: error.message }
    : { code: "tool_failed", message: error instanceof Error ? error.message : String(error) };
  const bounded = boundValue(detail);
  return {
    isError: true,
    structuredContent: { error: bounded },
    content: [{ type: "text" as const, text: JSON.stringify(bounded) }],
  };
}

/** Host-side operations available to isolated code as codemode.<operation>(). */
function createCodeOperations(auth: AuthContext, client: EmailHubClient): ToolSet {
  const operations: ToolSet = {};
  let callCount = 0;

  const add = <T>(
    name: keyof typeof OPERATION_SCOPES,
    inputSchema: z.ZodType<T>,
    outputSchema: z.ZodType,
    description: string,
    execute: (input: T) => Promise<unknown>,
  ) => {
    const scope = OPERATION_SCOPES[name];
    if (!grantHasScope(auth, scope)) return;
    operations[name] = tool({
      description,
      inputSchema,
      outputSchema,
      execute: async (input) => {
        if (!grantHasScope(auth, scope)) throw new Error("Insufficient scope");
        callCount += 1;
        if (callCount > MAX_CALLS_PER_EXECUTION) {
          throw new Error(`Code execution exceeded ${MAX_CALLS_PER_EXECUTION} Email Hub calls`);
        }
        return boundValue(await execute(input as T));
      },
    });
  };

  add("listProductDomains", z.object({}), z.array(productDomainSchema),
    "List Product/Domain groups visible to the caller.",
    () => client.listProductDomains());
  add("listMailboxes", z.object({
    productDomainId: z.string().optional(),
    mailboxId: z.string().optional(),
  }), z.array(mailboxSchema),
  "List visible mailboxes, optionally filtered by Product/Domain or mailbox ID.",
  (input) => client.listMailboxes(input));
  add("listThreads", z.object({
    mailbox: z.string().optional(),
    productDomain: z.string().optional(),
    view: z.enum(["inbox", "sent", "resolved"]).optional(),
    cursor: z.string().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }), z.object({ threads: z.array(threadSummarySchema), nextCursor: z.string().nullable() }),
  "List a bounded page of visible threads. Follow nextCursor when needed.",
  (input) => client.listThreads(input));
  add("searchThreads", z.object({
    query: z.string().min(1).max(200),
    mailbox: z.string().optional(),
    productDomain: z.string().optional(),
    cursor: z.string().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }), z.object({
    results: z.array(searchResultSchema), fullBodyAvailable: z.boolean(), nextCursor: z.string().nullable(),
  }), "Search visible thread metadata. Follow nextCursor when needed.",
  ({ query, ...input }) => client.searchThreads({ q: query, ...input }));
  add("readThread", z.object({
    threadId: z.string().min(1),
    beforeSeq: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }), threadSummarySchema.extend({
    mailboxAddress: z.string(), contentRevision: z.number(), stateRevision: z.number(),
    messages: z.array(messageSchema), nextBeforeSeq: z.number().nullable(),
  }), "Read a bounded message page from one visible thread.",
  ({ threadId, beforeSeq, limit }) => client.getThread(threadId, { beforeSeq, limit }));
  const markOutput = z.object({ stateRevision: z.number(), contentRevision: z.number() });
  add("markRead", z.object({ threadId: z.string().min(1) }), markOutput,
    "Mark one visible thread as read.", ({ threadId }) => client.markRead(threadId, true));
  add("markUnread", z.object({ threadId: z.string().min(1) }), markOutput,
    "Mark one visible thread as unread.", ({ threadId }) => client.markRead(threadId, false));
  add("draftReply", z.object({
    threadId: z.string().min(1),
    basedOnContentRevision: z.number().int().nonnegative(),
  }), z.object({
    draft: z.string(), basedOnContentRevision: z.number(), latestMessageId: z.string().nullable(),
  }), "Generate an ephemeral AI reply draft. It does not send or create a send intent.",
  ({ threadId, basedOnContentRevision }) => client.createDraft(threadId, basedOnContentRevision));
  add("prepareReply", z.object({
    threadId: z.string().min(1),
    body: z.string().min(1).max(20_000),
    basedOnContentRevision: z.number().int().nonnegative(),
    latestMessageId: z.string().nullable().optional(),
    attachments: z.array(attachmentHandleSchema).max(32).optional(),
  }), z.object({
    intentId: z.string(), idempotencyKey: z.string(), expiresAt: z.number(),
    preview: z.object({
      from: z.object({ email: z.string(), name: z.string() }), to: z.string(),
      subject: z.string(), text: z.string(), attachments: z.array(attachmentHandleSchema),
    }),
  }), "Prepare an immutable reply intent. This does not send; return the intent for human review.",
  ({ threadId, ...input }) => client.prepareReply(threadId, input));

  return operations;
}

/**
 * Builds a fresh server per request. This is required by the stateless
 * 2026-07-28 transport and prevents request/auth state from leaking.
 */
function createEmailHubMcpServer(
  auth: AuthContext,
  client: EmailHubClient,
  executor: Executor,
): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const codeTool = createCodeTool({
    tools: createCodeOperations(auth, client),
    executor,
    description: [
      "Execute JavaScript in an isolated Cloudflare Worker to work with Email Hub.",
      "Use the typed codemode operations below. Return a JSON-serializable value.",
      "The sandbox has no credentials and no network access.",
      "Preparing a reply does not send it; email.confirm_send is a separate human-approval step.",
      "Available API:",
      "{{types}}",
    ].join("\n\n"),
  });

  server.registerTool(
    "code",
    {
      title: "Run Email Hub code",
      description: typeof codeTool.description === "string" ? codeTool.description : undefined,
      inputSchema: { code: z.string().min(1).max(MAX_CODE_CHARS) },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ code }) => {
      try {
        if (!codeTool.execute) throw new Error("Code Mode executor is unavailable");
        const value = await codeTool.execute(
          { code },
          { toolCallId: crypto.randomUUID(), messages: [], context: {} },
        );
        return toolResult(value);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  // Keep provider submission outside Code Mode. Clients can require explicit
  // approval for this destructive tool after displaying the prepared intent.
  if (grantHasScope(auth, "send:approve")) {
    server.registerTool(
      "email.confirm_send",
      {
        title: "Confirm and send prepared email",
        description: "Human approval boundary: confirm one immutable prepared send intent.",
        inputSchema: {
          threadId: z.string().min(1),
          sendIntentId: z.string().min(1),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ threadId, sendIntentId }) => {
        try {
          if (!grantHasScope(auth, "send:approve")) throw new Error("Insufficient scope");
          return toolResult(await client.confirmSend(threadId, sendIntentId));
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  return server;
}

function parseAccessProps(value: unknown): McpAccessProps | null {
  if (!value || typeof value !== "object") return null;
  const props = value as Record<string, unknown>;
  if (
    typeof props.subject !== "string" || !props.subject || props.subject.length > 1_024 ||
    typeof props.email !== "string" || !props.email || props.email.length > 320 ||
    typeof props.name !== "string" || props.name.length > 256 ||
    !Array.isArray(props.scopes)
  ) return null;
  const scopes = props.scopes.filter(
    (scope): scope is ApiScope => typeof scope === "string" && isKnownScope(scope),
  );
  if (scopes.length !== props.scopes.length) return null;
  return { subject: props.subject, email: props.email, name: props.name, scopes };
}

export async function handleMcpRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  app: McpApp,
  options: McpRuntimeOptions = {},
): Promise<Response> {
  const props = parseAccessProps(
    (ctx as ExecutionContext & { props?: unknown }).props,
  );
  if (!props) {
    return Response.json({ error: "Invalid MCP OAuth context" }, {
      status: 401,
      headers: { "Cache-Control": "no-store" },
    });
  }
  const auth: AuthContext = {
    identity: { subject: props.subject, email: props.email },
    kind: "mcp",
    scopes: props.scopes,
    boundary: { productDomainId: null, mailboxId: null },
    expiresAt: null,
  };
  const client = new EmailHubClient({
    baseUrl: "https://email-hub.internal",
    fetch: internalFetch(app, env, ctx, auth),
  });
  const executor: Executor = options.executor ?? {
    execute: (...args) => new DynamicWorkerExecutor({
      loader: env.LOADER,
      timeout: 20_000,
    }).execute(...args),
  };

  const handler = createMcpHandler(
    () => createEmailHubMcpServer(auth, client, executor),
    {
      route: MCP_ROUTE,
      legacy: "reject",
      responseMode: "auto",
      authContext: { props },
    },
  );
  return handler(request, env, ctx);
}
