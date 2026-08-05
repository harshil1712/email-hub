# Relay Email Hub

A unified inbox for product email addresses, built with React, TanStack Router, Kumo, Hono, Cloudflare Agents, D1, R2, Workers AI, and Email Service.

## What works

- One `EmailAgent` instance per mailbox address
- Inbound email ingestion through Email Routing
- Raw MIME storage in R2
- Searchable thread and message metadata in D1
- Unified, responsive inbox UI
- AI reply drafts using Workers AI
- Human-approved replies through Email Service
- Idempotent outbound reply requests

Email sending is disabled by default.

## Local development

Requires Node.js 22 or newer and a Cloudflare account.

```bash
npm install
npm run cf-typegen
npm run db:migrate:local
npm run dev
```

Workers AI uses a remote binding in local development. If Wrangler finds multiple accounts, set `CLOUDFLARE_ACCOUNT_ID` in your shell. Add an `EMAIL_SECRET` to `.dev.vars` for signed Agent reply routing:

```dotenv
EMAIL_SECRET=replace-with-a-long-random-value
```

Test inbound mail locally:

```bash
curl -X POST \
  "http://localhost:5173/cdn-cgi/handler/email?from=person@example.net&to=support@example.com" \
  --data-binary @message.eml
```

## Cloudflare setup

1. Create a D1 database and replace the placeholder `database_id` in `wrangler.jsonc`.
2. Create the `email-hub-objects` R2 bucket.
3. Replace the example mailbox addresses in the migration and `send_email` binding.
4. Onboard each domain in Cloudflare Email Sending and Email Routing.
5. Route each mailbox address to this Worker.
6. Set `EMAIL_SECRET` with `npx wrangler secret put EMAIL_SECRET`.
7. Apply remote migrations with `npm run db:migrate:remote`.
8. Add a custom domain, protect it with Cloudflare Access, and keep `workers_dev` and preview URLs disabled.
9. Set `SEND_ENABLED` to `true` only after authentication and routing are configured.

## Commands

```bash
npm run dev
npm run test
npm run typecheck
npm run build
npm run deploy
```

## Current scope

This is an MVP. It intentionally omits mailbox provisioning, attachment extraction, delivery-event subscriptions, team assignment, and autonomous replies.

See [`ROADMAP.md`](./ROADMAP.md) for the prioritized implementation backlog.
