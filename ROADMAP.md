# Email Hub Roadmap

For prioritized, implementation-ready detail on the remaining functionality,
see [PRODUCT_PLAN.md](./PRODUCT_PLAN.md). The next implementation is the P0
delivery-status UI (with domain event-subscription readiness).

## Implemented core

- Unified inbox across product mailboxes
- One mailbox ingress Agent per mailbox and one canonical ThreadAgent per thread
- Inbound email ingestion
- Canonical normalized messages in ThreadAgent SQLite
- D1 thread directory, routing metadata, audit records, and bounded projections
- Raw MIME storage in R2
- AI-generated reply drafts
- Human-approved outbound replies and new-message composition
- Outbound attachment uploads in compose and reply (mailbox-scoped immutable R2 objects, checksum handles included in approved payload hashes, 32-count / 5 MiB bounds)
- Server-side sanitized inbound HTML rendering (versioned v1 policy, cached in ThreadAgent SQLite, sandboxed iframe)
- Inbox / Sent / Resolved shared-workspace thread views
- Revision-guarded resolve/reopen with auto-reopen on non-duplicate inbound mail
- Responsive desktop and mobile interface

The bullets above describe the current implementation. Legacy D1 message rows
are retained only for migration and rollback compatibility. See
`ARCHITECTURE.md`.

## Launch Blockers

### Thread Agent storage architecture

- [x] Replace mailbox-scoped message ownership with one base Agents SDK instance per thread, while retaining a mailbox-scoped ingress Agent for unsigned or unresolved inbound mail.
- [x] Store canonical normalized messages in custom thread Agent SQLite tables.
- [x] Keep D1 for the thread directory, routing metadata, bounded list projections, and audit records rather than canonical message bodies.
- [x] Implement a custom resolver that composes secure signed-reply routing with a mailbox ingress fallback; the ingress Agent performs mailbox-scoped `Message-ID`, `In-Reply-To`, and `References` resolution.
- [x] Keep generated drafts ephemeral; persist only human-approved outbound send intents, and create an actual outbound message after Email Service accepts the send.
- [x] Add versioned projection outboxes and reconciliation across R2, Agent SQLite, D1, and Email Service.
- [x] Implement and validate D1 metadata search, with optional AI Search over normalized R2 documents.
- [x] Add an idempotent, resumable legacy-D1-to-ThreadAgent backfill with verification and rollback compatibility.

Complete when thread Agents own canonical message state, global inbox queries do
not fan out across Agents, and retries cannot lose, duplicate, or misroute mail.

**Status: Complete in code.** Production rollout still requires applying the
numbered migrations and running/verifying the resumable backfill before legacy
D1 compatibility rows can be retired after a rollback window.

### Authentication and authorization

- [x] Verify Cloudflare Access identity inside the Worker.
- [x] Restrict every mailbox, thread, draft, and send operation to authorized users.
- [x] Add an audit record for outbound email actions.

Complete when unauthenticated and unauthorized requests cannot read email, generate drafts, or send replies.

**Status: Complete.** Production validates Cloudflare Access JWTs and fails closed. Local development provides an explicit loopback-only bypass, and successful outbound replies are audited idempotently.

### Mailbox provisioning

- [x] Manage Product/Domain and child mailboxes from the application.
- [x] Enable/disable Product/Domains and mailboxes from the UI.
- [x] Track routing and sending onboarding plus SPF/DKIM/DMARC verification state.
- [x] Enforce parent Product/Domain `active` + `routingOnboarded` for inbound and `active` + `sendingOnboarded` for outbound.
- [x] Audit every create/update/enable/disable/delete configuration action.
- [x] Delete only empty Product/Domains or mailboxes; refuse (409) with email data present.
- Create or document the required Email Routing rule.
- Validate that sending and routing domains are onboarded (surfaced by the admin UI; the runtime `send_email` binding allow-list remains external).

**Status: In progress.** Product/Domain and mailbox CRUD, enable/disable, audit, and
safe-deletion are implemented behind `/admin`. Connecting a brand-new mailbox still
requires adding its address to the Worker's `send_email` `allowed_sender_addresses`
binding (a Cloudflare provisioning constraint that the application cannot manage from
D1), then marking the owning Product/Domain as routing/sending onboarded in the UI.

### Attachments

- [x] Extract attachment metadata during ingestion (bounded count/size limits, SHA-256 checksums, safe extraction-error categories).
- [x] Store attachment bodies in R2 with deterministic, immutable keys before Agent commit.
- [x] Add authorized, thread/mailbox-scoped download and preview endpoints (nosniff/CSP, octet-stream for active/unknown types, audit without content).
- [x] Render safe attachment previews (PNG/JPEG/GIF/WebP/PDF allowlist) and downloads with responsive attachment UI.
- [x] Outbound attachment uploads / composer UI (mailbox-scoped immutable R2 objects; checksum handles in approved payload hashes; 32-count and 5 MiB total bounds; retries/reconcile reuse exact bytes).
- [x] Inbound HTML sanitization and rendering (postal-mime stays the parser; received HTML is rendered only through a versioned server-side sanitizer and a sandboxed iframe).

Complete when inbound attachments can be viewed without exposing raw R2 objects.

### Delivery status

- Subscribe to Email Sending events through Queues.
- Record delivered, deferred, bounced, rejected, failed, and complained states.
- Show delivery status beside outbound messages.

Complete when every outbound recipient has an accurate final or pending status.

**External event subscription requirement:** the Worker consumes the
`email-hub-email-events` queue, but the queue must be subscribed to Email
Sending events **per sending domain**. In the Cloudflare dashboard, for each
enabled sending domain (zone apex or verified sending subdomain), create a
Queues subscription to `email-hub-email-events` and select all six event types
(`message.delivered`, `message.deferred`, `message.bounced`, `message.failed`,
`message.rejected`, `message.complained`). Without this per-domain subscription,
delivery tracking for that domain will not be populated.

### Reliable ingestion and sending

- [x] Make thread Agent writes and D1 projection updates retry-safe.
- [x] Reconcile outbound messages left in an uncertain pending state.
- [x] Add duplicate-delivery and failure-recovery tests.
- Add safe bounded R2 raw-object recovery/cleanup with a retention grace period and a definitive D1 object-key check.

Complete when retries cannot create duplicate messages or silently lose mail.

**Recovery semantics (implemented):** a global D1 `send_intent_projection` lets
operators and scheduled reconciliation identify stuck `submitting`/`uncertain`
intents without waking every ThreadAgent. Canonical intents stay in ThreadAgent
SQLite. Operator APIs resolve an uncertain intent by `cancel` (abandon, never
send), `reconcileAccepted` (repair-forward a post-accept uncertain whose provider
message id is known, without resending), or `resubmit` (re-approve and resend the
exact persisted immutable payload — only when the provider has NOT confirmed
acceptance, to avoid duplicates). These are audited, explicit operator actions
and are NEVER triggered automatically by cron. Cron only repairs the safe subset:
stale `submitting` intents become `uncertain` (crash recovery) and uncertain
intents are surfaced/logged. Inbound raw R2 recovery is bounded and conservative:
stale pending receipts are re-dispatched idempotently from the immutable raw
object, and orphans are surfaced rather than deleted while fresh or uncertain.

## Inbox Features

- [x] Resolve and reopen threads as a shared-workspace status (`active` / `resolved`), with revision guards and audit.
- [x] Mark threads read/unread.
- [x] Auto-reopen resolved threads on the first successful non-duplicate canonical inbound commit.
- Compose a new email outside an existing thread.
- Delete threads using the ARCHITECTURE §22 tombstone workflow (not a single destructive statement).
- Add labels and mailbox filters.
- [x] Add bounded cursor pagination for thread lists, search results, and long-thread message pages, with browser/CLI continuation controls.
- Support CC, BCC, and multiple participants.
- Improve RFC email threading with `References` handling.
- Show HTML email safely after sanitization. Outbound replies render app-controlled React Email HTML from the immutable approved payload; inbound received HTML is sanitized server-side under versioned v1, cached in ThreadAgent SQLite, served on demand, and rendered opt-in in a sandboxed no-referrer iframe with external resources and images blocked. React Email is never an inbound parser or sanitizer.
- Add empty, offline, and error recovery states.

## AI Features

- Generate thread summaries from the full conversation.
- Classify intent, urgency, and sentiment.
- Add Product/Domain-specific instructions and tone.
- Search Product/Domain documentation when drafting replies.
- Show sources used to create a draft.
- Add draft feedback and evaluation tracking.
- Detect prompt injection and sensitive-data requests.

AI-generated email must continue to require human approval until a narrowly scoped automation policy is implemented.

## Team Features

These features apply to collaborators inside the shared workspace. Authorized
users manage email across multiple Product/Domain groups and mailboxes together;
separate per-user tenants and tenant provisioning are out of scope.

- Assign threads to team members.
- Add internal notes and mentions.
- Show presence and prevent conflicting replies.
- Add roles for owners, operators, and read-only users.
- Record mailbox and message activity history.

## Observability

- [x] Add separate liveness/readiness probes plus a workspace-wide operations-health endpoint for stale sends, delivery receipts, route repairs, and migration jobs.
- [x] Add conservative mailbox-wide inbound burst limits and per-actor/thread AI-draft limits without coupling Workers AI to optional AI Search.
- [x] Add a page-bounded portable thread export, verifier, and production backup/restore/staging runbook. A recorded live staging restore drill remains a launch gate.
- Import Email Service analytics before the 31-day retention window expires.
- Add mailbox delivery and response-time metrics.
- Surface ingestion, AI, and sending failures.
- Correlate Agent, thread, message, and Email Service IDs.
- Add retention and deletion controls for email data.

## Developer Interfaces

- [x] Add scoped API tokens for automation (high-entropy, SHA-256-hashed in D1, Product/Domain + mailbox boundaries, constant-time verification).
- [x] Publish a typed API client (dependency-light, shared by the CLI and MCP server).
- [x] Add a CLI for listing, reading, drafting, and sending email (approval-gated, no non-interactive bypass).
- [x] Add an MCP `2026-07-28` server with Cloudflare Code Mode, Access Managed OAuth, and approval-backed sending (modern stateless HTTP at `/mcp`, `server/discover`, SDK v2, and strict legacy rejection).

The CLI and MCP server use the existing Hono API rather than implementing separate
email logic. The MCP server exposes one isolated `code` tool with a typed Email
Hub API and keeps destructive `email.confirm_send` separate for explicit human
approval. MCP does not accept Email Hub API tokens. Access Managed OAuth handles
discovery and opaque client tokens at the edge; the Worker validates the
resulting signed Access assertion. Host-side operations reuse the shared typed
client through an internal fetch into Hono without forwarding a credential,
and Hono rechecks the operation. The two-phase pattern
(`codemode.prepareReply()` → `email.confirm_send`) reuses canonical ThreadAgent
send intents; prepared approvals expire after 15 minutes.

## Deferred

- Autonomous general-purpose replies
- Marketing or bulk email campaigns
- CRM functionality
- External email providers and IMAP synchronization
- Per-user tenants and tenant provisioning
- Think sessions unless a concrete feature requires Think's chat lifecycle

These should only be added after the core inbox is secure and reliable.
