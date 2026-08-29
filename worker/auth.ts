import {
  createLocalJWKSet,
  createRemoteJWKSet,
  jwtVerify,
  type CompactJWSHeaderParameters,
  type FlattenedJWSInput,
  type GetKeyFunction,
  type JWTPayload,
} from "jose";
import type { Context } from "hono";

/**
 * The verified identity of the caller. This is derived exclusively from a
 * validated Cloudflare Access JWT (or the explicit local development bypass).
 * The `Cf-Access-Authenticated-User-Email` header is never trusted on its own.
 */
export interface AccessIdentity {
  subject: string;
  email: string;
}

/**
 * How `/api/*` requests are authenticated. Production must run in `access`
 * mode; local development may opt into `local` mode. `off` is the fail-closed
 * default and is used whenever `AUTH_MODE` is missing or unknown.
 */
export type AuthMode = "local" | "access" | "off";

/**
 * Runtime configuration for authenticating requests. Production defaults are
 * always closed; authentication fails unless a team domain and audience are
 * configured and a valid Access JWT is presented.
 */
export interface AccessAuthConfig {
  mode: AuthMode;
  /** The Cloudflare Access team domain, e.g. `https://team.cloudflareaccess.com`. Used as the JWT issuer. */
  teamDomain: string;
  /** The Cloudflare Access application AUD tag. */
  audience: string;
}

export type AccessAuthFailure =
  | "missing-config"
  | "missing-token"
  | "invalid-token"
  | "bypass-not-allowed";

export class AccessAuthError extends Error {
  constructor(
    public readonly failure: AccessAuthFailure,
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * Returns true only for loopback hosts. Ports and IPv6 brackets are stripped
 * before comparison. Any other host (including any routable address) is false.
 */
export function isLoopbackHost(host: string | null | undefined): boolean {
  if (!host) return false;
  let candidate = host.trim().toLowerCase();
  if (candidate.startsWith("[")) {
    const end = candidate.indexOf("]");
    candidate = end >= 0 ? candidate.slice(1, end) : candidate;
  } else {
    const colon = candidate.indexOf(":");
    if (colon >= 0) candidate = candidate.slice(0, colon);
  }
  return LOOPBACK_HOSTS.has(candidate);
}

/** Strips whitespace and any trailing slashes from a team domain. */
export function normalizeTeamDomain(domain: string): string {
  return domain.trim().replace(/\/+$/, "");
}

function teamDomainOrigin(domain: string): string | null {
  try {
    const url = new URL(normalizeTeamDomain(domain));
    if (url.protocol !== "https:" || url.username || url.password || url.origin === "null") return null;
    return url.origin;
  } catch {
    return null;
  }
}

export type GetAccessKeys = GetKeyFunction<CompactJWSHeaderParameters, FlattenedJWSInput>;

/**
 * A verifier that validates a Cloudflare Access JWT using jose, binding the
 * issuer to the team domain and the audience to the application AUD tag. The
 * key source is injectable so tests can use local key material instead of the
 * remote Access certificate endpoint.
 */
export interface AccessVerifier {
  verify(token: string): Promise<AccessIdentity>;
}

export function createAccessVerifier(
  config: AccessAuthConfig,
  getKeys?: GetAccessKeys,
): AccessVerifier {
  const teamDomain = teamDomainOrigin(config.teamDomain);
  if (!teamDomain) {
    throw new AccessAuthError("missing-config", "Authentication is not configured", 500);
  }
  const accessKeys = getKeys ?? createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));

  return {
    async verify(token: string): Promise<AccessIdentity> {
      const { payload } = await jwtVerify(token, accessKeys, {
        algorithms: ["RS256"],
        issuer: teamDomain,
        audience: config.audience,
      });
      const subject = typeof payload.sub === "string" ? payload.sub : "";
      const email = typeof payload.email === "string" ? payload.email : "";
      if (!subject || !email) {
        throw new AccessAuthError("invalid-token", "Invalid token: missing identity", 403);
      }
      return { subject, email };
    },
  };
}

export type AuthOutcome =
  | { ok: true; identity: AccessIdentity }
  | { ok: false; failure: AccessAuthFailure; status: number; message: string };

const LOCAL_IDENTITY: AccessIdentity = { subject: "local-bypass", email: "local@localhost" };

/**
 * Authenticates an incoming request. Fails closed:
 * - if `AUTH_MODE` is missing or unknown,
 * - if the local bypass is enabled but the request is not from a loopback host,
 * - if Access configuration is missing or malformed,
 * - if the Access JWT is missing or invalid.
 *
 * Local mode is checked before Access configuration so the bypass works without
 * `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD`. The identity comes only from the validated
 * JWT; the `Cf-Access-Authenticated-User-Email` header is never trusted alone.
 */
export async function authenticateRequest(
  config: AccessAuthConfig,
  request: Request,
  verifier?: AccessVerifier,
): Promise<AuthOutcome> {
  if (config.mode === "local") {
    if (isLoopbackHost(new URL(request.url).hostname)) {
      return { ok: true, identity: LOCAL_IDENTITY };
    }
    return {
      ok: false,
      failure: "bypass-not-allowed",
      status: 403,
      message: "Local authentication bypass is not allowed for this host",
    };
  }

  if (config.mode !== "access") {
    return {
      ok: false,
      failure: "missing-config",
      status: 500,
      message: "Authentication is not configured",
    };
  }

  const teamDomain = teamDomainOrigin(config.teamDomain);
  if (!teamDomain || !config.audience) {
    return {
      ok: false,
      failure: "missing-config",
      status: 500,
      message: "Authentication is not configured",
    };
  }

  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) {
    return { ok: false, failure: "missing-token", status: 401, message: "Missing access token" };
  }

  let activeVerifier: AccessVerifier;
  try {
    activeVerifier = verifier ?? createAccessVerifier({ ...config, teamDomain });
  } catch {
    return {
      ok: false,
      failure: "missing-config",
      status: 500,
      message: "Authentication is not configured",
    };
  }
  try {
    const identity = await activeVerifier.verify(token);
    return { ok: true, identity };
  } catch {
    return { ok: false, failure: "invalid-token", status: 403, message: "Invalid access token" };
  }
}

/**
 * Builds a Hono middleware that protects a route. The verifier can be injected
 * for tests. On success the identity is stored in the `actor` context variable.
 * The config is resolved from the typed Worker environment on each request so
 * bindings and local variables (`.env`) are honored.
 */
export function createAuthMiddleware(
  getConfig: (env: Env) => AccessAuthConfig,
  verifier?: AccessVerifier,
) {
  return async (context: Context<{ Bindings: Env; Variables: { actor: AccessIdentity } }>, next: () => Promise<void>) => {
    const outcome = await authenticateRequest(getConfig(context.env), context.req.raw, verifier);
    if (!outcome.ok) {
      return context.json({ error: outcome.message }, outcome.status as 401 | 403 | 500);
    }
    context.set("actor", outcome.identity);
    await next();
  };
}

/**
 * Resolves the auth configuration from the typed Worker environment bindings.
 * `AUTH_MODE` selects local bypass vs. Access JWT verification. Production
 * defaults never enable the local bypass: missing or unknown `AUTH_MODE` maps
 * to the fail-closed `off` mode.
 */
export function resolveAuthConfig(env: Env): AccessAuthConfig {
  const rawMode = String(env.AUTH_MODE ?? "").trim().toLowerCase();
  const mode: AuthMode = rawMode === "local" ? "local" : rawMode === "access" ? "access" : "off";
  return {
    mode,
    teamDomain: normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN ?? ""),
    audience: env.ACCESS_AUD ?? "",
  };
}
