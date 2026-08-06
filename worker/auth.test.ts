import { Hono } from "hono";
import {
  exportJWK,
  generateKeyPair,
  SignJWT,
  createLocalJWKSet,
  type JWK,
  type JWTPayload,
} from "jose";
import { beforeAll, describe, expect, it } from "vitest";

import {
  authenticateRequest,
  createAccessVerifier,
  createAuthMiddleware,
  isLoopbackHost,
  normalizeTeamDomain,
  resolveAuthConfig,
  type AccessAuthConfig,
  type AccessIdentity,
} from "./auth";

const TEAM_DOMAIN = "https://team.example.cloudflareaccess.com";
const AUDIENCE = "9a1b2c3d4e5f678901234567abcdef0123456789";

function makeConfig(overrides: Partial<AccessAuthConfig> = {}): AccessAuthConfig {
  return {
    mode: "access",
    teamDomain: TEAM_DOMAIN,
    audience: AUDIENCE,
    ...overrides,
  };
}

describe("isLoopbackHost", () => {
  it("accepts localhost, 127.0.0.1 and [::1]", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("localhost:5173")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.0.0.1:8787")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("[::1]:5173")).toBe(true);
  });

  it("rejects routable and other hosts", () => {
    expect(isLoopbackHost("example.com")).toBe(false);
    expect(isLoopbackHost("192.168.1.10")).toBe(false);
    expect(isLoopbackHost("10.0.0.5")).toBe(false);
    expect(isLoopbackHost(null)).toBe(false);
    expect(isLoopbackHost(undefined)).toBe(false);
  });
});

describe("normalizeTeamDomain", () => {
  it("strips whitespace and trailing slashes", () => {
    expect(normalizeTeamDomain("https://team.example.com/")).toBe("https://team.example.com");
    expect(normalizeTeamDomain(" https://team.example.com/// ")).toBe("https://team.example.com");
    expect(normalizeTeamDomain("https://team.example.com")).toBe("https://team.example.com");
  });
});

describe("resolveAuthConfig", () => {
  function makeEnv(overrides: Partial<Record<string, string>> = {}): Env {
    return {
      MAIL_OBJECTS: {} as R2Bucket,
      DB: {} as D1Database,
      EMAIL: {} as SendEmail,
      AI: {} as Ai,
      AI_MODEL: "@cf/zai-org/glm-5.2",
      SEND_ENABLED: "false",
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
      EMAIL_SECRET: "secret",
      AUTH_MODE: "access",
      EmailAgent: {} as DurableObjectNamespace,
      ...overrides,
    } as Env;
  }

  it("fails closed (mode off) when AUTH_MODE is missing or unknown", () => {
    expect(resolveAuthConfig(makeEnv({ AUTH_MODE: "" })).mode).toBe("off");
    expect(resolveAuthConfig(makeEnv({ AUTH_MODE: "something-else" })).mode).toBe("off");
  });

  it("maps AUTH_MODE local and access correctly", () => {
    expect(resolveAuthConfig(makeEnv({ AUTH_MODE: "local" })).mode).toBe("local");
    expect(resolveAuthConfig(makeEnv({ AUTH_MODE: "access" })).mode).toBe("access");
    expect(resolveAuthConfig(makeEnv({ AUTH_MODE: "ACCESS" })).mode).toBe("access");
  });

  it("reads Access vars and normalizes the team domain", () => {
    const config = resolveAuthConfig(
      makeEnv({ ACCESS_TEAM_DOMAIN: "https://team.example.com/", ACCESS_AUD: "aud-1" }),
    );
    expect(config.teamDomain).toBe("https://team.example.com");
    expect(config.audience).toBe("aud-1");
  });
});

describe("Cloudflare Access JWT verification", () => {
  let publicJwk: JWK;
  let privateKey: CryptoKey;
  let getKeys: ReturnType<typeof createLocalJWKSet>;
  const KID = "test-access-key";

  beforeAll(async () => {
    const { publicKey, privateKey: privateKeyValue } = await generateKeyPair("RS256");
    privateKey = privateKeyValue;
    publicJwk = await exportJWK(publicKey);
    publicJwk.kid = KID;
    publicJwk.alg = "RS256";
    getKeys = createLocalJWKSet({ keys: [publicJwk] });
  });

  function signToken(
    payload: JWTPayload,
    overrides: { issuer?: string; audience?: string } = {},
    email: string | null = "alice@example.com",
  ) {
    const claims: JWTPayload = {};
    if (email !== null) claims.email = email;
    return new SignJWT({ ...claims, ...payload })
      .setProtectedHeader({ alg: "RS256", kid: KID })
      .setSubject("alice@example.com")
      .setIssuedAt()
      .setIssuer(overrides.issuer ?? TEAM_DOMAIN)
      .setAudience(overrides.audience ?? AUDIENCE)
      .setExpirationTime("5m")
      .sign(privateKey);
  }

  it("accepts a valid token signed by the team domain key", async () => {
    const verifier = createAccessVerifier(makeConfig(), getKeys);
    const token = await signToken({});
    const identity = await verifier.verify(token);
    expect(identity.subject).toBe("alice@example.com");
    expect(identity.email).toBe("alice@example.com");
  });

  it("accepts a team domain with a trailing slash (normalized)", async () => {
    const verifier = createAccessVerifier(makeConfig({ teamDomain: `${TEAM_DOMAIN}/` }), getKeys);
    const token = await signToken({});
    await expect(verifier.verify(token)).resolves.toBeDefined();
  });

  it("rejects a token signed by a key not in the JWKS (invalid signature)", async () => {
    const { privateKey: roguePrivate } = await generateKeyPair("RS256");
    const verifier = createAccessVerifier(makeConfig(), getKeys);

    const token = await new SignJWT({ email: "mallory@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: KID })
      .setSubject("mallory@example.com")
      .setIssuedAt()
      .setIssuer(TEAM_DOMAIN)
      .setAudience(AUDIENCE)
      .setExpirationTime("5m")
      .sign(roguePrivate);

    await expect(verifier.verify(token)).rejects.toThrow();
  });

  it("rejects a token with the wrong issuer", async () => {
    const verifier = createAccessVerifier(makeConfig(), getKeys);
    const token = await signToken({}, { issuer: "https://evil.example.cloudflareaccess.com" });
    await expect(verifier.verify(token)).rejects.toThrow();
  });

  it("rejects a token with the wrong audience", async () => {
    const verifier = createAccessVerifier(makeConfig(), getKeys);
    const token = await signToken({}, { audience: "some-other-app" });
    await expect(verifier.verify(token)).rejects.toThrow();
  });

  it("rejects an expired token", async () => {
    const verifier = createAccessVerifier(makeConfig(), getKeys);
    const token = await new SignJWT({ email: "alice@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: KID })
      .setSubject("alice@example.com")
      .setIssuedAt()
      .setIssuer(TEAM_DOMAIN)
      .setAudience(AUDIENCE)
      .setExpirationTime("-1h")
      .sign(privateKey);
    await expect(verifier.verify(token)).rejects.toThrow();
  });

  it("rejects a token missing the email claim", async () => {
    const verifier = createAccessVerifier(makeConfig(), getKeys);
    const token = await signToken({}, {}, null);
    await expect(verifier.verify(token)).rejects.toThrow();
  });
});

describe("authenticateRequest (middleware-facing)", () => {
  let getKeys: ReturnType<typeof createLocalJWKSet>;
  let privateKey: CryptoKey;
  const KID = "req-access-key";

  beforeAll(async () => {
    const { publicKey, privateKey: privateKeyValue } = await generateKeyPair("RS256");
    privateKey = privateKeyValue;
    const publicJwk = (await exportJWK(publicKey)) as JWK;
    publicJwk.kid = KID;
    publicJwk.alg = "RS256";
    getKeys = createLocalJWKSet({ keys: [publicJwk] });
  });

  function signToken(payload: JWTPayload = {}) {
    return new SignJWT({ email: "bob@example.com", ...payload })
      .setProtectedHeader({ alg: "RS256", kid: KID })
      .setSubject("bob@example.com")
      .setIssuedAt()
      .setIssuer(TEAM_DOMAIN)
      .setAudience(AUDIENCE)
      .setExpirationTime("5m")
      .sign(privateKey);
  }

  it("fails closed when AUTH_MODE is off", async () => {
    const request = new Request("http://localhost/api/threads", {
      headers: { "cf-access-jwt-assertion": await signToken() },
    });
    const outcome = await authenticateRequest(makeConfig({ mode: "off" }), request);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.failure).toBe("missing-config");
      expect(outcome.status).toBe(500);
    }
  });

  it("fails closed when Access config is missing", async () => {
    const request = new Request("http://localhost/api/threads", {
      headers: { "cf-access-jwt-assertion": await signToken() },
    });
    const outcome = await authenticateRequest(makeConfig({ teamDomain: "", audience: "" }), request);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.failure).toBe("missing-config");
      expect(outcome.status).toBe(500);
    }
  });

  it("fails closed with a controlled response when Access config is malformed", async () => {
    const request = new Request("http://localhost/api/threads", {
      headers: { "cf-access-jwt-assertion": await signToken() },
    });
    const outcome = await authenticateRequest(makeConfig({ teamDomain: "not-a-url" }), request);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.failure).toBe("missing-config");
      expect(outcome.status).toBe(500);
    }
  });

  it("rejects a non-HTTPS Access team domain as malformed configuration", async () => {
    const outcome = await authenticateRequest(
      makeConfig({ teamDomain: "http://team.example.cloudflareaccess.com" }),
      new Request("http://localhost/api/threads", {
        headers: { "cf-access-jwt-assertion": await signToken() },
      }),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.failure).toBe("missing-config");
      expect(outcome.status).toBe(500);
    }
  });

  it("fails closed when the token is missing", async () => {
    const outcome = await authenticateRequest(makeConfig(), new Request("http://localhost/api/threads"));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.failure).toBe("missing-token");
      expect(outcome.status).toBe(401);
    }
  });

  it("fails closed when the token is invalid", async () => {
    const request = new Request("http://localhost/api/threads", {
      headers: { "cf-access-jwt-assertion": "not-a-jwt" },
    });
    const outcome = await authenticateRequest(makeConfig(), request, createAccessVerifier(makeConfig(), getKeys));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.failure).toBe("invalid-token");
      expect(outcome.status).toBe(403);
    }
  });

  it("accepts a valid token and returns the verified identity", async () => {
    const request = new Request("http://localhost/api/threads", {
      headers: { "cf-access-jwt-assertion": await signToken() },
    });
    const outcome = await authenticateRequest(makeConfig(), request, createAccessVerifier(makeConfig(), getKeys));
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.identity.subject).toBe("bob@example.com");
      expect(outcome.identity.email).toBe("bob@example.com");
    }
  });

  it("never trusts a forged Cf-Access-Authenticated-User-Email header", async () => {
    const request = new Request("http://localhost/api/threads", {
      headers: {
        "cf-access-jwt-assertion": await signToken(),
        "cf-access-authenticated-user-email": "admin@example.com",
      },
    });
    const outcome = await authenticateRequest(makeConfig(), request, createAccessVerifier(makeConfig(), getKeys));
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.identity.email).toBe("bob@example.com");
    }
  });

  it("allows the local bypass for a loopback host even without Access config", async () => {
    const request = new Request("http://localhost:5173/api/threads");
    const outcome = await authenticateRequest(makeConfig({ mode: "local", teamDomain: "", audience: "" }), request);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.identity.subject).toBe("local-bypass");
      expect(outcome.identity.email).toBe("local@localhost");
    }
  });

  it("denies the local bypass for a non-loopback host even when enabled", async () => {
    const request = new Request("https://app.example.com/api/threads");
    const outcome = await authenticateRequest(makeConfig({ mode: "local" }), request);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.failure).toBe("bypass-not-allowed");
      expect(outcome.status).toBe(403);
    }
  });
});

describe("createAuthMiddleware", () => {
  let getKeys: ReturnType<typeof createLocalJWKSet>;
  let privateKey: CryptoKey;
  const KID = "middleware-key";

  beforeAll(async () => {
    const { publicKey, privateKey: privateKeyValue } = await generateKeyPair("RS256");
    privateKey = privateKeyValue;
    const publicJwk = (await exportJWK(publicKey)) as JWK;
    publicJwk.kid = KID;
    publicJwk.alg = "RS256";
    getKeys = createLocalJWKSet({ keys: [publicJwk] });
  });

  function signToken() {
    return new SignJWT({ email: "carol@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: KID })
      .setSubject("carol@example.com")
      .setIssuedAt()
      .setIssuer(TEAM_DOMAIN)
      .setAudience(AUDIENCE)
      .setExpirationTime("5m")
      .sign(privateKey);
  }

  it("blocks /api routes without a valid token", async () => {
    const app = new Hono<{ Bindings: Env; Variables: { actor: AccessIdentity } }>();
    app.use("/*", createAuthMiddleware(() => makeConfig()));
    app.get("/api/threads", (context) => context.json({ ok: true, actor: context.get("actor") }));

    const missing = await app.request("http://localhost/api/threads");
    expect(missing.status).toBe(401);

    const invalid = await app.request("http://localhost/api/threads", {
      headers: { "cf-access-jwt-assertion": "garbage" },
    });
    expect(invalid.status).toBe(403);
  });

  it("returns a controlled 500 when Access config is malformed", async () => {
    const app = new Hono<{ Bindings: Env; Variables: { actor: AccessIdentity } }>();
    app.use("/*", createAuthMiddleware(() => makeConfig({ teamDomain: "not-a-url" })));
    app.get("/api/threads", (context) => context.json({ ok: true }));

    const response = await app.request("http://localhost/api/threads", {
      headers: { "cf-access-jwt-assertion": "garbage" },
    });
    expect(response.status).toBe(500);
  });

  it("accepts a valid token and exposes the verified actor", async () => {
    const app = new Hono<{ Bindings: Env; Variables: { actor: AccessIdentity } }>();
    app.use(
      "/*",
      createAuthMiddleware(() => makeConfig(), createAccessVerifier(makeConfig(), getKeys)),
    );
    app.get("/api/threads", (context) => context.json({ ok: true, actor: context.get("actor") }));

    const response = await app.request("http://localhost/api/threads", {
      headers: { "cf-access-jwt-assertion": await signToken() },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { actor: AccessIdentity };
    expect(body.actor.subject).toBe("carol@example.com");
    expect(body.actor.email).toBe("carol@example.com");
  });

  it("lets the local bypass reach the handler on loopback", async () => {
    const app = new Hono<{ Bindings: Env; Variables: { actor: AccessIdentity } }>();
    app.use("/*", createAuthMiddleware(() => makeConfig({ mode: "local", teamDomain: "", audience: "" })));
    app.get("/api/threads", (context) => context.json({ ok: true, actor: context.get("actor") }));

    const response = await app.request("http://localhost:5173/api/threads");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { actor: AccessIdentity };
    expect(body.actor.email).toBe("local@localhost");
  });

  it("denies the local bypass from a non-loopback host", async () => {
    const app = new Hono<{ Bindings: Env; Variables: { actor: AccessIdentity } }>();
    app.use("/*", createAuthMiddleware(() => makeConfig({ mode: "local" })));
    app.get("/api/threads", (context) => context.json({ ok: true }));

    const response = await app.request("https://app.example.com/api/threads");
    expect(response.status).toBe(403);
  });
});
