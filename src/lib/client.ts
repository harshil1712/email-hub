import type {
  AdminDeliveryReadinessResponse,
  AdminMailbox,
  AdminProductDomain,
  AdminProductDomainDetail,
  AttachmentHandle,
  ComposeInput,
  ComposeResult,
  DeliveryStatusResponse,
  DraftResponse,
  MailboxInput,
  MailboxSummary,
  PrepareReplyResult,
  ProductDomainInput,
  ProductDomainSummary,
  ReplyInput,
  SearchResponse,
  SendIntentResult,
  ThreadCounts,
  ThreadDetail,
  ThreadListResponse,
  ThreadStatusResponse,
} from "./api";
import type {
  ApiScope,
  AuthBoundary,
  CreateTokenInput,
  CreateTokenResult,
  TokenSummary,
} from "./token";

/**
 * Stable, typed API error. `status` mirrors the HTTP status; `code` is a short
 * stable slug derived from the server's `error` message so callers (CLI, MCP,
 * browser) can branch without parsing prose. Unknown statuses map to a generic
 * `request_failed`.
 */
export class EmailHubError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = "EmailHubError";
    this.status = status;
    this.details = details;
    this.code = codeForStatus(status);
  }
}

function codeForStatus(status: number): string {
  switch (status) {
    case 400:
      return "bad_request";
    case 401:
      return "unauthenticated";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 422:
      return "validation_error";
    case 429:
      return "rate_limited";
    case 502:
      return "upstream_error";
    case 503:
      return "unavailable";
    case 500:
    default:
      return "request_failed";
  }
}

export interface EmailHubClientOptions {
  /** Worker origin, e.g. `https://email-hub.example.com`. Trailing slash optional. */
  baseUrl: string;
  /** Optional bearer API token (`eh_...`). */
  token?: string;
  /** Injectable fetch for tests and non-global environments. */
  fetch?: typeof fetch;
}

interface RequestOptions {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown | FormData;
}

/**
 * Dependency-light typed client over the Email Hub Hono API. It carries no
 * runtime dependencies (only type imports) and an injectable `fetch`, so it is
 * shared by the internal CLI, the future MCP server, and the browser. All
 * responses are validated against the shared `src/lib/api` types. The actor,
 * scopes, and Product/Domain + mailbox boundaries are never sent by the client
 * — the Worker derives them from the bearer token.
 */
export class EmailHubClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly fetch: typeof fetch;

  constructor(options: EmailHubClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    if (!this.baseUrl || !/^https?:\/\//i.test(this.baseUrl)) {
      throw new EmailHubError("baseUrl must be an absolute http(s) URL", 400);
    }
  }

  // ---- Reads ---------------------------------------------------------------

  async listMailboxes(filters?: {
    productDomainId?: string;
    mailboxId?: string;
  }): Promise<MailboxSummary[]> {
    return this.request("GET", "/api/mailboxes", {
      query: {
        productDomain: filters?.productDomainId,
        mailbox: filters?.mailboxId,
      },
    });
  }

  async listProductDomains(): Promise<ProductDomainSummary[]> {
    return this.request("GET", "/api/product-domains");
  }

  async listThreads(filters?: {
    mailbox?: string;
    productDomain?: string;
    view?: "inbox" | "sent" | "resolved";
    cursor?: string;
    limit?: number;
  }): Promise<ThreadListResponse> {
    return this.request("GET", "/api/threads", {
      query: {
        mailbox: filters?.mailbox,
        productDomain: filters?.productDomain,
        view: filters?.view,
        cursor: filters?.cursor,
        limit: filters?.limit,
      },
    });
  }

  /**
   * Returns the scoped thread counts for Inbox, Sent, and Resolved. Sent
   * intentionally overlaps with the other two views.
   */
  async getThreadCounts(filters?: {
    mailbox?: string;
    productDomain?: string;
  }): Promise<ThreadCounts> {
    return this.request("GET", "/api/threads/counts", {
      query: {
        mailbox: filters?.mailbox,
        productDomain: filters?.productDomain,
      },
    });
  }

  async searchThreads(input?: {
    q?: string;
    mailbox?: string;
    productDomain?: string;
    view?: "inbox" | "sent" | "resolved";
    cursor?: string;
    limit?: number;
  }): Promise<SearchResponse> {
    return this.request("GET", "/api/search", {
      query: {
        q: input?.q,
        mailbox: input?.mailbox,
        productDomain: input?.productDomain,
        view: input?.view,
        cursor: input?.cursor,
        limit: input?.limit,
      },
    });
  }

  async getThread(
    threadId: string,
    page?: { beforeSeq?: number; limit?: number },
  ): Promise<ThreadDetail> {
    return this.request("GET", `/api/threads/${encodeURIComponent(threadId)}`, {
      query: { beforeSeq: page?.beforeSeq, limit: page?.limit },
    });
  }

  /**
   * Reads per-recipient delivery status for a thread's outbound messages. The
   * server decides whether BCC recipients are included from the caller's grant
   * (Access users and `bcc:read` tokens); the client never requests it.
   */
  async getThreadDeliveries(threadId: string): Promise<DeliveryStatusResponse> {
    return this.request("GET", `/api/threads/${encodeURIComponent(threadId)}/deliveries`);
  }

  // ---- Commands ------------------------------------------------------------

  async markRead(threadId: string, read: boolean): Promise<{ stateRevision: number; contentRevision: number }> {
    return this.request("POST", `/api/threads/${encodeURIComponent(threadId)}/read`, {
      body: { read },
    });
  }

  /** Resolves (archives/closes) an active thread. */
  async resolveThread(threadId: string, stateRevision: number): Promise<ThreadStatusResponse> {
    return this.request("POST", `/api/threads/${encodeURIComponent(threadId)}/resolve`, {
      body: { stateRevision },
    });
  }

  /** Reopens a resolved thread back to active. */
  async reopenThread(threadId: string, stateRevision: number): Promise<ThreadStatusResponse> {
    return this.request("POST", `/api/threads/${encodeURIComponent(threadId)}/reopen`, {
      body: { stateRevision },
    });
  }

  async createDraft(
    threadId: string,
    basedOnContentRevision: number,
  ): Promise<DraftResponse> {
    return this.request("POST", `/api/threads/${encodeURIComponent(threadId)}/draft`, {
      body: { basedOnContentRevision },
    });
  }

  /** Submits a human-approved send intent. The client never fabricates an actor. */
  async sendReply(threadId: string, input: ReplyInput): Promise<SendIntentResult> {
    return this.request("POST", `/api/threads/${encodeURIComponent(threadId)}/send`, {
      body: input,
    });
  }

  /** Sends the first approved message in a new provisional conversation. */
  async compose(input: ComposeInput): Promise<ComposeResult> {
    return this.request("POST", "/api/compose", { body: input });
  }

  /**
   * Uploads an outbound attachment for a reply thread. Returns a typed handle
   * to include in `sendReply` or `prepareReply` requests.
   */
  async uploadThreadAttachment(threadId: string, file: File): Promise<AttachmentHandle> {
    const formData = new FormData();
    formData.append("file", file);
    return this.request("POST", `/api/threads/${encodeURIComponent(threadId)}/attachments`, {
      body: formData,
    });
  }

  /**
   * Uploads an outbound attachment for a new compose message. Returns a typed
   * handle to include in the `compose` request.
   */
  async uploadComposeAttachment(mailboxId: string, file: File): Promise<AttachmentHandle> {
    const formData = new FormData();
    formData.append("file", file);
    return this.request("POST", `/api/compose/${encodeURIComponent(mailboxId)}/attachments`, {
      body: formData,
    });
  }

  /**
   * Two-phase approval, phase one: prepares a human-approved reply and returns an
   * approval (intent) id, an exact preview, and an expiry. Does not send.
   */
  async prepareReply(
    threadId: string,
    input: Pick<ReplyInput, "body" | "basedOnContentRevision" | "latestMessageId" | "attachments">,
  ): Promise<PrepareReplyResult> {
    return this.request("POST", `/api/threads/${encodeURIComponent(threadId)}/prepare`, {
      body: input,
    });
  }

  /** Two-phase approval, phase two: confirms a prepared approval and sends it. */
  async confirmSend(threadId: string, intentId: string): Promise<SendIntentResult> {
    return this.request(
      "POST",
      `/api/threads/${encodeURIComponent(threadId)}/send-intents/${encodeURIComponent(intentId)}/confirm`,
      { body: { intentId } },
    );
  }

  async listSendIntents(threadId: string): Promise<Array<Record<string, unknown>>> {
    return this.request("GET", `/api/threads/${encodeURIComponent(threadId)}/send-intents`);
  }

  async resolveSendIntent(
    threadId: string,
    intentId: string,
    action: "cancel" | "reconcileAccepted" | "resubmit",
  ): Promise<{ state: string; messageId: string | null; providerMessageId: string | null }> {
    return this.request("POST", `/api/threads/${encodeURIComponent(threadId)}/send-intents/${encodeURIComponent(intentId)}/resolve`, {
      body: { action },
    });
  }

  // ---- Product/Domain + mailbox admin (config:manage) ----------------------

  async listAdminProductDomains(): Promise<AdminProductDomain[]> {
    return this.request("GET", "/api/admin/product-domains");
  }

  /**
   * Read-only operator guidance for the per-sending-domain Email Sending
   * event-subscription checklist. Never claims automation or verification and
   * exposes only counts/timestamps, never recipients or event bodies. An
   * optional `productDomainId` narrows the report to one Product/Domain (the
   * server also enforces the caller's token boundary).
   */
  async getDeliveryReadiness(input?: { productDomainId?: string }): Promise<AdminDeliveryReadinessResponse> {
    return this.request("GET", "/api/admin/delivery-readiness", {
      query: { productDomainId: input?.productDomainId },
    });
  }

  async getAdminProductDomain(id: string): Promise<AdminProductDomainDetail> {
    return this.request("GET", `/api/admin/product-domains/${encodeURIComponent(id)}`);
  }

  async createProductDomain(input: ProductDomainInput): Promise<{ id: string }> {
    return this.request("POST", "/api/admin/product-domains", { body: input });
  }

  async updateProductDomain(id: string, input: Partial<ProductDomainInput>): Promise<{ id: string }> {
    return this.request("PUT", `/api/admin/product-domains/${encodeURIComponent(id)}`, { body: input });
  }

  async deleteProductDomain(id: string): Promise<{ id: string }> {
    return this.request("DELETE", `/api/admin/product-domains/${encodeURIComponent(id)}`);
  }

  async listAdminMailboxes(): Promise<AdminMailbox[]> {
    return this.request("GET", "/api/admin/mailboxes");
  }

  async createMailbox(input: MailboxInput): Promise<{ id: string }> {
    return this.request("POST", "/api/admin/mailboxes", { body: input });
  }

  async updateMailbox(id: string, input: Partial<MailboxInput>): Promise<{ id: string }> {
    return this.request("PUT", `/api/admin/mailboxes/${encodeURIComponent(id)}`, { body: input });
  }

  async deleteMailbox(id: string): Promise<{ id: string }> {
    return this.request("DELETE", `/api/admin/mailboxes/${encodeURIComponent(id)}`);
  }

  // ---- Token management (tokens:manage) ------------------------------------

  async listTokens(): Promise<TokenSummary[]> {
    return this.request("GET", "/api/tokens");
  }

  /** Creates a token; the returned `secret` is shown exactly once. */
  async createToken(input: CreateTokenInput): Promise<CreateTokenResult> {
    return this.request("POST", "/api/tokens", { body: input });
  }

  async revokeToken(id: string): Promise<{ id: string }> {
    return this.request("DELETE", `/api/tokens/${encodeURIComponent(id)}`);
  }

  // ---- Transport -----------------------------------------------------------

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    options: Omit<RequestOptions, "method" | "path"> = {},
  ): Promise<T> {
    const url = new URL(path, `${this.baseUrl}/`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value === null || value === undefined || value === "") continue;
        url.searchParams.set(key, String(value));
      }
    }
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let body: string | FormData | undefined;
    if (options.body !== undefined) {
      if (options.body instanceof FormData) {
        body = options.body;
      } else {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(options.body);
      }
    }

    let response: Response;
    try {
      response = await this.fetch(url.toString(), { method, headers, body });
    } catch (error) {
      throw new EmailHubError(
        `Network error reaching ${this.baseUrl}`,
        0,
        error instanceof Error ? error.message : String(error),
      );
    }

    let payload: unknown = null;
    const text = await response.text();
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }

    if (!response.ok) {
      const message =
        (payload && typeof payload === "object" && "error" in payload &&
          typeof (payload as { error: unknown }).error === "string"
          ? (payload as { error: string }).error
          : response.statusText) || `Request failed (${response.status})`;
      throw new EmailHubError(message, response.status, payload);
    }
    return payload as T;
  }
}

export type { ApiScope, AuthBoundary };
