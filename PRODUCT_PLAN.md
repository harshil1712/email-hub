# Email Hub Product Plan

This document is the product-level execution plan for functionality that is
still needed after the implemented core. It is the companion to
`ROADMAP.md` (what) and `ARCHITECTURE.md` (how); it specifies the remaining
workstreams well enough to drive later implementation planning.

It preserves the shared-workspace, Product/Domain architecture: authorized
users operate one shared workspace and manage the same collection of
Product/Domain groups and mailbox addresses. Product/Domain is one combined
organizational and routing boundary, never a per-user tenant. All security
rules in `ARCHITECTURE.md` apply unchanged.

## Reading guide

Each workstream records:

- **Outcome** — the user-visible or operational result.
- **Foundations that already exist** — verified backend groundwork already in
  the codebase, so later planning can skip it.
- **What must be built** — the remaining work.
- **Scope and requirements**, **dependencies and constraints**, **non-goals and
  safety**, and **acceptance criteria**.

Priorities:

- **P0** — the next implementation. Exactly one workstream is P0.
- **P1** — launch-critical inbox and composer functionality.
- **P2** — reliability, provisioning, and safety surfaces.
- **P3** — workspace-scale operations and team capabilities.
- **P4** — AI enhancements layered on a stable inbox.

External Cloudflare configuration is noted where it exists and is treated as
manual under the current security design. See the appendix.

## Global constraints (apply to every workstream)

- **One shared workspace.** No per-user tenants, no tenant provisioning.
  Product/Domain groups and mailbox addresses are organizational, sending, and
  routing boundaries.
- **Ownership model.** ThreadAgents own canonical per-thread state in custom
  SQLite; D1 is the rebuildable global directory and bounded read model; R2
  holds immutable raw MIME, attachments, approved outbound payloads, search
  documents, and export snapshots. Never store canonical bodies in D1 and never
  treat generic Think messages as email data.
- **Every boundary is retry-safe.** R2, Agent SQLite, D1, Queues, and Email
  Service do not share a transaction. Mutations and projection outbox rows
  commit together; outbox delivery is idempotent and monotonic.
- **Authentication and authorization.** All `/api/*` work authenticates
  (Cloudflare Access or scoped API tokens), preserves mailbox/Product/Domain
  boundaries, and audits destructive and outbound actions. No feature may
  bypass `AUTH_MODE` or the send-approval gate.
- **BCC secrecy.** BCC recipients and their delivery state are returned only to
  authorized workspace users and never appear in logs or projections visible to
  others.
- **Inbound content is untrusted.** Sender, subject, body, HTML, headers, links,
  and attachments are never executed or rendered without a versioned, tested
  sanitization policy. Plain text remains the default message view.
- **AI drafts stay human-approved.** Nothing in this plan enables autonomous
  sending.
- **Verification gate.** Every workstream ships with `npm test`, `npm run
  typecheck`, and `npm run build` green, and new numbered D1/Agent migrations
  rather than edits to applied migrations.

## Priority overview

| Priority | Workstream |
| --- | --- |
| **P0** | Delivery-status UI and domain event-subscription readiness |
| P1 | Core inbox actions and pagination |
| P1 | Persistent drafts (outbound attachments complete) |
| P2 | Unresolved-mail and recovery operator surfaces |
| P2 | Domain and mailbox provisioning assistance |
| P2 | Realtime workspace updates |
| P3 | Backup, export, and retention |
| P3 | Team workflows |
| P3 | Observability and analytics |
| P4 | AI enhancements |
| Completed | Safely sanitized inbound HTML |

---

## P0 — Delivery-status UI and domain event-subscription readiness

**This is the next implementation.**

**Outcome.** Operators and workspace users can see, for every outbound message,
a per-recipient delivery status (accepted, deferred, delivered, bounced,
failed, rejected, complained) directly in the inbox UI, with an accurate final
or pending state for every recipient and an explicit "awaiting events" state
when Email Sending events are not flowing for a domain. The UI also guides
operators through the manual per-domain event-subscription setup so delivery
tracking actually populates.

**Foundations that already exist.** The backend per-recipient delivery
recording is implemented and tested:

- `message_deliveries` per-recipient rows in ThreadAgent SQLite, with monotonic
  state updates and permanent terminal states (`worker/thread-schema.ts`).
- Pure delivery helpers: event schema validation, type classification,
  monotonic rank ordering, terminal-state rules, and receipt
  claim/deduplication (`worker/delivery.ts`, unit-tested).
- ThreadAgent `applyDeliveryEvent` RPC that atomically updates delivery state
  and bumps state revision (never content revision) with a projection outbox
  row (`worker/thread-agent.ts`).
- D1 `delivery_event_receipts` (idempotent, replayable event receipts),
  `outbound_routes` (provider message id to thread/message), `route_repair_requests`
  (lost-route repair), and `send_intent_projection` (`worker/db/schema.ts`).
- Queue consumer for Email Sending events plus scheduled delivery-receipt
  reconciliation and route repair (`worker/index.ts`).
- `GET /api/threads/:threadId/send-intents` surfaces intent metadata
  (state, provider message id, last error) for operators.

**What must be built.**

1. **Canonical read path.** A ThreadAgent read RPC that returns, for each
   outbound message, its full recipient list (To/CC/BCC with display names and
   recipient type) joined with per-recipient delivery state and the latest
   provider event id/timestamp. The existing `getThreadDetail` RPC returns only
   the first To address and no delivery rows, so this is either an extension of
   thread detail or a dedicated RPC; it must be bounded like message pages and
   must apply the BCC authorization rule.
2. **API surface.** An authenticated, boundary-preserving endpoint (scoped
   `threads:read` for viewing; BCC filtering per viewer authorization) that
   serves delivery status from the canonical ThreadAgent read path, not from a
   D1 projection that could lag or leak.
3. **Shared types and client.** Typed delivery-state models and a typed client
   method in the shared API client so the browser, CLI, and MCP server can all
   read the same shape.
4. **Delivery-status UI.**
   - A status badge beside each outbound message in thread detail.
   - A recipient-level breakdown (To/CC/BCC) showing each recipient's state;
     pending/non-terminal states read "queued", "delivered", "deferred", etc.
   - An "awaiting events" indicator when an outbound message is recent and no
     event has been received for its provider message id (the app cannot
     confirm subscription state, only the absence of events).
   - Terminal states (delivered, bounced, failed, rejected, complained) shown
     without ambiguity; deferred shown as non-terminal.
5. **Event-subscription readiness (operator guidance).** The Queues
   subscription to Email Sending events is created **per sending domain in the
   Cloudflare dashboard**; it is currently a manual, guidance-only step (the
   Worker has no privileged account-management credential/configuration; future
   automation would require an explicit security design and narrowly scoped
   account credentials). The application can detect that events are not
   arriving and guide the operator. Deliver:
   - A readiness surface (admin) that explains, per enabled sending domain, the
     requirement to subscribe the `email-hub-email-events` queue and select all
     six event types (`message.delivered`, `message.deferred`,
     `message.bounced`, `message.failed`, `message.rejected`,
     `message.complained`).
   - A visible "no delivery events received for this domain/mailbox" state that
     points operators at that checklist rather than implying a code fault.
   - Reconcile with the existing ROADMAP note: without the per-domain
     subscription, delivery tracking for that domain is not populated.

**Dependencies and constraints.**

- Delivery states must never regress; reuse the implemented monotonic
  `shouldApplyDeliveryEvent` rule.
- Events route by provider `messageId` through `outbound_routes`; the existing
  route-repair reconciliation covers lost projections. The UI must not invent a
  delivery state for a recipient that has no row — only "awaiting events".
- BCC delivery state is BCC: authorized users only.
- External subscription creation and verification are currently manual
  Cloudflare dashboard actions and guidance-only here; the application does not
  perform or authoritatively verify them today (no privileged account-management
  credential/configuration; future automation would need an explicit security
  design and narrowly scoped account credentials).

**Non-goals and safety.**

- No automatic resend or retry based on delivery state (Cloudflare owns
  soft-bounce retry; hard bounces and complaints are never retried).
- No delivery-status write path from the browser.
- No exposing provider event bodies, SMTP diagnostics, or full recipient lists
  in logs or projections.

**Acceptance criteria.**

- Every outbound message in a thread shows a per-recipient status or an explicit
  "awaiting events" state.
- Out-of-order and duplicate events cannot regress a terminal state (existing
  tests keep passing; new tests cover the read path).
- BCC recipients and their delivery status are hidden from viewers without
  authorization.
- The admin surface explains the per-domain subscription requirement exactly as
  ROADMAP states it, without claiming automation.
- Desktop and mobile rendering checked; `npm test`, `npm run typecheck`, and
  `npm run build` pass.

---

## P1 — Core inbox actions and pagination

**Outcome.** The inbox supports the full day-to-day read workflow: resolve/
reopen, mark unread, delete, labels, mailbox filters, cursor pagination for
both the thread list and long threads, and helpful empty/offline/error states.
Resolve/reopen provide the shared-workspace thread status used by the Inbox
and Resolved views; Sent is an activity lens over accepted outbound routes.

**Foundations that already exist.**

- Thread list (`GET /api/threads`) supports Product/Domain, mailbox, and
  `inbox`/`sent`/`resolved` view filters plus bounded stable cursor pagination
  on `(last_activity_at, thread_id)`.
- `/api/search` uses the same bounded cursor model over metadata results. The
  browser preserves filter state and can append both list and search pages.
- Thread read/unread command (`POST /api/threads/:threadId/read`), audited, and
  backed by ThreadAgent state revision.
- Revision-guarded resolve/reopen commands (`POST /api/threads/:threadId/resolve`
  and `/reopen`), with auto-reopen of resolved threads on the first successful
  non-duplicate canonical inbound commit; scoped view counts are served by
  `GET /api/threads/counts`.
- Metadata search plus optional AI Search full-body search over normalized R2
  documents, with re-authorization on every hit.
- ThreadAgent and `GET /api/threads/:id` expose bounded `beforeSeq`/`limit`
  message pages. The browser loads the newest page first and prepends older
  pages without duplicate messages.
- D1 `threads.status` supports `active`, `resolved`, `migrating`, and
  `tombstoned`; `tombstone_thread_id` and `migration_jobs` are schema-only and
  the delete workflow is not yet implemented.
- `thread_participants`, `thread_labels`, and assignment are **architecture
  designs** (ARCHITECTURE §6), not current D1 implementation.

**What must be built.**

1. **Delete.** Thread deletion implemented as the ARCHITECTURE §22 workflow
   (tombstone in D1, block Agent mutations, remove search documents, delete R2
   objects per policy, clear Agent storage, retain an audit tombstone), exposed
   as a two-step, audited operator/owner action with a grace path rather than a
   single destructive API.
2. **Labels.** Label definitions and per-thread label application, stored by the
   ThreadAgent and projected to D1 as a bounded global read model; label filters
   in the thread list and search.
3. **Empty, offline, and error recovery states.** Dedicated empty-inbox,
   offline, and failed-request UI states; stale thread data cleared on
   navigation or failed requests (existing rule, applied consistently).

**Already implemented in this workstream.**

- Resolve/reopen as the shared-workspace `active`/`resolved` status, with
  revision-guarded commands, D1 projection, audit, and auto-reopen on the first
  successful non-duplicate canonical inbound commit.
- Mark unread via the audited state-revision path.
- Stable bounded cursor pagination for thread lists and metadata search, with
  browser and CLI continuation controls.
- Bounded long-thread message pages with browser “load older” support and
  monotonic `threadSeq` cursors.

**Dependencies and constraints.**

- Thread-list and search pagination follow cursor pagination on
  `(last_activity_at, thread_id)`; never offset pagination. The search cursor
  backend already exists and is the model for the thread-list route.
- Delete/label filters operate entirely on D1 projections; they must not wake
  ThreadAgents. Resolve/reopen and mark-unread already follow this rule.
- Deletion reuses the merge/split migration workflow designed in ARCHITECTURE
  §16 and never hard-deletes before the retention window.

**Non-goals and safety.**

- No automatic merging/splitting of threads by subject or sender similarity.
- Deletion is a workflow, not a single SQL statement; destructive actions are
  audited with actor, thread, and idempotency key.
- No per-user folders or per-user views (shared workspace only).

**Acceptance criteria.**

- The thread list and search results paginate with stable cursors and bounded
  pages; "load more" works in the browser without losing filter state.
- A long thread loads as pages; "load older" is stable and cannot skip messages.
- Delete and label actions update the list projection without a reload and are
  audited.
- Deletion removes threads from normal queries, blocks Agent mutations, and
  retains the minimum audit tombstone; rollback metadata survives verification.
- Resolve/reopen and mark unread remain audited, projection-consistent, and
  conflict-safe.
- Empty, offline, and error states render on desktop and mobile.
- Tests cover pagination stability, filter correctness, and the delete workflow.

---

## P1 — Persistent drafts (outbound attachments complete)

**Outcome.** A composer that supports composing new conversations and replying
with persistent drafts that survive navigation. Outbound attachments are
already implemented; persistent drafts remain the remaining work in this
workstream.

**Foundations that already exist.**

- New-outbound-conversation composition (`POST /api/compose`) through
  provisional thread entries and the approved send-intent workflow.
- Two-phase approval (`prepare` → `confirm`), immutable approved payload
  snapshots in R2, body-hash enforcement, and idempotency (`worker/index.ts`,
  `send-intent.ts`).
- Outbound attachments:
  - Upload endpoints for reply (`POST /api/threads/:threadId/attachments`) and
    compose (`POST /api/compose/:mailboxId/attachments`), authenticated and
    thread/mailbox-bound.
  - Mailbox-scoped immutable R2 keys derived from SHA-256 checksums; duplicate
    uploads are idempotent no-ops.
  - Typed checksum handles (`AttachmentHandle`) included in the approved payload,
    sorted deterministically so the payload hash is stable regardless of client
    ordering.
  - Exact R2 bytes re-verified (size + SHA-256) before Email Service is called,
    and reused across retries, `reconcileAccepted`, and `resubmit`.
  - Conservative bounds: 32 attachments and 5 MiB total message/attachment size.
  - Composer UI add/remove with `AttachmentComposer` for both reply and compose.
- ThreadAgent SQLite `attachments` table already stores attachment metadata and
  R2 keys generically (per-message), so outbound attachment rows follow the same
  shape.

**What must be built.**

1. **Persistent drafts.** Explicit draft persistence is a deliberate change to
   the current "browser owns the draft" policy (ARCHITECTURE §11). Requirements:
   - Store drafts in ThreadAgent-owned state (a draft table versioned via
     `schema_meta` migrations), keyed by thread, owner, content revision
     base, and updated-at, with bounded size.
   - Drafts are **not** canonical conversation messages, never projected as
     messages, and excluded from search and delivery projections.
   - Drafts are written through an authenticated, boundary-preserving endpoint
     and are visible only to their owner (and operators when audited).
   - An explicit conflict rule: a draft based on a stale content revision is
     surfaced for reload/confirm, matching the existing optimistic-concurrency
     rules.
   - Update ARCHITECTURE.md's draft policy when this ships.
2. **Composer UI.** Reply and compose surfaces that reuse the editor, with
   recovery of persisted drafts on navigation, explicit discard, and clear
   "draft saved/unsaved" states.
3. **Testing.** Draft save/load/ownership, stale-revision conflicts, and
   draft/approval conflict cases.

**Dependencies and constraints.**

- Drafts must not change content revision and must not appear in canonical
  conversation, search, or AI context.
- Approved payload snapshots with attachment references must remain byte-
  identical across retries and operator resolution (already enforced by the
  existing outbound-attachment implementation).
- Bounded limits mirror inbound extraction limits; oversized or unextractable
  uploads produce safe error categories, never silent partial payloads.

**Non-goals and safety.**

- No autonomous sending; drafts and attachments still require human approval.
- No client-authoritative actor or payload fields.
- No storing attachment bytes in D1 or Agent SQLite.

**Acceptance criteria.**

- A draft survives navigation and is recoverable by its owner; discarding is
  explicit and audited.
- Drafts never appear in message history, search, or AI context; stale-revision
  conflicts are surfaced.
- Outbound attachments continue to send, retry, and `reconcileAccepted`-recover
  using the same R2 bytes.
- Upload limits and safe error categories remain tested.

---

## P2 — Unresolved-mail and recovery operator surfaces

**Outcome.** Operators can see and act on everything that cannot fully
reconcile automatically: stuck `submitting`/`uncertain` send intents,
unresolvable delivery routes, orphaned inbound R2 objects, and reconciliation
health — without waking every ThreadAgent.

**Foundations that already exist.**

- Global `send_intent_projection` in D1 (thread + idempotency key, state,
  provider id, error category) for scanning stuck intents without fan-out.
- Explicit, audited uncertain-intent resolution API
  (`POST /api/threads/:threadId/send-intents/:intentId/resolve` with `cancel`,
  `reconcileAccepted`, `resubmit` semantics).
- `route_repair_requests` (bounded, surfacing lost delivery routes),
  `inbound_objects` orphan/retention bookkeeping, `reconciliation_checkpoints`,
  and a scheduled bounded reconciliation pass.
- `GET /api/threads/:threadId/send-intents` (per-thread intent listing).

**What must be built.**

1. **Workspace-wide unresolved surfaces.** Admin/operator endpoints (scoped
   `send:approve` or a future operator role) that list across the workspace:
   - `submitting`/`uncertain` send intents (via `send_intent_projection`),
     filterable by Product/Domain and mailbox.
   - `route_repair_requests` in `pending`/`unresolvable` state.
   - Orphaned or stale `inbound_objects` receipts.
   - Reconciliation checkpoints and per-kind cursor/lag.
2. **Recovery UI.** An operator view that navigates from an unresolved row to
   the owning thread, shows the exact resolution options per intent state
   (never offering `resubmit` for a provider-confirmed acceptance), and records
   who resolved what and when.
3. **Status surfaces.** Reasonable health indicators: outbox depth, projection
   lag, search-index lag, dead-letter visibility — backed by the identifiers
   already carried through logs.

**Dependencies and constraints.**

- Cron continues to handle only the safe subset (stale `submitting` →
  `uncertain`, surfacing/logging); every resolution is an explicit, audited
  operator action.
- Surfaces are D1 projection reads; canonical state stays authoritative in
  ThreadAgent SQLite.
- Boundary rules apply: operator surfaces remain inside the shared workspace
  and preserve Product/Domain/mailbox filtering.

**Non-goals and safety.**

- No automatic resubmit of uncertain intents, ever.
- No deleting fresh or uncertain R2 objects.
- No exposing bodies, payloads, or SMTP diagnostics.

**Acceptance criteria.**

- A stuck intent, lost route, or orphaned object is visible workspace-wide and
  reachable from the UI with the correct resolution affordances.
- Resolution actions are audited with actor and outcome; cron never performs a
  resolution.
- Reconciliation health indicators reflect checkpoint state accurately.

---

## P2 — Domain and mailbox provisioning assistance

**Outcome.** The admin experience walks an operator through everything required
to bring a new Product/Domain and mailbox online, distinguishing what the
application can do from what must be completed in the Cloudflare dashboard.

**Foundations that already exist.**

- Product/Domain and mailbox CRUD, enable/disable, onboarding-state tracking
  (routing/sending/SPF/DKIM/DMARC), gating, and audit behind `/api/admin`
  (admin router, admin UI).
- Enforcement of `active` + `routingOnboarded` for inbound and `active` +
  `sendingOnboarded` for outbound.
- Safe deletion (409 when data is present).

**What must be built.**

1. **Onboarding guidance.** An in-product checklist per Product/Domain that
   maps each required step to either an application action or an external
   Cloudflare action:
   - Add the mailbox address to the Worker's `send_email` `allowed_sender_addresses`
     binding (external; the runtime binding allow-list is not D1-configurable).
   - Onboard Email Sending and Email Routing for the domain (external).
   - Create the Email Routing rule that forwards the mailbox to this Worker
     (external; document the exact rule, as the ROADMAP launch blocker calls
     for).
   - Subscribe the delivery-events queue per sending domain (external; see P0).
   - Mark routing/sending onboarded in the UI after the external steps are done.
2. **Setup-state clarity.** Admin UI that shows, per mailbox, what is blocking
   inbound and what is blocking outbound, with the external vs. application
   origin of each blocker made explicit.
3. **Provisioning audit.** Extend audit coverage for checklist state changes
   and onboarding edits, matching the existing config-audit rule.

**Dependencies and constraints.**

- External steps are documented and surfaced and are treated as guidance-only
  in this plan: the Worker has no privileged account-management credential or
  configuration to perform them today. Future automation would require an
  explicit security design and narrowly scoped account credentials, which is
  out of scope.
- Gating logic (`active` + onboarding flags) remains authoritative at runtime.

**Non-goals and safety.**

- No attempting to programmatically create Email Routing rules or queue
  subscriptions from the Worker; absent a privileged credential/configuration
  and an explicit security design, these remain dashboard-side manual steps.
- No weakening the onboarding gate to reduce external friction.

**Acceptance criteria.**

- An operator can determine, per mailbox, exactly which remaining step blocks
  inbound and which blocks outbound, and whether each step is application-side
  or dashboard-side.
- The checklist matches ROADMAP/README's external-setup steps and does not imply
  automation.

---

## Completed — Safely sanitized inbound HTML

**Status: complete in code.** Received HTML email is rendered in the browser
after passing a versioned, rigorously tested sanitization policy, with plain
text still the default for any content that fails sanitization.

**Implementation summary.**

- A versioned v1 server-side sanitization policy (`worker/html-sanitizer.ts`)
  blocks scripts, event handlers, forms, frames, SVG/MathML, remote images, and
  unsafe links; allowed content is limited to a conservative formatting/links
  subset.
- Sanitization is performed lazily on first read, cached in ThreadAgent SQLite
  (`messages.sanitized_html`, `sanitized_html_policy_version`, `sanitized_at`),
  and served on demand by `GET /api/threads/:threadId/messages/:messageId/html`.
- The client renders sanitized inbound HTML only in a sandboxed no-referrer
  iframe (`SafeHtmlFrame`) with a restrictive in-document CSP; external
  resources and images are blocked. Raw inbound HTML is never rendered by the
  client.
- Plain text remains the default view; an opt-in "Show HTML" toggle per message
  falls back to plain text when sanitization yields nothing usable.
- Unit tests cover scripts, event handlers, protocol tricks, and malformed HTML;
  integration tests verify the on-demand endpoint and cache behavior.
- React Email remains strictly outbound-only; it is never used as an inbound
  parser or sanitizer.

---

## P2 — Realtime workspace updates

**Outcome.** The shared inbox reflects new mail, unread changes, delivery-state
changes, labels, and (later) assignments and presence without manual reloads,
while preserving the boundary and authentication rules.

**Foundations that already exist.**

- Content/state revisions and projection sequences that give every thread a
  monotonic change signal.
- D1 projections update idempotently; the Worker already resolves thread
  directory rows before any Agent contact.
- ARCHITECTURE §4.1 explicitly contemplates authenticated Agent WebSockets that
  resolve the requested thread through D1 before connecting.

**What must be built.**

1. **A realtime channel design decision** chosen from:
   - Authenticated server-sent events or WebSocket endpoint on the Worker that
     pushes thread-list and thread-detail update events, re-authorizing each
     subscriber's mailbox/Product/Domain boundary.
   - Or bounded, cursor-based polling keyed off `projection_sequence`/revisions
     (less infrastructure, still "realtime enough" for an operational inbox).
   The choice is recorded in ARCHITECTURE before implementation.
2. **Subscription model.** Workspace-scoped feed (new thread, delivery change,
   unread change) filtered by the subscriber's effective boundary; no
   cross-boundary leakage through a shared channel.
3. **UI integration.** Optimistic list updates, delivery badges updating in
   place, and stale-data clearing on reconnect/failure. Presence (who is looking
   at a thread) is covered under Team workflows and uses the same channel.

**Dependencies and constraints.**

- If Agent WebSockets are used, connections authenticate, resolve the requested
  thread through D1, and are never exposed as unauthenticated generic
  `/agents/*` access.
- Event payloads carry identifiers and bounded projections only; never message
  bodies, BCC, or payloads.
- Realtime delivery must not become a second canonical store; it reads from the
  same D1 projections and Agent RPCs.

**Non-goals and safety.**

- No unauthenticated channels; no per-user tenant views.
- No pushing canonical bodies or approved payloads through the channel.
- No fan-out that wakes every ThreadAgent per update.

**Acceptance criteria.**

- A new message, unread change, or delivery-state change appears in the open
  inbox/thread within the chosen latency bound without a manual reload.
- Subscribers cannot receive updates for mailboxes/Product/Domains outside
  their boundary.
- Disconnects recover and clear stale data.

---

## P3 — Backup, export, and retention

**Outcome.** Workspace email is backed up on a schedule, exportable on demand,
and deletable under a configured retention policy — with a practiced restore
path and the audit trail required by ARCHITECTURE §22.

**Foundations that already exist.**

- ARCHITECTURE §22 defines the deletion workflow (tombstone → block mutations →
  search removal → R2 deletion per policy → clear Agent storage → retain audit
  tombstone) and the export model (enumerate threads via D1, request canonical
  JSON snapshots per Agent, reference raw MIME/attachments in R2, periodic
  export snapshots).
- R2 already stores immutable raw MIME, attachment bodies, and approved
  payloads; inbound-object retention bookkeeping columns exist.

**What must be built.**

1. **Retention configuration.** A shared-workspace retention policy, per data
   class (raw MIME, attachments, normalized messages, audit events, AI
   telemetry, failed send intents), stored in D1, with lifecycle rules that never
   delete earlier than the policy.
2. **Deletion UI and jobs.** Admin-driven deletion workflows that execute the
   ARCHITECTURE §22 sequence as an audited job (reusing migration-job
   machinery), with scope confirmation and a defined grace period.
3. **Export.** Admin-triggered on-demand exports (JSON snapshots + R2
   references) and scheduled periodic export snapshots in R2; exports enumerate
   through D1 and page per Agent.
4. **Restore tooling.** Restore must rebuild ThreadAgents, D1 projections,
   routing indexes, and search documents from snapshots and R2 content; build
   and test reverse export before legacy rows can be retired.

**Dependencies and constraints.**

- Retention policy is workspace-wide and configurable; deletion is a workflow,
  not a single SQL statement.
- Objects are never deleted while fresh or while ownership is uncertain.
- Audit tombstones survive deletion per the minimum retention requirement.
- Export/restore drills are part of acceptance (see ARCHITECTURE §26 end-to-end
  checks).

**Non-goals and safety.**

- No hard-deleting legacy D1 rows before the defined rollback window and a
  verified reverse export.
- No deleting R2 objects referenced by ThreadAgent-local metadata merely because
  D1 lacks a reference.

**Acceptance criteria.**

- Scheduled export snapshots land in R2 and on-demand export produces the
  documented JSON shape with R2 references.
- A deletion job tombstones, blocks mutations, removes search documents,
  deletes R2 objects per policy, clears Agent storage, and retains the audit
  tombstone.
- Restore rebuilds a workspace from snapshots and is verified by a drill.

---

## P3 — Team workflows

**Outcome.** Collaborators in the shared workspace can assign threads, add
internal notes and mentions, see presence, avoid conflicting replies, operate
under explicit workspace roles, and inspect activity history — without turning
the workspace into a per-user tenant system.

**Foundations that already exist.**

- Shared workspace with authorized users; Cloudflare Access identity is the
  actor basis; scoped API tokens exist.
- Audit events already record actor, action, mailbox/thread/message, and
  idempotency, covering activity history at the action level.
- Optimistic-concurrency (content/state revision) rules already prevent stale
  send conflicts, which is the core of conflict prevention.
- ARCHITECTURE's projection rules for `thread_labels` and assignment ("Agent
  owns state, D1 provides the global read model") are the intended design.

**What must be built.**

1. **Workspace roles.** Owner, operator, and read-only roles for workspace
   users, enforced by the Worker alongside Access identity; roles gate
   destructive, config, and outbound actions. Roles are workspace roles, not
   tenant isolation.
2. **Assignment.** Assignee on threads, stored by the ThreadAgent (state
   revision) and projected to D1; assignee filters in the thread list and
   search; assignment history audited.
3. **Internal notes and mentions.** Thread-scoped notes that are not canonical
   conversation content, stored by the ThreadAgent, bounded, projected to D1 as
   metadata, and visible only to workspace users with the required role; mention
   notifications ride the realtime channel (P2).
4. **Presence and conflict prevention.** Presence via the realtime channel
   (who has a thread open / is editing), plus the existing revision checks to
   warn on concurrent draft/send.
5. **Activity history UI.** A readable, bounded activity view over
   `audit_events` (scoped `audit:read` reserved in the token scope table),
   without exposing message bodies or BCC.

**Dependencies and constraints.**

- Notes, labels, and assignment never become canonical messages and never enter
  AI context or search bodies unless explicitly designed to.
- Roles stay workspace-level; no per-user tenant provisioning.
- Audit remains actor-based and idempotent.

**Non-goals and safety.**

- No per-user inboxes, folders, or tenant isolation.
- No exposing BCC, bodies, or approved payloads in activity or presence
  payloads.

**Acceptance criteria.**

- A user with the read-only role cannot perform outbound, destructive, or
  config actions; operators/owners can, and all actions are audited.
- Assignment and notes update list projections without waking all Agents and are
  filterable.
- Concurrent editing/sending warns via revision checks; presence reflects the
  realtime channel.

---

## P3 — Observability and analytics

**Outcome.** Operators can see ingestion, AI, sending, delivery, and search
health and latency per mailbox/Product/Domain, import Email Service analytics
before Cloudflare's retention window expires, correlate identifiers end to end,
and receive alerting on the failure classes ARCHITECTURE §21 defines.

**Foundations that already exist.**

- Server logs follow the ARCHITECTURE §21 conventions: log lines carry
  identifiers (thread, intent, event, provider message id, and related keys)
  and do not log message bodies, approved payloads, or secrets. The full §21
  correlation/metrics/alerting layer is not yet implemented.
- `ai_runs` rows are already written with model, prompt version, finish reason,
  token counts, and non-content error categories.
- Delivery-event receipts and reconciliation checkpoints provide measurable
  lag signals.
- Public liveness/readiness probes and the workspace-wide
  `/api/admin/operations-health` surface detect stale send intents, delivery
  receipts, route repairs, and migration jobs. External monitor/DLQ alert
  configuration remains a deployment gate in `PRODUCTION_RUNBOOK.md`.
- The CLI provides page-bounded portable thread exports with a structural
  verifier; D1/Agent PITR, R2 mirroring, and a recorded staging restore drill
  remain operational launch gates.

**What must be built.**

1. **Metrics and analytics ingestion.** A lightweight metrics store/aggregation
   for the ARCHITECTURE §21 latency/failure classes (ingestion, Agent RPC, R2,
   D1 projections, AI generation, Email Service submission, delivery events,
   search indexing, reconciliation) keyed by mailbox/Product/Domain where
   appropriate.
2. **Email Service analytics import.** An operator-facing mechanism to bring
   Email Service analytics into the workspace before Cloudflare's 31-day
   retention window expires (export/import or API-driven ingestion where
   available); never represented as automatic.
3. **Delivery and response-time metrics.** Per-mailbox delivered/bounced/
   deferred/complained counts and median response time, fed by the delivery
   recording already in place.
4. **Failure surfacing.** Admin views for ingestion, AI, sending, and
   delivery failures that reuse the recovery surfaces (P2) and link to the
   correlated identifiers.
5. **Alerting.** Alert conditions from ARCHITECTURE §21: growing outbox depth,
   stuck dispatches, uncertain sends, Queue dead-letter events, projection lag,
   search lag, and repeated Agent schema-migration failures.

**Dependencies and constraints.**

- Analytics views must preserve the "no message bodies in logs or projections"
  rule; only counts, states, identifiers, and latency.
- Alerting must not trigger automatic resends or resolution (operator-only).

**Non-goals and safety.**

- No attaching message content or payloads to metrics.
- No pretending Cloudflare analytics retention or export is under application
  control.

**Acceptance criteria.**

- Per-mailbox delivery and response-time metrics render in an admin view.
- An Email Service analytics import path is documented and usable before the
  31-day window.
- Failure surfacing links unresolved items to their recovery actions and
  correlation identifiers.

---

## P4 — AI enhancements

**Outcome.** AI-assisted email work beyond one-shot reply drafting: thread
summaries, classification, Product/Domain-specific instructions and tone,
documentation search for drafting, source attribution, feedback/evaluation
tracking, and prompt-injection/sensitive-data defenses — all human-approved and
all bounded to canonical content.

**Foundations that already exist.**

- Ephemeral one-shot reply drafting through `generateText()` with bounded
  canonical context and a clear untrusted-data boundary. Context is capped by
  message count, per-message characters, and total characters; each actor/thread
  is limited to ten draft attempts per five-minute fixed window.
- ThreadAgent SQLite schema tables exist and are versioned for
  `thread_summaries` (keyed by covered content revision) and `ai_runs`.
  `ai_runs` is already populated with non-content run metadata; `thread_summaries`
  is schema-only until the summary feature is built.
- Product/Domain `ai_instructions`, `ai_tone`, and `docs_search_scope` fields.
- AI Search over normalized R2 documents with re-authorization.

**What must be built.**

1. **Thread summaries.** On-demand and (optionally) periodic summary generation
   stored in `thread_summaries`, revision-keyed, used to bound long-thread
   context; exact older facts remain retrievable through search.
2. **Classification.** Intent, urgency, and sentiment classification as
   derived, revision-keyed artifacts used for filters and sort (with a UI
   toggle, never silently reordering mail).
3. **Product/Domain instructions and tone.** Apply the configured instructions/
   tone in drafting and expose which instruction set applied; support
   documentation search scope for retrieval-augmented drafting.
4. **Sources and evaluation.** Draft responses cite the Product/Domain
   documentation or canonical messages used; optional human feedback stored in
   `ai_runs` for evaluation; never store draft bodies or model reasoning.
5. **Defenses.** Prompt-injection detection and sensitive-data request detection
   as safeguards layered under human review; attribution to documentation
   sources; no autonomous send path.

**Dependencies and constraints.**

- AI context is built only from canonical inbound and accepted outbound
  messages plus revision-keyed summaries; drafts stay ephemeral or follow the
  P1 draft policy.
- `ai_runs` records non-content metadata only; no generated text, no reasoning.
- Rate-limit AI generation per actor/thread and bound context by tokens.

**Non-goals and safety.**

- No autonomous replies; every AI-derived send remains human-approved.
- No classifying or summarizing BCC recipients.
- No using AI Search results as an authorization source.

**Acceptance criteria.**

- A summary renders for a long thread and updates only when covered content
  revision changes.
- Classification and documentation-sourced drafts work within the configured
  scope and never surface content outside the user's boundary.
- Injection/sensitive-data test suites pass, and `ai_runs` contains evaluation
  metadata without bodies or reasoning.

---

## Explicitly out of scope

Unchanged from ROADMAP/ARCHITECTURE: autonomous general-purpose replies,
marketing or bulk campaigns, CRM functionality, external email providers and
IMAP synchronization, per-user tenants and tenant provisioning, and Think
sessions unless a concrete feature requires Think's chat lifecycle.

---

## Appendix: external Cloudflare configuration (currently manual)

These steps are currently performed in the Cloudflare dashboard or with
account-level tooling. They are guidance-only in this plan: the Worker has no
privileged account-management credential or configuration to perform them, so
the application surfaces and documents them rather than executing them. This
does not claim they are technically impossible to automate; future automation
would require an explicit security design and narrowly scoped account
credentials, which is deliberately out of scope today.

1. **Email Routing rule per mailbox** — forward each mailbox address to this
   Worker (provisioning workstream; the ROADMAP launch blocker asks for this to
   be created or documented).
2. **Email Sending + Email Routing domain onboarding** — enable and verify each
   sending/routing domain.
3. **`send_email` `allowed_sender_addresses` binding** — add each mailbox
   address; the runtime binding allow-list is external.
4. **Per-sending-domain Queues subscription to `email-hub-email-events`** —
   subscribe and select all six event types for each enabled sending domain
   (P0 delivery-status workstream).
5. **Optional AI Search instance creation** — only when full-body hybrid search
   is desired, add the binding/instance variable and create the
   `email-hub-messages` instance. Metadata search and AI reply drafting do not
   depend on it.
6. **Cloudflare Access** — protect the custom domain, set `AUTH_MODE`/`ACCESS_*`
   secrets, keep `workers_dev` and preview URLs disabled.
7. **Email Service analytics** — export/import within Cloudflare's 31-day
   retention window (P3 observability workstream).
