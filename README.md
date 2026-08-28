# Relay Email Hub

A unified inbox for product email addresses, built with React, TanStack Router, Kumo, Hono, Cloudflare Agents, D1, R2, Workers AI, and Email Service.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/harshil1712/email-hub)

Email Hub provides one shared workspace where authorized users manage email
across multiple Product/Domain groups and mailbox addresses. Product/Domain is
one organizational level, not separate Product and Domain hierarchies. It does
not create a separate tenant or inbox for each user.

![Relay Email Hub showing a unified inbox and email thread](./docs/screenshots/inbox.png)

## What works

- One mailbox-scoped `EmailAgent` ingress instance per mailbox address
- One canonical `ThreadAgent` instance per email thread
- Inbound email ingestion through Email Routing
- Raw MIME storage in R2
- Searchable thread and message metadata in D1
- Unified, responsive inbox UI
- AI reply drafts using Workers AI
- Human-approved replies through Email Service
- Idempotent outbound reply requests
- Worker-validated Cloudflare Access authentication
- Audited outbound reply actions
- Product/Domain and mailbox administration at `/admin` (create/edit, enable/disable, onboarding state, safe deletion)
- Inbound routing and outbound sending gated on the owning Product/Domain's active and onboarding state
- Compose new outbound conversations from the inbox
- Inbound attachment extraction (bounded count/size limits, SHA-256 checksums, deterministic R2 storage) with authorized, thread-scoped download/preview endpoints
- Outbound attachment uploads in compose and reply, using mailbox-scoped immutable R2 objects and checksum handles included in the approved payload hash
- Server-side sanitized inbound HTML rendering (opt-in, sandboxed no-referrer iframe with external resources and images blocked; plain text default)
- Deterministic React Email outbound HTML, rendered from the immutable approved payload and stored on the canonical message only after Email Service accepts the send

Email sending is disabled by default.

## Deploy to Cloudflare

Follow [`PRODUCTION_RUNBOOK.md`](./PRODUCTION_RUNBOOK.md) for the external
configuration gate, health/alert checks, backups, restore drill, and live staging
acceptance. Passing local commands alone is not production validation.

Use the button above to clone the project into your GitHub or GitLab account,
provision its supported Cloudflare resources, and deploy it with Workers Builds.
The D1 database, R2 bucket, delivery-event queue, and Durable Object namespaces
are provisioned automatically. The deploy command applies additive D1 migrations
before activating the new Worker code so a schema failure cannot leave new code
serving against an old database.
The deployed workspace starts empty; create your own Product/Domain groups and
mailboxes from `/admin`.

If you connect the repository manually instead of using the button, configure
Workers Builds with these commands so provisioning and migrations both run:

```text
Build command:  npm run build
Deploy command: npm run deploy
```

The initial deployment keeps email sending disabled and is not production-ready
on its own. Complete the [Cloudflare setup](#cloudflare-setup) to configure
Email Routing, Email Sending, secrets, Cloudflare Access, and a protected custom
domain. AI Search is an optional enhancement, not a launch requirement.

## Local development

Requires Node.js 22 or newer and a Cloudflare account.

```bash
npm install
npm run cf-typegen
npm run db:migrate:local
npm run dev
```

Workers AI uses a remote binding in local development. If Wrangler finds multiple accounts, set `CLOUDFLARE_ACCOUNT_ID` in your shell. Add an `EMAIL_SECRET` to `.env` for signed Agent reply routing:

```dotenv
EMAIL_SECRET=replace-with-a-long-random-value
```

Copy `.env.example` to `.env` and fill in the values. For browser/API work,
locally only `EMAIL_SECRET` and `AUTH_MODE=local` are needed. Local MCP testing
still requires the Access for SaaS OAuth values because MCP has no local auth
bypass. `.env` is git-ignored and must never be committed.

```dotenv
EMAIL_SECRET=replace-with-a-long-random-value
AUTH_MODE=local
```

## Authentication

Every `/api/*` route is protected. Requests are authenticated inside the Worker
by verifying the Cloudflare Access JWT in the `Cf-Access-Jwt-Assertion` header
with the `jose` library, binding the issuer to your Access team domain and the
audience to your Access application AUD tag. The `Cf-Access-Authenticated-User-Email`
header is never trusted on its own; identity comes only from the validated JWT.

Authentication fails closed. Unauthenticated and unauthorized requests receive
a non-2xx response and cannot read email, generate drafts, or send replies. This
includes a missing or unknown `AUTH_MODE`, missing or malformed Access
configuration (`ACCESS_TEAM_DOMAIN` / `ACCESS_AUD`), a missing token, or an
invalid token. `/health`, `/health/live`, and the inbound email handler are not
subject to this middleware. `/health/live` checks only the Worker process;
`/health` fails with 503 until required production bindings, Access secrets, and
the latest D1 migration are present.

### Auth mode

`AUTH_MODE` selects how requests are authenticated and is a required secret:

- `AUTH_MODE=local` — enables an explicit local development bypass that
  synthesizes an identity (`local-bypass` / `local@localhost`). It only succeeds
  for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`); requests from any other
  host are denied. It requires no Access configuration, so it works in a bare
  local environment.
- `AUTH_MODE=access` — requires a valid Cloudflare Access JWT. This is the
  production mode.
- Missing or any other value — fails closed (`off`).

Local development sets `AUTH_MODE=local` in `.env`. Production must set the
`AUTH_MODE` secret to `access`:

```bash
npx wrangler secret put AUTH_MODE
```

### Access configuration

The Access team domain and application AUD tag are required Worker secrets so
deployment-specific values are not committed to the repository. Configure them
interactively with `wrangler secret put`:

```bash
npx wrangler secret put ACCESS_TEAM_DOMAIN
npx wrangler secret put ACCESS_AUD
```

Successful outbound reply actions are recorded in the `audit_events` D1 table,
including the authenticated actor's subject and email, the action, mailbox,
thread, and message references, and an idempotency key so duplicate requests do
not produce duplicate audit records.

Test inbound mail locally:

```bash
curl -X POST \
  "http://localhost:5173/cdn-cgi/handler/email?from=person@example.net&to=support@example.com" \
  --data-binary @message.eml
```

## API tokens, scopes, and the CLI

In addition to the browser's Cloudflare Access path, `/api/*` accepts an
`Authorization: Bearer eh_...` API token. When a valid Access assertion is
present it wins (the browser path is unchanged); otherwise a token authenticates
with the actor identity, scope, and Product/Domain + mailbox boundary stored on
its D1 row — never from client-supplied fields. Authentication always fails
closed.

Tokens are high-entropy (`crypto.getRandomValues`), and only the SHA-256 hash
plus a non-secret 12-char prefix are stored in D1. The plaintext secret is
returned exactly once at creation and is never persisted or logged. Lookup uses
the prefix, and hash comparison is constant-time so token prefixes cannot be
timed. Tokens can be revoked; revocation is idempotent. `last_used_at` is
updated on each successful use.

### Scopes

Every route maps to a required scope. Access identities (browser/operators)
have full shared-workspace access; tokens hold only their granted scopes.

| Scope | Routes |
| --- | --- |
| `threads:read` | list/search/read threads; message HTML and attachment download/preview |
| `threads:write` | mark read/unread |
| `draft:create` | ephemeral AI reply drafts |
| `send:approve` | prepare a reply approval, confirm/send a prepared approval, or submit a direct send intent; inspect/resolve send intents |
| `config:manage` | Product/Domain and mailbox administration (`/api/admin/*`) |
| `tokens:manage` | create/list/revoke API tokens (`/api/tokens/*`) |
| `audit:read` | reserved for a future audit-history read route |

A token may be scoped to a Product/Domain and/or a specific mailbox; list/search
and every thread-scoped route are confined to that boundary (a mailbox boundary
must belong to the selected Product/Domain when both are supplied). A mailbox-only
token sees only its owning Product/Domain summary, not every domain in the shared
workspace. A bounded `config:manage` token can list/read/update/disable/delete
only its allowed Product/Domain/mailbox and create only within its Product/Domain;
a mailbox-scoped config token cannot create or delete Product/Domains or other
mailboxes.

A token can never mint another token with a broader scope, boundary, or lifetime
than its own: a child token inherits any omitted boundary fields from the parent,
must keep its scope set a subset of the parent's, and its expiry is clamped so it
never outlives the parent. A Product/Domain-scoped parent can never mint a global
child or a mailbox in another domain; a mailbox-scoped parent can mint only the
same mailbox. Token creation/revocation is audited (never with secrets).

### Bootstrap flow

There is intentionally no way to mint the first token with a token. Create the
initial token using an Access-authenticated operator (the browser session or an
Access-protected request):

```bash
curl -X POST https://your-host/api/tokens \
  -H "Cf-Access-Jwt-Assertion: <operator-jwt>" \
  -H "Content-Type: application/json" \
  -d '{"name":"ci","scopes":["threads:read","send:approve"]}'
```

The response contains `secret` (shown once). CLI automation uses that `eh_...`
secret. MCP does not accept Email Hub API tokens; it uses Cloudflare Access
OAuth exclusively.

### CLI

The internal CLI (`npm run cli -- <command>`) reuses the same Hono API through
the shared typed client. It reads `EMAIL_HUB_BASE_URL` and `EMAIL_HUB_TOKEN`
(or `--base-url` / `--token`). It never prints the token except the one-time
create response.

```bash
# config
export EMAIL_HUB_BASE_URL=https://your-host
export EMAIL_HUB_TOKEN=eh_...

npm run cli -- product-domains list
npm run cli -- mailboxes list
npm run cli -- threads list [--cursor <nextCursor>] [--limit 100]
npm run cli -- threads show <threadId>
npm run cli -- backup --output backup.ndjson
npm run backup:verify -- backup.ndjson
npm run cli -- search --q "retry strategy"
npm run cli -- mark-read <threadId>
npm run cli -- mark-unread <threadId>
npm run cli -- draft <threadId> --based-on <contentRevision>
npm run cli -- tokens list
npm run cli -- tokens create --name ci --scopes threads:read,send:approve
npm run cli -- tokens revoke <id>
```

`send` displays the exact thread/from/to/subject/body and requires an
interactive terminal `y` (case-insensitive). There is no `--yes`/non-interactive
bypass, and the idempotency key is a fresh `crypto.randomUUID`. Sending remains
gated on `SEND_ENABLED` and the owning Product/Domain's sending/onboarding state.

Run the CLI tests with `npm test`; the CLI and shared client are also covered by
`npm run typecheck`.

### Model Context Protocol (MCP) server

Email Hub exposes a modern, stateless Streamable-HTTP MCP server at `/mcp` in
the same Worker. It uses `createMcpHandler` from `agents/mcp/server`, MCP SDK
v2, and the MCP `2026-07-28` per-request envelope. There is no `initialize`
handshake, protocol session, `McpAgent`, or SDK v1 fallback. Legacy 2025-style
requests are rejected; modern clients start with `server/discover`. `/mcp` is
served before static assets (`run_worker_first`).

MCP authentication and authorization use Cloudflare Access for SaaS through the
Workers OAuth Provider. A client discovers RFC 9728 protected-resource metadata,
uses OAuth 2.1 Authorization Code + S256 PKCE, displays the local consent page,
and redirects the user to Access. Access policy determines who may sign in.
After the callback verifies the Access ID token's signature, issuer, audience,
expiry, subject, and email, the Worker issues a resource-bound MCP access token.
Tokens last one hour and do not receive local refresh tokens, ensuring that a
new Access policy check occurs regularly instead of allowing a local grant to
outlive an upstream identity or group-membership revocation.

MCP does **not** accept `eh_` API tokens or browser Access headers. The OAuth
provider validates each MCP bearer token before protocol handling. The granted
OAuth scopes determine the generated Code Mode API; all MCP identities have the
shared workspace boundary. The OAuth token is never logged, returned by a tool,
forwarded into Hono, or exposed to generated code. An in-isolate one-shot
capability carries the already-verified identity to the Hono business API, which
rechecks scopes and resource ownership without introducing another credential.

The server intentionally exposes a small surface:

| Tool | Scope | Effect |
| --- | --- | --- |
| `code` | At least one granted OAuth operation scope | Run isolated JavaScript against only the typed operations allowed by the grant |
| `email.confirm_send` | `send:approve` | **Send** one previously prepared immutable intent (destructive, separate approval step) |

The `code` tool provides scoped `codemode.*` operations for listing Product/
Domains, mailboxes and threads; metadata search; bounded thread reads; marking
read/unread; ephemeral AI drafts; and preparing immutable replies. Code runs in
a dynamically loaded isolated Worker with no direct credentials or network
access. Each execution is capped at 20 seconds, 25 Email Hub calls, 16,000
source characters, and a bounded result. The implementation uses Code Mode's
lower-level `createCodeTool()` rather than `codeMcpServer()`, because the latter
currently requires the legacy MCP SDK v1 handler. Cloudflare Code Mode is
experimental, so its version is pinned and deployment validation is required
after upgrades.

Connect with only the URL; a compatible MCP client discovers and runs the
Cloudflare Access OAuth flow:

```json
{
  "email-hub": {
    "type": "http",
    "url": "https://mail.example.com/mcp"
  }
}
```

`email.confirm_send` is annotated destructive and **must not** be invoked unless
a human has explicitly confirmed the exact prepared payload. There is **no**
one-step MCP send tool; an MCP model can prepare, but only the separate
`email.confirm_send` tool sends.

#### Two-phase send approval

`codemode.prepareReply()` validates the current revision/latest message,
deterministically renders the React Email HTML, hashes and writes the immutable
exact payload snapshot to R2, creates an `approved` send intent in the
ThreadAgent's SQLite, and projects/audits it. It returns an approval (intent) id,
an exact from/to/subject/text preview, and an expiry. It **never** calls Email
Service and creates no canonical message.

`email.confirm_send` accepts only that approval id, re-checks caller scope and
thread boundary and the intent state, then transitions `approved → submitting`
and sends the exact persisted snapshot. It re-verifies the snapshot SHA-256 hash
and the content revision/latest message before the external call, preserves
idempotency, and reuses the existing accepted/uncertain handling. Double
confirmation never duplicates (an `accepted` intent returns the same result; a
`submitting` intent returns a conflict).

Prepared approvals expire after 15 minutes; an expired approval cannot send and
is marked failed/cancelled without any Email Service call. `prepareReply` and
`email.confirm_send` audit their actor without persisting body content. AI
drafts are never persisted; there is no autonomous sending.

## Cloudflare setup

1. Build with `npm run build`, then deploy with `npm run deploy`; the deploy
   command applies additive D1 migrations before activating new Worker code.
   Workers Builds provisions D1, R2, Queues, and Durable Objects before running
   the configured deploy command.
2. Create Product/Domain groups and mailboxes at `/admin`. Replace the example
   addresses in the `send_email` binding with those mailbox addresses before
   enabling outbound email; each sender must be present in the binding allow-list.
3. Onboard each domain in Cloudflare Email Sending and Email Routing.
4. Route each mailbox address to this Worker.
5. Subscribe the Email Sending lifecycle queue (`email-hub-email-events`) to each
   sending domain so delivery events reach the Worker's `queue` handler.
6. Set `EMAIL_SECRET` with `npx wrangler secret put EMAIL_SECRET`.
7. Set the `AUTH_MODE` secret to `access` with `npx wrangler secret put AUTH_MODE`.
8. Add a custom domain, protect the browser/API routes with Cloudflare Access,
   and keep `workers_dev` and preview URLs disabled.
9. Set the `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` secrets for the browser Access application.
10. Configure the MCP-specific Access OAuth setup below.
11. Set `SEND_ENABLED` to `true` only after authentication and routing are configured.

### MCP authentication with Cloudflare Access

Create an **Access for SaaS OIDC application** for the MCP server. Its callback
URL must be the MCP origin plus `/callback`, for example
`https://mail.example.com/callback`. Apply the Access policy that identifies the
workspace users allowed to connect, and include the `openid`, `email`, and
`profile` claims.

Configure the exact canonical MCP resource and the Access for SaaS values:

```bash
npx wrangler secret put MCP_SERVER_URL          # https://mail.example.com/mcp
npx wrangler secret put ACCESS_CLIENT_ID
npx wrangler secret put ACCESS_CLIENT_SECRET
npx wrangler secret put ACCESS_TOKEN_URL
npx wrangler secret put ACCESS_AUTHORIZATION_URL
npx wrangler secret put ACCESS_JWKS_URL
openssl rand -hex 32 | npx wrangler secret put COOKIE_ENCRYPTION_KEY
```

Provision the `OAUTH_KV` namespace declared in `wrangler.jsonc`. It stores OAuth
clients, hashed tokens/codes, encrypted grant properties, and short-lived signed
Access state. The provider supports current Client ID Metadata Documents and
keeps `/oauth/register` only as a compatibility fallback for older clients.

The MCP OAuth routes must reach the Worker without another Access application
intercepting them: `/mcp`, `/authorize`, `/callback`, `/oauth/*`, and
`/.well-known/*`. If the browser and MCP share a hostname, add more-specific
Access bypass policies for only those paths. This does not make email public:
`/mcp` remains protected by the Worker's OAuth provider and `/authorize`
redirects approved requests to the Access for SaaS login and policy check.

### Optional AI Search provisioning

AI Search is not required for inbound mail, outbound mail, metadata search, or
Workers AI reply drafting. Without it, `/api/search` searches D1 subject,
participant, mailbox, status, and preview metadata and returns
`fullBodyAvailable:false`. No search-index outbox work is created, so disabling
the feature cannot build up an unbounded retry backlog.

To opt into full-body hybrid search, create a built-in-storage instance:

```bash
npx wrangler ai-search create email-hub-messages --type builtin
```

Then add both the instance variable and namespace binding to `wrangler.jsonc`:

```jsonc
{
  "vars": {
    "AI_SEARCH_INSTANCE": "email-hub-messages"
  },
  "ai_search_namespaces": [
    {
      "binding": "AI_SEARCH",
      "namespace": "default",
      "remote": true
    }
  ]
}
```

Run `npm run cf-typegen` after changing the binding. New canonical messages will
then be indexed. Enabling the feature for an existing workspace also requires an
explicit backfill of its canonical messages; do not assume older mail was
indexed automatically.

## Commands

```bash
npm run dev
npm run test
npm run typecheck
npm run build
npm run deploy
```

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). Before opening a pull request,
ensure `npm test`, `npm run typecheck`, and `npm run build` all pass.

## Security

To report a security vulnerability, use GitHub Private Vulnerability Reporting
via the repository's **Security** tab. Do not disclose vulnerabilities in
public issues. See [SECURITY.md](./SECURITY.md).

## License

Released under the [MIT License](./LICENSE).

## Current scope

This is an MVP. Mailbox configuration now works through the `/admin` Product/Domain
and mailbox management UI. Inbound attachments are extracted with bounded
limits, checksums, and authorized download/preview endpoints; plain text remains
the default message view. Outbound replies and composed messages support
attachments using mailbox-scoped immutable R2 objects and checksum handles that
are part of the approved payload hash. Outbound replies are rendered to HTML with
React Email from the immutable approved payload; the plain-text alternative is
always sent alongside. Inbound HTML is sanitized server-side under versioned
policy v1, cached in ThreadAgent SQLite, and rendered opt-in inside a sandboxed
no-referrer iframe with external resources and images blocked. Still
intentionally omitted: persistent drafts, delivery-event subscriptions, team
assignment, and autonomous replies.

Canonical normalized messages and approved send intents live in custom SQLite
tables owned by one base Agents SDK instance per thread. A mailbox ingress Agent
handles unsigned or unresolved inbound mail, while D1 provides the global
directory, routing metadata, audit records, and bounded read projections. Legacy
D1 message rows remain only as migration/rollback compatibility data. See
[`ARCHITECTURE.md`](./ARCHITECTURE.md).

See [`ROADMAP.md`](./ROADMAP.md) for the prioritized implementation backlog.
