# Production operations runbook

This runbook is a launch gate, not evidence that a live environment has passed it. Record the date, operator, account/environment, and result for every staging and production check.

## 1. Safe deployment

1. Keep `SEND_ENABLED=false` for the first deployment.
2. Run `npm test`, `npm run typecheck`, and `npm run build`.
3. Run `npm run deploy`. This applies additive D1 migrations **before** activating new Worker code. Stop if migration application fails.
4. Confirm `GET /health/live` returns 200.
5. Confirm `GET /health` returns 200. A 503 means required production bindings/Access secrets or D1 migration 0009 are missing; inspect Worker logs.
6. Confirm `GET /api/admin/operations-health` returns 200 using a workspace-wide `audit:read` identity.
7. Run the staging acceptance tests below. Enable `SEND_ENABLED=true` only after they pass.

For a rollback, deploy the prior Worker version. Do not reverse an additive migration. The Agent schema migrators reject code that is older than an already-opened Agent database, so exercise Worker rollback in staging before production.

## 2. Cloudflare configuration gate

Verify in the target account, rather than from local Wrangler output:

- Cloudflare Access protects the browser/API routes on the custom hostname; `workers_dev` and preview URLs remain disabled.
- `AUTH_MODE=access`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, and a high-entropy `EMAIL_SECRET` are present as production secrets/configuration.
- A separate Access for SaaS OIDC application protects MCP identity. Its callback is the exact MCP origin plus `/callback`, its Access policy contains only authorized workspace users, and email/profile claims are enabled.
- `MCP_SERVER_URL`, all five `ACCESS_CLIENT_*`/`ACCESS_*_URL` OAuth values, and a 32-byte-or-longer `COOKIE_ENCRYPTION_KEY` are configured. The `OAUTH_KV` binding exists in the production account.
- `/mcp`, `/authorize`, `/callback`, `/oauth/*`, and `/.well-known/*` reach the Worker without a second edge Access login. The Worker's OAuth provider, not an `eh_` API token, protects `/mcp`.
- Every active mailbox has an exact Email Routing rule and an explicit sender allow-list.
- Every sending domain is onboarded and has SPF, DKIM, and DMARC checked.
- The Email Sending binding and the `email-hub-email-events` producer, consumer, and DLQ exist.
- All six Email Sending lifecycle event subscriptions point at the queue. Check `/api/admin/delivery-readiness`; it is guidance and does not replace the dashboard check.
- D1 reports the production storage backend and migration 0009 is applied.
- The R2 bucket and both SQLite Durable Object namespaces are in the intended production account.
- AI Search may remain absent. The Workers AI binding is needed only for reply drafting.

## 3. Monitors and alerts

Configure external checks for:

- `/health/live`: alert after two consecutive failures.
- `/health`: alert on any sustained 503.
- `/api/admin/operations-health`: poll with a workspace-wide, least-privilege `audit:read` token from a secret store. Alert when it returns 503. It detects send intents, delivery receipts, and route repairs stuck for 15 minutes, plus incomplete migration jobs.
- Queue backlog/retries and any message in `email-hub-email-events-dlq`.
- Worker exception rate, CPU time, request latency, and email-handler failures.
- R2/D1/Workers AI quota or billing anomalies.

The scheduled reconciliation log includes processed thread, ingress, delivery, route-repair, and send-intent counts. Do not log message bodies, subjects, recipients, token values, or raw payloads.

DLQ response:

1. Keep sending enabled only if inbound/outbound canonical operations remain healthy.
2. Inspect the matching `delivery_event_receipts` record; receipts retain bounded replay data.
3. Fix routing/configuration first, then let scheduled reconciliation replay the receipt.
4. Do not manually invent a thread route from an unverified event.

## 4. Backups, retention, and restore

Initial retention is **indefinite**: do not configure an R2 deletion lifecycle until legal/business retention is approved. Raw MIME, attachment bytes, and approved outbound payloads are immutable application records.

Use all three layers:

1. **D1 PITR:** D1 Time Travel is automatically available for the platform retention window. Before and after every deploy, record `npx wrangler d1 time-travel info DB` in the change record.
2. **Durable Object PITR:** SQLite Durable Objects retain point-in-time bookmarks for the platform window. Use PITR for an accidental per-thread or mailbox-Agent mutation; test the documented two-phase restore/restart flow on a disposable staging Agent first.
3. **Portable exports:** run a daily bounded API export and verify it. The token needs `threads:read` over the intended workspace.

```bash
EMAIL_HUB_BASE_URL=https://mail.example.com \
EMAIL_HUB_TOKEN="$BACKUP_TOKEN" \
npm run cli -- backup --output "backup-$(date -u +%Y%m%dT%H%M%SZ).ndjson"

npm run backup:verify -- "backup-20260101T000000Z.ndjson"
```

The NDJSON export is page-bounded and marks an attempt complete only when every page has one content revision. It includes active/resolved thread views, canonical text/attachment metadata, and bounded recent delivery status. It does **not** copy R2 bytes, export send-intent payloads, or replace platform PITR.

Also create a periodic D1 SQL export for retention beyond Time Travel and mirror the R2 bucket to a separately permissioned backup bucket/account using the S3 API. Encrypt exported files, restrict access, and test checksum-preserving recovery. Never use a lifecycle rule on the source bucket as a backup mechanism.

Quarterly restore drill in an isolated staging environment:

1. Restore a recent D1 export into a fresh staging D1 database and apply any later additive migrations.
2. Verify mailbox, thread-directory, token-boundary, routing, and send-intent counts against the source manifest.
3. Restore/mirror sampled R2 objects and verify stored SHA-256 checksums.
4. Exercise Durable Object PITR on disposable mailbox and thread Agents, including undoing the restore.
5. Run `backup:verify`, then manually compare sampled exported conversations with staging canonical records/raw MIME.
6. Keep sending disabled throughout the drill. Record recovery point, recovery time, operator, and discrepancies.

A production launch is blocked until one staging restore drill has a recorded successful result.

## 5. Live staging acceptance

Use real Access, Email Routing, Email Sending, queue subscriptions, D1, R2, and Agents:

1. Receive a plain-text email and an HTML email with safe and active attachments.
2. Deliver the same inbound message concurrently at least twice; confirm one canonical message/thread and one raw object identity.
3. Reply with and without attachments; verify Email Service acceptance, canonical outbound insertion, signed reply routing, and delivery events.
4. Retry one idempotency key concurrently; confirm one provider submission.
5. Force a crash/failure after provider acceptance and confirm reconciliation reaches accepted state without a second send.
6. Break a projection/route in staging and confirm scheduled repair.
7. Generate more than ten AI drafts in five minutes for one actor/thread; confirm HTTP 429 while normal email operations continue.
8. Send a controlled inbound burst above the documented mailbox-wide cap; confirm limiting is visible in logs and other mailboxes continue.
9. Page through more than 100 threads and more than 100 messages in one thread; confirm no gaps/duplicates.
10. Connect a real MCP client using only `MCP_SERVER_URL`. Verify protected-resource and authorization-server discovery, consent, Access login/policy denial, scope-limited Code Mode operations, one-hour token expiry/re-authorization, Access policy removal, and a separately confirmed send.
11. Test desktop and mobile UI, `/health`, `/api/admin/operations-health`, the DLQ alert, and the backup command.

Only then set `SEND_ENABLED=true` in production and repeat a low-volume inbound/outbound smoke test.

## Current Cloudflare references

- D1 Time Travel: https://developers.cloudflare.com/d1/reference/time-travel/
- Durable Object SQLite PITR: https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api
- R2 lifecycle behavior: https://developers.cloudflare.com/r2/buckets/object-lifecycles/
- MCP Access authorization: https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/
- Secure MCP with Access for SaaS: https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/secure-mcp-servers/
