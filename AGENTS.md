# Email Hub Agent Guide

## Project Overview

Email Hub is a unified inbox for product email addresses built on Cloudflare.

Review `ROADMAP.md` before starting feature work so implementation follows the documented priorities and scope.

Core stack:

- React 19 and TanStack Router
- Cloudflare Kumo
- Hono
- Cloudflare Agents SDK
- Cloudflare Email Service
- D1 with Drizzle ORM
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
  email-agent.ts         One Agent instance per mailbox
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
- Use one `EmailAgent` instance per mailbox local part, such as `support`.
- D1 is the queryable source of truth for mailboxes, threads, and message metadata.
- R2 stores raw MIME and future attachment data.
- Agent state is for mailbox coordination, not a duplicate inbox database.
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

Use a current compatibility date and keep `nodejs_compat` enabled. Store secrets with Wrangler or `.dev.vars`; never commit them.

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
- Keep D1 message bodies bounded below D1 row limits.
- Scope `Message-ID` and `In-Reply-To` lookups to the current mailbox.
- Use deterministic deduplication keys for inbound messages.
- Require stable idempotency keys for outbound messages and retain them across retries.
- Sign Agent routing headers with `EMAIL_SECRET`.
- Signed routing metadata does not replace sender authorization.
- Do not enable `SEND_ENABLED` until authentication, Email Routing, and sending domains are configured.
- Keep `workers_dev` and preview URLs disabled so Cloudflare Access cannot be bypassed.

## Database Changes

- Add a new numbered migration; never modify an applied production migration.
- Keep `worker/db/schema.ts` synchronized with migrations.
- Preserve mailbox boundaries in every query.
- Design R2 and D1 writes to be retry-safe because they do not share a transaction.
- Use cryptographically secure IDs through `crypto.randomUUID()`.

## Frontend Guidelines

- Use Kumo components for controls and interactive primitives.
- Preserve the established editorial, operational-inbox visual language.
- Maintain desktop and mobile layouts.
- Render plain text email bodies by default. Sanitize any HTML before rendering it.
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
