import { describe, expect, it, vi } from "vitest";
import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";

import {
  createMcpOAuthProvider,
  downscopeMcpAccessProps,
  handleMcpOAuthRequest,
  isMcpOAuthPath,
  requiredMcpResource,
} from "./mcp-oauth";

class MemoryKv {
  readonly values = new Map<string, string>();
  async get(key: string): Promise<string | null> { return this.values.get(key) ?? null; }
  async put(key: string, value: string): Promise<void> { this.values.set(key, value); }
  async delete(key: string): Promise<void> { this.values.delete(key); }
}

function makeEnv(overrides: Record<string, unknown> = {}) {
  return {
    AUTH_MODE: "access",
    MCP_SERVER_URL: "https://mail.example.com/mcp",
    ACCESS_CLIENT_ID: "access-client-id",
    ACCESS_CLIENT_SECRET: "access-client-secret",
    ACCESS_TOKEN_URL: "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/access-client-id/token",
    ACCESS_AUTHORIZATION_URL: "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/access-client-id/authorization",
    ACCESS_JWKS_URL: "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/access-client-id/jwks",
    COOKIE_ENCRYPTION_KEY: "a".repeat(64),
    OAUTH_KV: new MemoryKv() as unknown as KVNamespace,
    ...overrides,
  } as unknown as Env & { OAUTH_PROVIDER: OAuthHelpers };
}

const oauthRequest: AuthRequest = {
  responseType: "code",
  clientId: "mcp-client",
  redirectUri: "https://client.example.com/callback",
  scope: ["threads:read", "send:approve", "unknown:scope"],
  state: "client-state",
  codeChallenge: "client-code-challenge",
  codeChallengeMethod: "S256",
  resource: "https://mail.example.com/mcp",
  issuer: "https://mail.example.com",
};

function hidden(html: string, name: string): string {
  const match = new RegExp(`name="${name}" value="([^"]+)"`).exec(html);
  expect(match).toBeTruthy();
  return match![1];
}

describe("MCP Access OAuth", () => {
  it("pins the exact MCP resource and recognizes only OAuth/MCP routes", () => {
    expect(requiredMcpResource(makeEnv()).toString()).toBe("https://mail.example.com/mcp");
    expect(() => requiredMcpResource(makeEnv({ MCP_SERVER_URL: "https://mail.example.com/api" }))).toThrow();
    expect(() => requiredMcpResource(makeEnv({ MCP_SERVER_URL: "http://mail.example.com/mcp" }))).toThrow();
    expect(requiredMcpResource(makeEnv({
      AUTH_MODE: "local",
      MCP_SERVER_URL: "http://127.0.0.1:5173/mcp",
    })).toString()).toBe("http://127.0.0.1:5173/mcp");
    for (const path of ["/mcp", "/authorize", "/callback", "/oauth/token", "/.well-known/oauth-protected-resource/mcp"]) {
      expect(isMcpOAuthPath(path)).toBe(true);
    }
    expect(isMcpOAuthPath("/api/threads")).toBe(false);
  });

  it("uses the issued token's narrowed scopes rather than the broader grant", () => {
    expect(downscopeMcpAccessProps({
      subject: "user",
      email: "user@example.com",
      name: "User",
      scopes: ["threads:read", "send:approve"],
    }, ["threads:read"])).toEqual({
      subject: "user",
      email: "user@example.com",
      name: "User",
      scopes: ["threads:read"],
    });
  });

  it("serves standards-based OAuth discovery before MCP protocol handling", async () => {
    const provider = createMcpOAuthProvider(requiredMcpResource(makeEnv()), {
      fetch: () => new Response("should not reach app"),
    });
    const env = makeEnv();
    const ctx = { props: {} } as unknown as ExecutionContext;
    const unauthorized = await provider.fetch(new Request("https://mail.example.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }), env, ctx);
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://mail.example.com/.well-known/oauth-protected-resource/mcp"',
    );
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const apiTokenAttempt = await provider.fetch(new Request("https://mail.example.com/mcp", {
      method: "POST",
      headers: { authorization: "Bearer eh_not_an_mcp_oauth_token" },
    }), env, ctx);
    warning.mockRestore();
    expect(apiTokenAttempt.status).toBe(401);

    const metadata = await provider.fetch(
      new Request("https://mail.example.com/.well-known/oauth-protected-resource/mcp"),
      env,
      ctx,
    );
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({
      resource: "https://mail.example.com/mcp",
      authorization_servers: ["https://mail.example.com"],
      scopes_supported: ["threads:read", "threads:write", "draft:create", "send:approve"],
      bearer_methods_supported: ["header"],
    });

    const authorizationMetadata = await provider.fetch(
      new Request("https://mail.example.com/.well-known/oauth-authorization-server"),
      env,
      ctx,
    );
    const authorization = await authorizationMetadata.json() as {
      grant_types_supported: string[];
      code_challenge_methods_supported: string[];
      client_id_metadata_document_supported: boolean;
    };
    expect(authorization.code_challenge_methods_supported).toEqual(["S256"]);
    expect(authorization.client_id_metadata_document_supported).toBe(true);
  });

  it("requires consent, uses Access PKCE, and completes with verified Access identity", async () => {
    const completeAuthorization = vi.fn(async () => ({
      redirectTo: "https://client.example.com/callback?code=worker-code&state=client-state",
    }));
    const helpers = {
      parseAuthRequest: vi.fn(async () => oauthRequest),
      lookupClient: vi.fn(async () => ({
        clientId: "mcp-client",
        clientName: "Test MCP Client",
        redirectUris: [oauthRequest.redirectUri],
      })),
      completeAuthorization,
    } as unknown as OAuthHelpers;
    const env = makeEnv({ OAUTH_PROVIDER: helpers });

    const consent = await handleMcpOAuthRequest(
      new Request("https://mail.example.com/authorize?client_id=mcp-client"),
      env,
    );
    expect(consent.status).toBe(200);
    expect(consent.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const html = await consent.text();
    expect(html).toContain("Test MCP Client");
    expect(html).toContain("threads:read");
    expect(html).not.toContain("unknown:scope");
    const sealedRequest = hidden(html, "request");
    const csrf = hidden(html, "csrf");
    const cookie = consent.headers.get("set-cookie")!.split(";")[0];

    const approve = await handleMcpOAuthRequest(new Request("https://mail.example.com/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ request: sealedRequest, csrf, decision: "approve" }),
    }), env);
    expect(approve.status).toBe(302);
    const accessUrl = new URL(approve.headers.get("location")!);
    expect(accessUrl.origin).toBe("https://team.cloudflareaccess.com");
    expect(accessUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(accessUrl.searchParams.get("redirect_uri")).toBe("https://mail.example.com/callback");
    expect(approve.headers.get("set-cookie")).toContain("Max-Age=0");

    const tokenFetch = vi.fn(async () => Response.json({ id_token: "access-id-token" }));
    const callbackUrl = `https://mail.example.com/callback?code=access-code&state=${encodeURIComponent(accessUrl.searchParams.get("state")!)}`;
    const dependencies = {
      fetch: tokenFetch as typeof fetch,
      verifyIdToken: async () => ({
        sub: "access-subject",
        email: "User@Example.com",
        name: "Access User",
      }),
    };
    const callback = await handleMcpOAuthRequest(new Request(callbackUrl), env, dependencies);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toContain("worker-code");
    expect(tokenFetch).toHaveBeenCalledOnce();
    expect(completeAuthorization).toHaveBeenCalledWith(expect.objectContaining({
      userId: "access-subject",
      scope: ["threads:read", "send:approve"],
      props: {
        subject: "access-subject",
        email: "user@example.com",
        name: "Access User",
        scopes: ["threads:read", "send:approve"],
      },
    }));

    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const replay = await handleMcpOAuthRequest(new Request(callbackUrl), env, dependencies);
    errorLog.mockRestore();
    expect(replay.status).toBe(400);
    expect(completeAuthorization).toHaveBeenCalledTimes(1);
  });

  it("rejects a forged consent state without redirecting to Access", async () => {
    const env = makeEnv({
      OAUTH_PROVIDER: {
        parseAuthRequest: async () => oauthRequest,
        lookupClient: async () => ({ clientId: "mcp-client", redirectUris: [oauthRequest.redirectUri] }),
      } as unknown as OAuthHelpers,
    });
    const response = await handleMcpOAuthRequest(new Request("https://mail.example.com/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: `${CSRF_COOKIE_FOR_TEST()}=csrf`,
      },
      body: new URLSearchParams({ request: "forged.value", csrf: "csrf", decision: "approve" }),
    }), env);
    expect(response.status).toBe(400);
  });
});

function CSRF_COOKIE_FOR_TEST(): string {
  return "__Host-email_hub_mcp_csrf";
}
