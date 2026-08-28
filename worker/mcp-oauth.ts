import {
  AuthorizationError,
  OAuthProvider,
  type AuthRequest,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

import type { ApiScope } from "../src/lib/token";
import {
  handleMcpRequest,
  MCP_SCOPES,
  type McpAccessProps,
  type McpApp,
} from "./mcp";

const AUTHORIZE_PATH = "/authorize";
const CALLBACK_PATH = "/callback";
const TOKEN_PATH = "/oauth/token";
const REGISTER_PATH = "/oauth/register";
const STATE_TTL_SECONDS = 10 * 60;
const CSRF_COOKIE = "__Host-email_hub_mcp_csrf";
const LOCAL_CSRF_COOKIE = "email_hub_mcp_csrf";

interface OAuthEnv extends Env {
  OAUTH_PROVIDER: OAuthHelpers;
}

interface PendingAccessState {
  request: AuthRequest;
  codeVerifier: string;
}

interface OAuthDependencies {
  fetch?: typeof fetch;
  verifyIdToken?: (token: string, env: Env) => Promise<JWTPayload>;
}

const jwksByUrl = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function noStoreHeaders(contentType: string): HeadersInit {
  return {
    "Cache-Control": "no-store",
    "Content-Type": contentType,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function randomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function hmac(value: string, secret: string): Promise<string> {
  if (new TextEncoder().encode(secret).byteLength < 32) {
    throw new Error("COOKIE_ENCRYPTION_KEY must contain at least 32 bytes");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
  let binary = "";
  for (const byte of signature) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function verifyHmac(value: string, signature: string, secret: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]+$/.test(signature)) return false;
  const expected = await hmac(value, secret);
  if (expected.length !== signature.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= expected.charCodeAt(index) ^ signature.charCodeAt(index);
  }
  return difference === 0;
}

async function createConsentState(request: AuthRequest, env: Env): Promise<string> {
  const id = crypto.randomUUID();
  await env.OAUTH_KV.put(`mcp:consent:${id}`, JSON.stringify(request), {
    expirationTtl: STATE_TTL_SECONDS,
  });
  return `${id}.${await hmac(id, env.COOKIE_ENCRYPTION_KEY)}`;
}

async function consumeConsentState(value: string, env: Env): Promise<AuthRequest> {
  const separator = value.lastIndexOf(".");
  if (separator <= 0) throw new Error("Invalid authorization state");
  const id = value.slice(0, separator);
  if (!/^[0-9a-f-]{36}$/i.test(id) || !await verifyHmac(
    id,
    value.slice(separator + 1),
    env.COOKIE_ENCRYPTION_KEY,
  )) throw new Error("Invalid authorization state");
  const key = `mcp:consent:${id}`;
  const stored = await env.OAUTH_KV.get(key);
  if (!stored) throw new Error("Invalid or expired authorization state");
  await env.OAUTH_KV.delete(key);
  const parsed = JSON.parse(stored) as AuthRequest;
  if (!parsed || typeof parsed.clientId !== "string" || typeof parsed.redirectUri !== "string") {
    throw new Error("Invalid authorization state");
  }
  return parsed;
}
function cookieValue(request: Request, name: string): string | null {
  const entries = (request.headers.get("Cookie") ?? "").split(";");
  for (const entry of entries) {
    const [key, ...rest] = entry.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

function isLocalRequest(request: Request): boolean {
  const hostname = new URL(request.url).hostname;
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

function csrfCookieName(request: Request): string {
  return isLocalRequest(request) ? LOCAL_CSRF_COOKIE : CSRF_COOKIE;
}

function csrfCookie(request: Request, value: string, maxAge: number): string {
  const secure = isLocalRequest(request) ? "" : "; Secure";
  return `${csrfCookieName(request)}=${value}; HttpOnly${secure}; Path=/; SameSite=Lax; Max-Age=${maxAge}`;
}

function withSetCookie(response: Response, cookie: string): Response {
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", cookie);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function grantedScopes(requested: string[]): ApiScope[] {
  const allowed = new Set<string>(MCP_SCOPES);
  return Array.from(new Set(requested.filter((scope): scope is ApiScope => allowed.has(scope))));
}

export function downscopeMcpAccessProps(
  value: unknown,
  requestedScope: string[],
): McpAccessProps {
  const identity = value as Partial<McpAccessProps> | null;
  if (
    !identity ||
    typeof identity.subject !== "string" || identity.subject.length === 0 || identity.subject.length > 1_024 ||
    typeof identity.email !== "string" || identity.email.length === 0 || identity.email.length > 320 ||
    typeof identity.name !== "string" || identity.name.length > 256
  ) throw new Error("Invalid MCP grant identity");
  return {
    subject: identity.subject,
    email: identity.email,
    name: identity.name,
    scopes: grantedScopes(requestedScope),
  };
}

function authorizationErrorResponse(error: AuthorizationError): Response {
  if (!error.redirectUri) {
    return new Response(error.description, { status: 400, headers: noStoreHeaders("text/plain; charset=utf-8") });
  }
  const redirect = new URL(error.redirectUri);
  redirect.searchParams.set("error", error.code);
  redirect.searchParams.set("error_description", error.description);
  if (error.state) redirect.searchParams.set("state", error.state);
  if (error.issuer) redirect.searchParams.set("iss", error.issuer);
  return Response.redirect(redirect, 302);
}

function renderConsent(
  request: Request,
  clientName: string,
  scopes: ApiScope[],
  sealedRequest: string,
  csrf: string,
): Response {
  const scopeItems = scopes.length > 0
    ? scopes.map((scope) => `<li><code>${escapeHtml(scope)}</code></li>`).join("")
    : "<li>No Email Hub permissions requested.</li>";
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize Email Hub</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:42rem;margin:4rem auto;padding:0 1.25rem;color:#171717}
main{border:1px solid #d4d4d4;border-radius:12px;padding:2rem}h1{margin-top:0}code{font-size:.9em}
.actions{display:flex;gap:.75rem;margin-top:1.5rem}button{padding:.65rem 1rem;border-radius:8px;border:1px solid #a3a3a3;background:white;cursor:pointer}
button[value=approve]{background:#171717;color:white;border-color:#171717}</style></head><body><main>
<h1>Authorize ${escapeHtml(clientName)}</h1><p>This MCP client is requesting access to Email Hub as your Cloudflare Access identity.</p>
<ul>${scopeItems}</ul><p>Sending still requires a separate confirmation for each prepared email.</p>
<form method="post" action="${AUTHORIZE_PATH}">
<input type="hidden" name="request" value="${escapeHtml(sealedRequest)}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="actions"><button type="submit" name="decision" value="deny">Deny</button><button type="submit" name="decision" value="approve">Authorize</button></div>
</form></main></body></html>`;
  const headers = new Headers(noStoreHeaders("text/html; charset=utf-8"));
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  headers.append("Set-Cookie", csrfCookie(request, csrf, STATE_TTL_SECONDS));
  return new Response(html, { headers });
}

function oauthRedirectError(request: AuthRequest, code: string, description: string): Response {
  const redirect = new URL(request.redirectUri);
  redirect.searchParams.set("error", code);
  redirect.searchParams.set("error_description", description);
  redirect.searchParams.set("state", request.state);
  if (request.issuer) redirect.searchParams.set("iss", request.issuer);
  return Response.redirect(redirect, 302);
}

function requiredHttpsUrl(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (url.protocol !== "https:") throw new Error(`${label} must use HTTPS`);
  return url;
}

function callbackUrl(env: Env): string {
  return new URL(CALLBACK_PATH, requiredMcpResource(env)).toString();
}

async function beginAccessLogin(request: AuthRequest, env: Env): Promise<Response> {
  const stateId = crypto.randomUUID();
  const codeVerifier = randomBase64Url();
  const challengeBytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier)),
  );
  let challengeBinary = "";
  for (const byte of challengeBytes) challengeBinary += String.fromCharCode(byte);
  const codeChallenge = btoa(challengeBinary)
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const pending: PendingAccessState = { request, codeVerifier };
  await env.OAUTH_KV.put(`mcp:access:${stateId}`, JSON.stringify(pending), {
    expirationTtl: STATE_TTL_SECONDS,
  });
  const state = `${stateId}.${await hmac(stateId, env.COOKIE_ENCRYPTION_KEY)}`;
  const authorize = requiredHttpsUrl(env.ACCESS_AUTHORIZATION_URL, "ACCESS_AUTHORIZATION_URL");
  authorize.searchParams.set("client_id", env.ACCESS_CLIENT_ID);
  authorize.searchParams.set("redirect_uri", callbackUrl(env));
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("scope", "openid email profile");
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("code_challenge", codeChallenge);
  authorize.searchParams.set("code_challenge_method", "S256");
  return Response.redirect(authorize, 302);
}

async function handleAuthorize(request: Request, env: OAuthEnv): Promise<Response> {
  if (request.method === "GET") {
    try {
      const oauthRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      const client = await env.OAUTH_PROVIDER.lookupClient(oauthRequest.clientId);
      if (!client) return new Response("Unknown OAuth client", { status: 400 });
      const scopes = grantedScopes(oauthRequest.scope);
      const consentState = await createConsentState(oauthRequest, env);
      return renderConsent(request, client.clientName ?? "MCP client", scopes, consentState, randomBase64Url());
    } catch (error) {
      if (error instanceof AuthorizationError) return authorizationErrorResponse(error);
      console.error("MCP authorization request failed");
      return new Response("Invalid authorization request", { status: 400, headers: noStoreHeaders("text/plain") });
    }
  }

  if (request.method === "POST") {
    try {
      const form = await request.formData();
      const sealed = form.get("request");
      const csrf = form.get("csrf");
      const decision = form.get("decision");
      if (typeof sealed !== "string" || typeof csrf !== "string") throw new Error("Missing authorization state");
      const cookie = cookieValue(request, csrfCookieName(request));
      if (!cookie || cookie.length !== csrf.length) throw new Error("Invalid CSRF token");
      let difference = 0;
      for (let index = 0; index < cookie.length; index += 1) difference |= cookie.charCodeAt(index) ^ csrf.charCodeAt(index);
      if (difference !== 0) throw new Error("Invalid CSRF token");
      const oauthRequest = await consumeConsentState(sealed, env);
      const clearCookie = csrfCookie(request, "", 0);
      if (decision !== "approve") {
        return withSetCookie(
          oauthRedirectError(oauthRequest, "access_denied", "The user denied this authorization request"),
          clearCookie,
        );
      }
      return withSetCookie(await beginAccessLogin(oauthRequest, env), clearCookie);
    } catch {
      return new Response("Invalid or expired authorization request", {
        status: 400,
        headers: noStoreHeaders("text/plain; charset=utf-8"),
      });
    }
  }

  return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
}

function issuerFromTokenEndpoint(env: Env): string {
  const tokenUrl = requiredHttpsUrl(env.ACCESS_TOKEN_URL, "ACCESS_TOKEN_URL");
  if (!tokenUrl.pathname.endsWith("/token")) throw new Error("ACCESS_TOKEN_URL must end in /token");
  tokenUrl.pathname = tokenUrl.pathname.slice(0, -"/token".length);
  tokenUrl.search = "";
  tokenUrl.hash = "";
  return tokenUrl.toString().replace(/\/$/, "");
}

async function verifyAccessIdToken(token: string, env: Env): Promise<JWTPayload> {
  const jwksUrl = requiredHttpsUrl(env.ACCESS_JWKS_URL, "ACCESS_JWKS_URL").toString();
  let jwks = jwksByUrl.get(jwksUrl);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(jwksUrl));
    jwksByUrl.set(jwksUrl, jwks);
  }
  const { payload } = await jwtVerify(token, jwks, {
    algorithms: ["RS256"],
    issuer: issuerFromTokenEndpoint(env),
    audience: env.ACCESS_CLIENT_ID,
  });
  return payload;
}

async function consumeAccessState(request: Request, env: Env): Promise<PendingAccessState> {
  const state = new URL(request.url).searchParams.get("state") ?? "";
  const separator = state.lastIndexOf(".");
  if (separator <= 0) throw new Error("Invalid state");
  const stateId = state.slice(0, separator);
  if (!/^[0-9a-f-]{36}$/i.test(stateId) || !await verifyHmac(
    stateId,
    state.slice(separator + 1),
    env.COOKIE_ENCRYPTION_KEY,
  )) throw new Error("Invalid state");
  const key = `mcp:access:${stateId}`;
  const stored = await env.OAUTH_KV.get(key);
  if (!stored) throw new Error("Invalid or expired state");
  await env.OAUTH_KV.delete(key);
  const parsed = JSON.parse(stored) as PendingAccessState;
  if (!parsed?.request || typeof parsed.codeVerifier !== "string") throw new Error("Invalid state");
  return parsed;
}

async function handleCallback(
  request: Request,
  env: OAuthEnv,
  dependencies: OAuthDependencies,
): Promise<Response> {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET" } });
  try {
    const pending = await consumeAccessState(request, env);
    const url = new URL(request.url);
    if (url.searchParams.has("error")) {
      return oauthRedirectError(pending.request, "access_denied", "Cloudflare Access denied authentication");
    }
    const code = url.searchParams.get("code");
    if (!code) throw new Error("Missing authorization code");
    const tokenEndpoint = requiredHttpsUrl(env.ACCESS_TOKEN_URL, "ACCESS_TOKEN_URL");
    const fetcher = dependencies.fetch ?? fetch;
    const tokenResponse = await fetcher(tokenEndpoint, {
      method: "POST",
      headers: { "Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.ACCESS_CLIENT_ID,
        client_secret: env.ACCESS_CLIENT_SECRET,
        code,
        grant_type: "authorization_code",
        redirect_uri: callbackUrl(env),
        code_verifier: pending.codeVerifier,
      }),
    });
    if (!tokenResponse.ok) throw new Error("Access token exchange failed");
    const tokenBody = await tokenResponse.json() as Record<string, unknown>;
    if (typeof tokenBody.id_token !== "string") throw new Error("Access did not return an ID token");
    const claims = await (dependencies.verifyIdToken ?? verifyAccessIdToken)(tokenBody.id_token, env);
    const subject = typeof claims.sub === "string" ? claims.sub : "";
    const email = typeof claims.email === "string" ? claims.email.toLowerCase() : "";
    const name = typeof claims.name === "string" && claims.name ? claims.name : email;
    if (!subject || subject.length > 1_024 || !email || email.length > 320 || name.length > 256) {
      throw new Error("Access identity is missing or exceeds required claim bounds");
    }
    const scopes = grantedScopes(pending.request.scope);
    const props: McpAccessProps = { subject, email, name, scopes };
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: pending.request,
      userId: subject,
      metadata: { label: email },
      scope: scopes,
      props,
    });
    return Response.redirect(redirectTo, 302);
  } catch (error) {
    console.error("MCP Access callback failed", {
      error: error instanceof Error ? error.message : "Unknown error",
    });
    return new Response("Authentication failed", {
      status: 400,
      headers: noStoreHeaders("text/plain; charset=utf-8"),
    });
  }
}

export async function handleMcpOAuthRequest(
  request: Request,
  env: OAuthEnv,
  dependencies: OAuthDependencies = {},
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === AUTHORIZE_PATH) return handleAuthorize(request, env);
  if (pathname === CALLBACK_PATH) return handleCallback(request, env, dependencies);
  return new Response("Not found", { status: 404 });
}

export function requiredMcpResource(env: Env): URL {
  let resource: URL;
  try {
    resource = new URL(env.MCP_SERVER_URL);
  } catch {
    throw new Error("MCP_SERVER_URL is not a valid URL");
  }
  const localHttp = env.AUTH_MODE === "local" && resource.protocol === "http:" &&
    ["localhost", "127.0.0.1", "::1"].includes(resource.hostname);
  if ((resource.protocol !== "https:" && !localHttp) || resource.pathname !== "/mcp" || resource.search || resource.hash) {
    throw new Error("MCP_SERVER_URL must be the exact HTTPS /mcp URL (HTTP is allowed only for loopback local mode)");
  }
  return resource;
}

export function isMcpOAuthPath(pathname: string): boolean {
  return pathname === "/mcp" || pathname.startsWith("/mcp/") ||
    pathname === AUTHORIZE_PATH || pathname === CALLBACK_PATH ||
    pathname.startsWith("/oauth/") || pathname.startsWith("/.well-known/");
}

export function createMcpOAuthProvider(resource: URL, app: McpApp): OAuthProvider<Env> {
  const apiHandler = {
    fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
      handleMcpRequest(request, env, ctx, app),
  };
  const defaultHandler = {
    fetch: (request: Request, env: Env) =>
      handleMcpOAuthRequest(request, env as OAuthEnv),
  };
  return new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler,
    defaultHandler,
    authorizeEndpoint: AUTHORIZE_PATH,
    tokenEndpoint: TOKEN_PATH,
    clientRegistrationEndpoint: REGISTER_PATH,
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 60 * 60,
    // Re-run the Access policy regularly instead of allowing a local refresh
    // grant to outlive an identity or group-membership revocation upstream.
    refreshTokenTTL: 0,
    tokenExchangeCallback: ({ props, requestedScope }) => ({
      accessTokenProps: downscopeMcpAccessProps(props, requestedScope),
    }),
    scopesSupported: [...MCP_SCOPES],
    resourceMetadata: {
      resource: resource.toString(),
      authorization_servers: [resource.origin],
      scopes_supported: [...MCP_SCOPES],
      bearer_methods_supported: ["header"],
      resource_name: "Email Hub MCP",
    },
  });
}
