# Email Hub Agent Guide

## Project Overview

Email Hub is a unified inbox for product email addresses built on Cloudflare.

It has one shared operational workspace for authorized users rather than one
tenant per user. Its core purpose is to centralize email across many
Product/Domain groups and mailbox addresses. Product/Domain is one combined
organizational level, not separate Product and Domain hierarchies. Treat these
as first-class organizational and routing boundaries, not as user tenants. Do
not introduce per-user tenant provisioning or cross-tenant abstractions without
an explicit product requirement.

Review `ARCHITECTURE.md` and `ROADMAP.md` before starting feature work so implementation follows the documented architecture, priorities, and scope.

Core stack:

- React 19 and TanStack Router
- Cloudflare Kumo
- Hono
- Cloudflare Agents SDK
- Cloudflare Email Service
- D1 with Drizzle ORM for workspace metadata and global projections
- R2 for raw email
- Workers AI for reply drafts
- Vite, Wrangler, TypeScript, and Vitest

## Commands

```bash
npm install
npm run dev
npm test
npm run typecheck
npm run build
npm run cf-typegen
npm run db:migrate:local
npx wrangler deploy --dry-run
```

Before completing a change, run `npm test`, `npm run typecheck`, and `npm run build`.

## Project Structure

```text
src/
  components/            React UI
  lib/api.ts             Shared API response types
  routes/                TanStack file-based routes
worker/
  db/schema.ts           Drizzle schema
  email-agent.ts         Current mailbox Agent; see ARCHITECTURE.md for target design
  email-utils.ts         Deterministic email helpers
  index.ts               Hono API and Worker handlers
migrations/              D1 migrations and development seed data
fixtures/                Local email fixtures
wrangler.jsonc           Cloudflare bindings and deployment configuration
```

## Architecture Rules

- Keep the application in one Worker unless a concrete scaling need requires separation.
- Hono handles HTTP requests through `fetch()`.
- Incoming email enters through the Worker's `email()` handler and `routeAgentEmail()`.
- The target design uses one base Agents SDK instance per email thread, with custom SQLite tables for canonical normalized messages and thread-local coordination. A mailbox-scoped ingress Agent handles unsigned or unresolved inbound mail.
- Use a custom `EmailResolver` composed after secure signed-reply resolution: verified replies may route to a thread Agent, while all other enabled-mailbox traffic routes through the mailbox ingress Agent. Never trust unsigned Agent routing headers.
- D1 stores shared workspace, Product/Domain, and mailbox configuration, plus the thread directory, routing metadata, audit records, and bounded global projections; it is not the canonical message-body store.
- R2 stores raw MIME, attachment bodies, and approved outbound payload snapshots.
- Keep domain email records in custom Agent SQLite tables rather than generic Think Session messages.
- AI-generated drafts are ephemeral. Persist an exact human-approved outbound send intent for idempotent delivery, and add an outbound message to the canonical conversation only after Email Service accepts it.
- Keep AI drafts human-approved. Do not add autonomous sending without an explicit requirement.
- Prefer Cloudflare bindings over REST calls from Workers.

## Cloudflare Guidance

Cloudflare APIs and limits change frequently. Retrieve current documentation before changing Workers, Agents SDK, Email Service, D1, R2, Workers AI, or Wrangler configuration.

Primary documentation:

- https://developers.cloudflare.com/workers/
- https://developers.cloudflare.com/agents/
- https://developers.cloudflare.com/email-service/
- https://developers.cloudflare.com/d1/
- https://developers.cloudflare.com/r2/

When changing `wrangler.jsonc`, run `npm run cf-typegen`. Do not manually define or weaken the generated `Env` type.

Use a current compatibility date and keep `nodejs_compat` enabled. Store secrets with Wrangler or `.env`; never commit them.

## Generated Files

Do not manually edit:

- `src/routeTree.gen.ts`
- `worker-configuration.d.ts`
- `dist/`

Generate the route tree with `npm run typecheck` or `npm run build`. Generate Worker binding types with `npm run cf-typegen`.

## Email Safety

- Treat sender addresses, subjects, bodies, HTML, headers, links, and attachments as untrusted input.
- Read an inbound raw email stream only once.
- Preserve the full raw message in R2 before downstream processing.
- Keep normalized message bodies bounded within thread Agent SQLite and retain raw MIME in R2 for reconstruction.
- Scope `Message-ID` and `In-Reply-To` lookups to the current mailbox.
- Treat `References` and unsigned routing headers as untrusted hints; only signed Agent routing metadata may directly identify an Agent instance.
- Use deterministic deduplication keys for inbound messages.
- Require stable idempotency keys for outbound messages and retain them across retries.
- Sign Agent routing headers with `EMAIL_SECRET`.
- Signed routing metadata does not replace sender authorization.
- Do not enable `SEND_ENABLED` until authentication, Email Routing, and sending domains are configured.
- Keep `workers_dev` and preview URLs disabled so Cloudflare Access cannot be bypassed.

## Outbound HTML and attachments

- React Email renders ONLY outbound HTML from the immutable approved send payload, deterministically and before serialization so the exact HTML is part of the idempotency hash. It is never an inbound parser or an inbound HTML sanitizer; postal-mime remains the inbound parser.
- Received inbound HTML stays untrusted. It is sanitized server-side under versioned policy v1, cached in ThreadAgent SQLite, and served on demand. The client renders sanitized HTML only in a sandboxed no-referrer iframe with external resources and images blocked; plain text remains the default view. Raw inbound HTML is never rendered.
- Attachment bytes live in R2, never in ThreadAgent SQLite. Extraction applies bounded count/per-file/total limits and records SHA-256 checksums and safe extraction-error categories.
- Outbound attachments use mailbox-scoped immutable R2 objects and typed checksum handles. The approved send-intent payload snapshot includes the exact handles and checksums, and the payload hash covers them so retries, reconcile, and resubmit reuse the exact same bytes. A 32-count and conservative 5 MiB total message/attachment bound is enforced before Email Service is called.
- Downloads always pass through an authenticated, thread/mailbox-authorized endpoint that verifies attachment ownership before returning an R2 pointer; never expose raw R2 URLs. Use nosniff/CSP, sanitize filenames, and serve active/unknown types as `application/octet-stream`. Inline preview is limited to an explicit PNG/JPEG/GIF/WebP/PDF allowlist.

## Database Changes

- Add a new numbered migration; never modify an applied production migration.
- Keep `worker/db/schema.ts` synchronized with migrations.
- Preserve mailbox boundaries in every query.
- Version custom Agent SQLite schemas and make upgrades safe for existing instances.
- Design R2, Agent SQLite, D1, and Email Service operations to be retry-safe because they do not share a transaction.
- Use cryptographically secure IDs through `crypto.randomUUID()`.

## Frontend Guidelines

- Use Kumo components for controls and interactive primitives.
- Preserve the established editorial, operational-inbox visual language.
- Maintain desktop and mobile layouts.
- Render plain text email bodies by default. Inbound HTML is sanitized server-side; the client renders it only through a sandboxed no-referrer iframe with external resources blocked.
- Clear stale thread data while navigating or after failed requests.
- Keep browser-visible errors concise and log implementation details server-side.

## Testing

- Unit-test deterministic parsing and normalization helpers with Vitest.
- Use Wrangler's local email endpoint for inbound integration checks.
- Keep Email Service sending local or disabled during automated testing.
- Never set an Email Service binding to remote in tests that may send mail.
- Test duplicate inbound delivery and outbound idempotency when modifying ingestion or sending.
- Smoke-test both desktop and mobile UI after substantial frontend changes.

Local inbound test:

```bash
curl -X POST \
  "http://localhost:5173/cdn-cgi/handler/email?from=casey@example.net&to=support@example.com" \
  --data-binary @fixtures/inbound.eml
```

## Deployment Requirements

Before deployment:

1. Replace the placeholder D1 database ID.
2. Replace example mailbox addresses and sender restrictions.
3. Create the R2 bucket.
4. Onboard Email Sending and Email Routing domains.
5. Configure exact routing rules for each mailbox.
6. Set `EMAIL_SECRET` with Wrangler.
7. Apply remote D1 migrations.
8. Protect the custom domain with Cloudflare Access.
9. Enable sending only after the preceding checks pass.
