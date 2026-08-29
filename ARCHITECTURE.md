# Email Hub Architecture

## 1. Status and goals

This document defines the implemented architecture. Canonical normalized
messages and approved send intents live in one `ThreadAgent` per thread. The
mailbox-scoped `EmailAgent` is now an ingress coordinator for unsigned or
unresolved inbound mail, and D1 is the global directory and bounded projection
store. Legacy D1 message rows remain only for migration and rollback
compatibility. Remaining rollout work is tracked in `ROADMAP.md`.

The architecture must provide:

- one shared operational workspace for authorized users
- a unified inbox across many Product/Domain groups and mailbox addresses
- durable, correctly threaded inbound email
- human-approved outbound email with idempotent submission
- thread-local AI context without treating unsent drafts as messages
- global listing, filtering, search, audit, and delivery projections
- recovery from partial failure across independent Cloudflare storage systems

## 2. Organizational and trust boundary

Email Hub is not a per-user multi-tenant SaaS product. Authorized users operate
inside one shared workspace and manage the same collection of mailboxes.
Product/Domain is one combined organizational level, as represented by the
current UI, not separate Product and Domain hierarchies. Product/Domain groups
and mailbox addresses are first-class organizational, sending, and routing
boundaries; they are not user tenants.

The initial authorization policy grants approved workspace users access to the
shared inbox. Future owner, operator, and read-only roles remain workspace
roles, not tenant isolation. Authentication, mailbox sender restrictions, and
audit logging remain mandatory even with a shared workspace.

## 3. Architectural principles

1. **One Worker.** Keep Hono, Email Routing, Agents, Queue consumers, and static
   assets in one Worker until measured scaling requires separation.
2. **One Agent per email thread.** A thread is the unit of message ordering,
   drafting, approval, sending, and thread-local coordination.
3. **A mailbox ingress Agent handles unresolved mail.** A message without a
   verified thread route must pass through one mailbox-scoped coordinator for
   mailbox-wide deduplication and thread discovery.
4. **Custom domain tables, not Think.** Base Agents SDK instances own custom
   SQLite tables. Generic Think Session messages are not the canonical email
   schema.
5. **D1 is the control plane and global read model.** It stores configuration,
   directories, routing records, audit data, and bounded projections, not
   canonical normalized message bodies.
6. **R2 preserves immutable content.** Raw inbound MIME is stored before
   parsing. Attachments and normalized search documents also live in R2.
7. **Only real email enters the conversation.** Generated draft text is
   ephemeral. A human-approved payload becomes an outbound message only after
   Email Service accepts it.
8. **Every boundary is retry-safe.** R2, Agent SQLite, D1, AI Search, Queues,
   and Email Service do not share a transaction.

## 4. Component model

```text
Browser / API client
        |
        v
Hono API + Access authentication
        |                         \
        |                          \--> D1 control plane and projections
        v
ThreadAgent (one per thread) ------------> Workers AI
        |             |   \
        |             |    \------------> Email Service
        |             \-----------------> R2
        \-------------------------------> D1 outbox projections

Inbound Email Routing
        |
        v
Resolver chain
  1. verified signed reply -> ThreadAgent
  2. otherwise            -> MailboxIngressAgent
                                  |
                                  v
                              ThreadAgent

Email Sending events -> Queue consumer -> D1 route lookup -> ThreadAgent
AI Search            <- normalized searchable documents in R2
```

### 4.1 Hono Worker

The Worker owns:

- Cloudflare Access JWT verification and workspace authorization
- request validation and concise API responses
- D1 queries for mailbox and thread lists
- authenticated routing from an API thread ID to a `ThreadAgent`
- the inbound `email()` handler and resolver chain
- Email Sending event Queue consumption
- attachment download authorization
- reconciliation and migration entry points

Do not expose unauthenticated generic `/agents/*` access. If Agent WebSockets
are introduced later, authenticate the connection and resolve the requested
thread through D1 before connecting it to an Agent.

### 4.2 MailboxIngressAgent

There is one ingress Agent instance per mailbox ID. It is not the canonical
conversation store. It maintains a versioned custom SQLite schema containing:

- `schema_meta`: local schema version
- `inbound_receipts`: dedupe key, deterministic R2 key, resolved thread,
  processing state, and timestamps
- `routing_keys`: unique mailbox-scoped `Message-ID`/reference value to thread
  mapping
- `pending_dispatches`: target thread, receipt, attempt state, and retry time
- `ingress_outbox`: idempotent D1 routing/projection work

No table retains a canonical message body. Pending work reparses the immutable
R2 object when it must reconstruct a dispatch.

All unsigned or otherwise unresolved inbound email routes here. Serializing
this work per mailbox prevents two concurrent deliveries from creating
different threads for the same message.

The existing mailbox-scoped `EmailAgent` namespace can be evolved into this
role. Do not rename or delete a deployed Durable Object class without an
explicit Durable Object migration plan.

### 4.3 ThreadAgent

There is one base Agents SDK instance per D1 thread UUID. Resolve it
deterministically by name from the thread ID. The Agent owns:

- canonical normalized inbound messages
- canonical outbound messages accepted by Email Service
- recipients, RFC threading references, and attachment metadata
- thread-local unread and state transitions
- shared-workspace thread status (`active`/`resolved`) and revision-guarded resolve/reopen transitions
- human-approved outbound send intents
- delivery events
- durable projection and indexing outboxes
- derived AI summaries and generation telemetry

The Agent's SQLite database is the transaction boundary for one thread. It does
not use Think's `assistant_messages` as the email database.

### 4.4 D1

D1 stores information needed across Agents:

- shared workspace settings and approved user/role configuration
- Product/Domain identity, AI instructions, and onboarding/verification state
- mailboxes, sender restrictions, and routing configuration
- thread directory and list projections
- mailbox-scoped routing-key projections
- provider message ID to thread/message routes for delivery events
- audit events
- reconciliation checkpoints and migration state

D1 rows include bounded subject, participant, preview, count, status, and
timestamp projections. Thread status is a shared-workspace projection of the
ThreadAgent-owned state (`active` or `resolved`); it is not a per-user folder,
deletion marker, or tombstone. Sent is a D1 activity lens based on accepted
`outbound_routes`, not a thread status. Projections do not contain canonical
message bodies.

### 4.5 R2

R2 stores:

- full raw inbound MIME
- attachment bodies
- exact approved outbound payload snapshots and, when available, outbound MIME
- normalized search documents
- periodic thread export snapshots

Object keys are deterministic and include mailbox and internal message IDs.
Raw MIME is immutable after a successful write. Lifecycle rules must not delete
objects earlier than the workspace's configured retention policy.

### 4.6 Workers AI

Workers AI is called from the `ThreadAgent` for explicit user-requested AI
operations. The initial operation is one-shot reply drafting through the AI SDK
`generateText()` API. The Agent supplies bounded context from canonical
messages; the model does not own or persist the conversation.

### 4.7 Optional AI Search

AI Search is an optional derived full-body search index, not a dependency of the
canonical email or AI-drafting paths. When configured, it indexes normalized
text documents written to R2 and uses folder/custom metadata to identify
Product/Domain, mailbox, thread, and message boundaries. Use retrieval-only
`search()` for inbox search; do not ask AI Search to generate the inbox result.

D1 always provides immediate metadata search and filtering by subject,
participant, mailbox, status, and timestamps. When AI Search is disabled,
ThreadAgents do not enqueue indexing work and the API reports full-body search
as unavailable. This prevents an optional integration from creating an
unbounded retry backlog. Enabling it for an existing workspace requires an
explicit canonical-message backfill.

When enabled, full-body hybrid search is eventually consistent and the UI must
indicate indexing state. Every AI Search hit is re-authorized and hydrated
through D1 and its `ThreadAgent`; search results are never an authorization
source.

### 4.8 Email Service events

Subscribe each sending domain to Email Sending lifecycle events through Queues.
Handle `message.delivered`, `message.deferred`, `message.bounced`,
`message.failed`, `message.rejected`, and `message.complained`. Queue events are
deduplicated by `eventId`, routed by provider `messageId`, and recorded by the
owning `ThreadAgent`.

## 5. Identity and data model

Use `crypto.randomUUID()` for application-owned identifiers. Normalize
addresses to a canonical comparison form while retaining the original display
form.

```text
Workspace (one active shared workspace)
  -> Product/Domain (many)
       -> Mailbox (many)
Mailbox
  -> Thread (many; a thread never changes mailbox)
Thread
  -> Message (many)
       -> Recipient (many)
       -> Reference (many)
       -> Attachment (many)
  -> SendIntent (many)
```

Required invariants:

- mailbox addresses are globally unique after normalization
- every mailbox belongs to exactly one Product/Domain; it may be configured
  while disabled, but it cannot receive or send until the required sending
  domain and routing setup is verified
- every thread belongs to exactly one mailbox
- every message belongs to exactly one thread
- provider `Message-ID` and dedupe lookups are scoped to a mailbox
- a routing key identifies at most one active thread in a mailbox
- a send idempotency key identifies one immutable approved payload
- the same idempotency key with different content is rejected
- thread and message IDs are never derived from untrusted headers

## 6. D1 logical schema

The exact Drizzle schema is implemented through numbered migrations, but the
logical model is fixed here.

### Configuration

- `workspace_settings`
- `workspace_users` and future workspace roles
- `product_domains`
- `mailboxes`

Each Product/Domain record owns the identity shown in the product switcher,
including its name, color, AI tone/instructions, documentation-search scope,
and Email Routing, Email Sending, SPF, DKIM, and DMARC setup state. Mailbox
records define the Product/Domain foreign key, address, display name, enabled
state, and allowed sender identity.

### Thread directory and projection

`threads` contains:

- thread ID, mailbox ID, and Agent name
- normalized subject
- bounded participant projection
- bounded latest-message preview
- shared-workspace unread state and thread status (`active` or `resolved`)
- canonical message count
- last activity and creation timestamps
- Agent content revision and state revision
- monotonic projection sequence
- search-index content revision/status
- optional tombstone or redirect thread ID

`status` is a shared-workspace state owned by the ThreadAgent. `active` threads
appear in the Inbox; `resolved` threads appear in the Resolved view. Resolve and
reopen are revision-guarded, audited actions that commit atomically with the
Agent state, projection, and audit outboxes. The Sent view is not a status: it is
a D1 activity lens over non-tombstoned threads that own at least one accepted
`outbound_routes` row, and it intentionally overlaps Inbox and Resolved.

Queries use cursor pagination on `(last_activity_at, thread_id)`, not offset
pagination. Mailbox and Product/Domain filters operate entirely on D1 and apply to
all views, counts, and search.

`thread_participants` is a bounded projection of normalized participant
addresses and display names for cross-thread participant filtering. Future
`thread_labels` and assignment projections follow the same rule: the
ThreadAgent owns state and D1 provides the global read model.

### Routing and ingestion projections

- `message_routes`: mailbox-scoped normalized routing key to thread/message ID
- `outbound_routes`: provider message ID to thread/message ID
- `inbound_objects`: deterministic R2 key, mailbox, thread, processing state
- `delivery_event_receipts`: event ID and processing state

These tables contain operational identifiers, not message bodies. Unique
constraints make their upserts idempotent.

### Audit and operations

- `audit_events`
- `reconciliation_checkpoints`
- `migration_jobs`

Audit events cover send approval, accepted sends, failed/uncertain attempts,
manual routing changes, merge/split operations, attachment downloads, mailbox
configuration, and destructive retention actions.

## 7. ThreadAgent SQLite schema

Every ThreadAgent maintains a `schema_meta` version and upgrades its own SQLite
database transactionally before serving requests. Migrations are additive and
must work for dormant existing instances when they next wake.

### `thread_state`

One row containing thread ID, mailbox ID, subject, status, shared-workspace
unread state, content revision, state revision, projection sequence, message
count, last activity, and creation time. The Agent verifies that the requested
mailbox/thread identity matches this immutable row.

Status is `active`, `resolved`, `migrating`, or `tombstoned`. Only `active` and
`resolved` may transition via the API; `migrating` and `tombstoned` are
immutable. A successful non-duplicate canonical inbound commit automatically
reopens a `resolved` thread to `active` and marks it unread, emitting an audit
projection; duplicate deliveries and outbound sends do not reopen a resolved
thread.

Content revision changes only when canonical conversation content changes.
State revision changes for read, status, label, or assignment updates. Resolve
and reopen use the state revision for lost-update protection. The projection
sequence changes for every projected mutation. Draft and send staleness checks
use content revision, so marking a thread read does not invalidate an editor.

### `messages`

Canonical messages only:

- internal message UUID
- monotonically assigned thread-local sequence
- direction: inbound or outbound
- provider message ID when available
- RFC `Message-ID` and `In-Reply-To`
- sender identity and reply-to
- subject
- bounded normalized plain text
- optional bounded untrusted HTML
- R2 raw/payload object key
- dedupe key
- accepted/received and occurred timestamps
- originating send-intent ID for outbound messages

Unique constraints cover dedupe keys, non-null provider IDs where supported,
and one canonical outbound message per send intent. HTML is never rendered
without sanitization.

### `message_recipients`

Stores To, CC, and BCC recipients separately with normalized address, display
name, and recipient type. BCC is returned only to authorized workspace users
and never exposed through public logs.

### `message_references`

Stores ordered RFC `References` values. Values remain untrusted hints and are
used only with mailbox-scoped routing records.

### `attachments`

Stores filename, media type, size, content ID/disposition, R2 key, checksum,
and extraction state. Attachment bytes never live in SQLite.

### `send_intents`

Stores the exact human-approved outbound command:

- intent UUID and stable idempotency key
- actor identity
- immutable recipients, subject, and body snapshot
- body hash
- source content revision and latest message ID
- state and attempt count
- provider message ID when known
- last error category and timestamps

States are `approved`, `submitting`, `accepted`, `uncertain`, `failed`, and
`cancelled`. This row is not a conversation message.

### `message_deliveries`

Stores per-recipient Email Service delivery state and the latest provider event
metadata. Delivery states include queued/accepted, deferred, delivered,
bounced, failed, rejected, and complained. Events update state monotonically;
duplicate or older events do not regress a terminal state.

### `projection_outbox`

Stores versioned events for D1 thread projections, routing projections, search
documents, and audit side effects. The domain mutation and outbox row are
committed in one Agent SQLite transaction. Outbox delivery is idempotent and
retriable.

### `thread_summaries` and `ai_runs`

Summaries are derived artifacts keyed by the highest covered content revision.
They may be retained to bound long-thread context. `ai_runs` stores model,
prompt version, timing, finish reason, token usage, and non-content error data.
It does not store generated draft bodies or model reasoning.

## 8. Email resolver architecture

The installed Agents SDK defines an `EmailResolver` as an async function that
returns `{ agentName, agentId }` or `null`. Compose resolvers in this order:

1. **Secure reply resolver.** Call
   `createSecureReplyEmailResolver(EMAIL_SECRET)`. A valid signature may route
   directly to the named `ThreadAgent` instance.
2. **Mailbox ingress resolver.** Resolve the envelope recipient to an enabled
   mailbox in D1 and return its `MailboxIngressAgent` instance.
3. **Reject.** Unknown or disabled recipients are rejected.

Do not route directly from unsigned `X-Agent-*` headers. The SDK's old
header-based resolver is removed because it allowed IDOR through spoofed
headers. Signed routing proves that the routing metadata was issued by this
application; it does not authorize the external sender.

The resolver must not consume the raw stream. `Message-ID`, `In-Reply-To`, and
`References` are parsed by the target Agent from the one buffered raw message.

## 9. Inbound ingestion

### 9.1 Signed reply path

1. The resolver verifies signed routing metadata and routes to a ThreadAgent.
2. The Agent confirms the thread is active and the envelope recipient matches
   its configured mailbox.
3. The Agent reads the raw stream exactly once into a bounded buffer.
4. It computes a deterministic dedupe key from mailbox plus RFC `Message-ID`,
   or mailbox plus raw SHA-256 when no usable ID exists.
5. It writes raw MIME to a deterministic R2 key derived from mailbox and the
   dedupe hash before normalization; retries therefore address the same object
   even though internal message IDs are random UUIDs.
6. It parses and validates bounded normalized fields.
7. In one SQLite transaction it inserts the message, recipients, references,
   attachment metadata, advances content revision and projection sequence, and
   inserts outbox rows.
8. Duplicate delivery returns success without changing counts or unread state.
9. Outbox processing updates D1 routing/thread projections and writes the
   normalized R2 search document.

### 9.2 Unsigned or new-message path

1. The resolver routes by recipient to the MailboxIngressAgent.
2. The ingress Agent reads the stream once, computes the mailbox-scoped dedupe
   key, and preserves raw MIME in R2.
3. Its serialized SQLite transaction claims the receipt and parses routing
   headers.
4. It resolves a thread using, in order:
   - exact mailbox-scoped `In-Reply-To`
   - mailbox-scoped `References`, newest value first
   - otherwise a new random thread UUID
5. Subject or sender similarity alone never auto-merges a thread.
6. The ingress Agent records a pending dispatch containing the R2 pointer,
   dedupe key, and target thread before calling the ThreadAgent.
7. For a new thread, the first ThreadAgent transaction initializes immutable
   thread/mailbox identity from verified mailbox configuration. The ThreadAgent
   then idempotently ingests the normalized message and R2 pointer.
8. The ingress Agent marks dispatch complete and registers all usable routing
   keys after the ThreadAgent confirms commit.
9. Failed dispatches remain pending and are retried by an alarm or explicit
   reconciliation without rereading the original email stream.

The R2 object and stored dispatch metadata make the operation replayable after
the original email event has ended. A retry reparses the immutable R2 object;
the mailbox ingress database does not become another message-body store.

### 9.3 Auto-replies and abuse

Use `isAutoReplyEmail()` and standard headers to identify automatic responses.
Store legitimate auto-replies when relevant, but never generate an automatic
outbound response to them. Enforce message-size, attachment-size, sender, and
rate limits before expensive parsing or AI work.

## 10. Reading and updating threads

### Thread list and views

The API reads cursor-paginated D1 projections. It filters by Product/Domain,
mailbox, and view (`inbox`, `sent`, `resolved`) without waking ThreadAgents.
Inbox is `status = active`; Resolved is `status = resolved`; Sent is any
non-tombstoned thread with an accepted `outbound_routes` record. Sent overlaps
Inbox and Resolved by design. Scoped counts for the three views are served from
D1 projections.

### Thread detail

The API authenticates the user, resolves the D1 thread row, and calls the
ThreadAgent for canonical messages. The Agent returns a bounded page ordered by
its monotonically assigned message sequence. D1 projections are never used as
message detail.

Reading a thread has no write side effect. Marking read/unread and resolving or
reopening a thread are separate Agent commands that update thread state and emit
D1 projections. Resolve and reopen are guarded by the current state revision and
commit atomically with the projection and audit outboxes.

### Optimistic concurrency

Every thread response includes content revision, state revision, and latest
canonical message ID. Content-sensitive commands include the content revision
they were based on. Commands that would send stale work after a new canonical
message return a conflict and require the UI to reload or explicitly confirm.
State-only commands use state revision where lost-update protection is needed.

### Inbox, Sent, and Resolved semantics

The browser exposes three first-class list views backed by D1 projections:

- **Inbox** — active (`status = active`) threads.
- **Resolved** — explicitly resolved (`status = resolved`) threads; this is a
  shared-workspace status, not a per-user state, deletion/tombstone, or folder.
- **Sent** — any non-tombstoned thread that has at least one accepted outbound
  route (`outbound_routes`). It is an activity lens, not a thread status, and it
  intentionally overlaps Inbox and Resolved.

Product/Domain and mailbox boundaries apply to every view, count, and search.
The canonical thread detail URL is `/thread/:id?view=...`; the view parameter
only affects which list the browser returns to and does not change thread
authorization or canonical state.

A successful non-duplicate canonical inbound commit automatically reopens a
resolved thread back to active and marks it unread. Duplicate inbound delivery
and accepted outbound sends do not reopen a resolved thread. The auto-reopen is
committed in the same Agent SQLite transaction as the message and its projection
and audit outboxes, so D1 projections remain retry-safe.

## 11. AI drafting

1. The authorized user requests a draft for a thread content revision.
2. The ThreadAgent loads only canonical inbound and accepted outbound messages.
3. It builds structured model messages rather than concatenating an unlabelled
   transcript.
4. Context contains mailbox and Product/Domain identity, participants, subject,
   explicit Product/Domain instructions, and a clear boundary marking email content as
   untrusted data rather than instructions.
5. Short threads include full bounded text. Long threads use the latest
   messages plus a revisioned summary; exact older facts remain retrievable
   through thread-local search when tool use is introduced.
6. The Agent calls `generateText()` with an evaluated model configuration.
7. It validates non-empty output and records safe run metadata.
8. It returns `{ draft, basedOnContentRevision, latestMessageId }` to the
   editor.

The draft body is not stored in Agent SQLite, D1, R2, logs, audit metadata, or
AI conversation history. The browser owns it until the user discards, edits, or
approves it. Navigating away may lose it by design unless a future explicit
draft-saving feature changes this policy.

AI output never sends automatically. Prompt injection detection, sensitive-data
checks, and documentation-source attribution are additional safeguards, not a
replacement for human review.

## 12. Human approval and outbound sending

### 12.1 Approval

The client submits the exact edited payload, stable idempotency key, and
`basedOnContentRevision`. The authenticated Hono layer supplies the verified
actor identity; actor fields from the client are never trusted. The
ThreadAgent:

1. validates recipients, body bounds, mailbox sender identity, content
   revision, and any attachment handles
2. verifies that attachment handles belong to the thread's mailbox and enforces
   the conservative count/total budget
3. computes a body/payload hash that covers the exact attachment handles and
   checksums
4. returns the existing result for the same key and same payload
5. rejects the same key with a different payload
6. transactionally inserts an `approved` send intent and audit outbox event

Persisting this approved command is required for safe retries. It is not stored
as a message and does not appear in conversation history.

### 12.2 Submission

1. Transition the intent from `approved` to `submitting` before the external
   call.
2. Call the Agent SDK `sendEmail()` with the configured Email Service binding,
   mailbox sender, `In-Reply-To`, and `EMAIL_SECRET` for signed reply routing.
3. If Email Service returns a provider message ID, transactionally mark the
   intent `accepted`, insert the canonical outbound message and initial delivery
   rows, advance content revision and projection sequence, and create outbox
   records.
4. Only now does the outbound content appear in the conversation.
5. Register the provider message route in D1 and the mailbox ingress routing
   index through the outbox.

### 12.3 Failure and uncertainty

If Email Service definitively rejects the request before accepting it, mark the
intent `failed`; no message is created. A user may retry through an explicit
command that preserves or replaces the approved intent according to the API
contract.

If the call times out, the connection fails, or the Agent crashes while the
intent is `submitting`, mark or recover it as `uncertain`. Do not automatically
resend an uncertain intent because Email Service may already have accepted it
and the sending API does not provide an application idempotency contract here.
Reconcile it from provider events/logs where possible or require an operator
decision. This favors preventing duplicate email over automatic retry. Operators
resolve an `uncertain` intent explicitly through the Hono API (`cancel`,
`reconcileAccepted`, or `resubmit`); cron never resends an uncertain intent.

## 13. Delivery tracking

The Queue consumer validates the event schema version and claims an idempotent
`delivery_event_receipts` row by `eventId`. A receipt remains pending until the
owning ThreadAgent confirms commit; row existence alone does not mean the event
was processed. The consumer looks up the provider `messageId` in D1
`outbound_routes`, then calls the owning ThreadAgent.

The ThreadAgent records the event and updates the recipient delivery state.
Deferred is non-terminal. Delivered, bounced, failed, rejected, and complained
are terminal according to event metadata. Hard bounces and complaints are never
retried by Email Hub; Cloudflare handles its own soft-bounce retry behavior.

If an event arrives before its D1 route projection, the Queue message is retried
with bounded backoff. Exhausted events go to a dead-letter path and
reconciliation process rather than being discarded.

## 14. Attachments and HTML

Inbound raw MIME is preserved before attachment extraction. Each extracted
attachment receives a deterministic R2 key and checksum. Agent SQLite stores
only metadata and extraction state.

Outbound attachments are uploaded to immutable, mailbox-scoped R2 objects
keyed by SHA-256 checksum. The approved send-intent payload snapshot includes
the exact attachment handles and checksums, and the payload hash covers them so
retries, reconcile, and resubmit reuse the exact same bytes. A 32-count and
conservative 5 MiB total message/attachment bound is enforced before Email
Service is called.

Downloads always pass through an authenticated Worker endpoint that verifies
the thread/mailbox relationship before reading R2. Responses use safe content
types and `Content-Disposition`; active content is never rendered inline by
default.

Plain text is the default message view. Inbound HTML is untrusted; it is
sanitized server-side under versioned policy v1, cached in ThreadAgent SQLite,
and served on demand. The client renders sanitized inbound HTML only in a
sandboxed no-referrer iframe with external resources, images, scripts, forms,
and unsafe links blocked. Raw inbound HTML is never rendered. React Email
remains outbound-only.

## 15. Search

### Immediate metadata search

D1 answers subject, participant, Product/Domain, mailbox, status, label, and date
filters from thread projections. It also supplies cursor pagination and stable
result ordering.

### Optional full-body search

When AI Search is configured, a message commit enqueues a normalized R2 search
document containing searchable text and non-secret identifiers. AI Search
indexes those documents for hybrid keyword/semantic retrieval with
Product/Domain, mailbox, thread, and timestamp boundaries encoded in
folder/metadata. When it is disabled, D1 metadata search remains available and
no search-document outbox work is created.

Search results return identifiers and snippets. The Worker rechecks D1
authorization and fetches canonical content from the ThreadAgent. Deleted or
tombstoned messages are filtered even if the external index has not yet caught
up.

The UI treats full-body indexing as eventual and can show a short-lived
"indexing" state for new messages. A periodic job compares Agent search
content revisions with D1 search-index revisions and requests individual R2
document reindexing when they differ.

Never implement workspace search by waking and querying every ThreadAgent.

## 16. Threading, merge, and split

RFC headers are untrusted grouping hints. Signed Agent routing is strongest,
followed by mailbox-scoped `In-Reply-To`, then newest-to-oldest mailbox-scoped
`References`. Missing or ambiguous hints create a new thread.

Automatic subject-based merging is prohibited. Manual merge/split is an
audited migration operation:

- create an audited D1 migration job, block normal mutations, and transition
  the affected Agents into migration mode in deterministic order; there is no
  cross-Agent transaction
- choose or create the destination ThreadAgent
- copy canonical rows idempotently while preserving original message IDs
- update mailbox routing aliases and D1 directory projections
- tombstone the source Agent and store a redirect to the survivor
- rebuild affected search documents
- keep rollback metadata until verification completes

Normal API access follows D1 redirects and never writes new messages to a
tombstoned Agent.

## 17. New outbound conversations

Composing outside an existing thread creates a provisional D1 thread directory
entry and initializes a ThreadAgent, but does not create a canonical message.
The user's submitted content follows the same approved send-intent workflow.

The thread becomes normally visible after Email Service accepts the first
message. A definitively failed or cancelled empty provisional thread can be
garbage-collected after its retention window; uncertain submissions remain
visible to operators until resolved.

## 18. Consistency protocol

### Authorities

- R2 is authoritative for immutable raw inbound content and attachment bytes.
- ThreadAgent SQLite is authoritative for normalized thread state.
- MailboxIngressAgent SQLite is authoritative for unresolved mailbox-local
  deduplication and dispatch state.
- D1 is authoritative for global configuration and is a rebuildable directory
  and read projection for Agent-owned state.
- Email Service events are authoritative for post-acceptance delivery status.

### Projection rules

- Canonical message mutations increment content revision; workflow/UI state
  mutations increment state revision; every projected mutation increments the
  projection sequence.
- The mutation and outbox event commit in one SQLite transaction.
- D1 applies a projection only when its projection sequence is newer than the
  stored one.
- An older retry can never overwrite a newer projection.
- Outbox delivery records destination, idempotency key, attempts, next retry,
  and completion time.
- Projection failure does not roll back canonical Agent state.

### Reconciliation

Scheduled reconciliation is bounded and checkpointed in D1. It repairs:

- R2 objects with incomplete ingestion records
- mailbox dispatches not committed by a ThreadAgent
- ThreadAgent outboxes not reflected in D1
- missing routing/provider ID projections
- search documents whose content revision lags canonical state
- send intents stuck in `submitting` or `uncertain`
- Queue delivery events without a route

Reconciliation is idempotent and never resends an uncertain email
automatically.

### Send-intent recovery

D1 carries a rebuildable `send_intent_projection` (thread_id + idempotency_key),
written monotonically through the ThreadAgent projection outbox, so operators and
scheduled reconciliation can list a thread's intents and identify stuck
`submitting`/`uncertain` intents without waking every ThreadAgent. Canonical
intents remain authoritative in ThreadAgent SQLite.

Resolving an `uncertain` intent is an explicit, audited operator decision via the
Hono API (`POST /api/threads/:threadId/send-intents/:intentId/resolve`); it is
never performed automatically by cron:

- `cancel` transitions the intent to `cancelled` (abandon; never sends; no
  canonical message).
- `reconcileAccepted` repairs forward a post-accept uncertain whose provider
  message id is known but whose canonical commit failed: it commits the message
  from the exact immutable payload snapshot with the known provider id and
  transitions to `accepted`, without resending.
- `resubmit` re-approves and resends ONLY when the provider has NOT confirmed
  acceptance (no provider message id), reusing the exact persisted payload
  snapshot and the intent's stable idempotency key. A provider-confirmed
  acceptance is never resubmitted (duplicate risk); it must be
  `reconcileAccepted` or `cancel`.

Cron handles only the safe subset without sending: stale `submitting` intents
(Agent crash mid-send) transition to `uncertain` for an operator decision, and
`uncertain` intents are re-projected and surfaced in logs. `submitPersistedIntent`
is an explicit operator-only path and is never invoked by the cron.

### Inbound R2 raw-object recovery

Raw inbound MIME is immutable in R2 and is the recovery source. Reconciliation
performs bounded, conservative stale-receipt recovery: a pending `inbound_objects`
receipt past a grace period whose raw object still exists is re-dispatched
idempotently by re-reading the immutable raw object; a receipt whose raw object is
missing is surfaced as an orphan. Objects are never deleted while fresh or when
ownership is uncertain. Outbound payload, attachment, and search objects are NOT
globally deleted just because D1 lacks a reference: their authoritative
references are ThreadAgent-local.

### Delivery route repair

When a pending delivery receipt has no `outbound_routes` row (the outbound-route
projection was lost), a bounded `route_repair_requests` record is surfaced. The
reconciliation pass re-joins the provider message id to the owning thread via the
send-intent projection's `provider_message_id` and asks the ThreadAgent to
re-enqueue the lost route idempotently (`repairOutboundRoute`). If the owner
cannot be identified, the record transitions to `unresolvable` for operator
action rather than inventing routing or being dropped.

## 19. API boundaries

The Hono API remains the only business API used by the browser, CLI, and MCP
server. The self-hosted Access application uses Managed OAuth for MCP clients;
Access resolves opaque OAuth tokens at the edge and the Worker validates the
injected Access JWT using the same issuer/audience rules as browser requests.
MCP does not accept Email Hub API tokens. Model-written JavaScript runs in an
isolated Code Mode Worker and can invoke only the fixed MCP operation set. A
one-shot in-isolate capability carries the verified Access identity into Hono
without forwarding a bearer credential; Hono re-authorizes every operation.
Provider submission remains a separate human-approved MCP tool and is never
callable from generated code.

Core resources:

- Product/Domain groups and mailboxes
- cursor-paginated thread summaries (Inbox / Sent / Resolved views)
- thread details and message pages, with a canonical `view` query parameter
- mark-read and revision-guarded resolve/reopen commands
- future label commands
- approved send-intent submission and status
- attachment download
- search
- delivery status and audit history

Browser-visible errors are stable and concise. Server logs retain structured
error categories and correlation IDs without message bodies, approved payloads,
secrets, or model reasoning.

## 20. Authentication and authorization

Cloudflare Access JWT verification happens inside the Worker and fails closed.
The local bypass remains loopback-only and explicit.

For each thread operation:

1. authenticate the actor
2. resolve the thread directory row in D1
3. verify the workspace role and mailbox action
4. invoke the deterministic ThreadAgent
5. have the Agent verify its immutable thread/mailbox identity

Signed email routing metadata is never treated as sender authorization. Inbound
sender restrictions, when configured, are evaluated separately. Destructive
and outbound actions are audited with actor, mailbox, thread, intent/message,
idempotency key, and timestamp.

## 21. Observability

Carry these identifiers through structured logs, traces, audit events, and
projections:

- request/correlation ID
- mailbox and thread ID
- internal message ID
- inbound dedupe key hash
- R2 object key
- send-intent/idempotency key
- Email Service provider message ID
- delivery event ID
- Agent content/state revisions and projection sequence
- AI model and prompt version

Do not log message bodies, attachment content, full recipient lists, approved
payloads, Access tokens, secrets, or model reasoning. Record latency and failure
metrics for ingestion, Agent RPC, R2, D1 projections, AI generation, Email
Service submission, delivery events, search indexing, and reconciliation.

Alert on growing outbox depth, stuck dispatches, uncertain sends, Queue
dead-letter events, projection lag, search lag, and repeated Agent schema
migration failures.

## 22. Retention, deletion, export, and recovery

Retention policy is configured for the shared workspace and may vary by raw
MIME, attachments, normalized messages, audit events, AI telemetry, and failed
send intents.

Deletion is a workflow, not a single SQL statement:

1. tombstone the D1 thread so it disappears from normal queries
2. block new Agent mutations
3. remove search documents and verify index deletion
4. delete R2 raw/attachment objects according to policy
5. clear ThreadAgent storage
6. retain the minimum required audit tombstone

Exports enumerate threads through D1 and request canonical JSON snapshots from
each Agent, with raw MIME and attachments referenced from R2. Periodic export
snapshots in R2 provide recovery beyond per-object Durable Object point-in-time
recovery. D1 exports protect configuration and directory state. Restore tooling
must rebuild ThreadAgents, D1 projections, routing indexes, and search documents
from those snapshots and R2 content.

## 23. Capacity and limits

- Bound normalized text and HTML per message; raw MIME remains in R2.
- Page messages and thread lists; never return an unbounded conversation or
  inbox.
- Monitor per-Agent SQLite size and export/archive pathological long threads
  before the Durable Object storage limit is approached.
- Limit AI context by tokens, not only characters.
- Rate-limit AI generation per actor/thread and inbound work per mailbox.
- Do not fan out requests across every ThreadAgent.
- Treat one extremely active thread as one serialized coordination unit; only
  reconsider this boundary with measured evidence.

## 24. Schema and deployment migrations

### D1

Add numbered migrations and keep Drizzle synchronized. Never edit an applied
migration.

### Agent SQLite

Store an explicit schema version in every Agent. Apply incremental,
transactional migrations when an instance starts. Migrations must be safe when
an old instance wakes after several releases and must not depend on global
in-memory state.

### Durable Object classes

Add new Agent classes through a new Wrangler Durable Object migration. Do not
rename or delete the existing mailbox class until deployed instances have an
explicit migration path. Run `npm run cf-typegen` after binding changes.

## 25. Migration from legacy deployments

1. Add `ThreadAgent` and evolve the current mailbox Agent into the ingress role.
2. Add D1 Product/Domain records, thread content/state revisions and projection
   sequences, routing/projection tables, migration state, and compatibility
   flags.
3. Implement and test ThreadAgent custom SQLite schema migrations.
4. Backfill each existing D1 thread into its deterministic ThreadAgent,
   preserving message IDs, ordering, dedupe keys, provider IDs, and R2 keys.
5. Verify per-thread counts and body hashes against D1.
6. Dual-write new ingestion to the target Agent and old D1 message table behind
   a migration flag while comparing results.
7. Switch thread detail, draft, and send APIs to ThreadAgent reads/writes.
8. Enable the secure-reply-plus-mailbox-ingress resolver chain.
9. Build normalized R2 search documents and validate AI Search results and
   deletion behavior.
10. Stop D1 canonical message writes after reconciliation is clean.
11. Retain old D1 message rows for a defined rollback window.
12. Build and test reverse export before deleting old rows in a later numbered
    migration.

The implementation supports this resumable, idempotent per-thread migration.
New deployments start on the ThreadAgent ownership model; existing deployments
must run and verify the backfill during rollout. Rollback remains possible until
the old D1 message table is deliberately retired after its defined window.

## 26. Testing requirements

### Deterministic unit tests

- address and header normalization
- dedupe and R2 key generation
- `In-Reply-To` and `References` resolution precedence
- projection-sequence comparisons
- send-intent state transitions and body-hash enforcement
- delivery-event monotonicity
- AI context selection and prompt boundaries

### Agent integration tests

- duplicate signed and unsigned inbound delivery
- missing `Message-ID` raw-hash dedupe
- concurrent new-message delivery to one mailbox
- Agent schema upgrades from every supported version
- failed R2, Agent, D1 projection, and dispatch steps
- outbox retries and reconciliation
- stale-content-revision draft/send conflicts
- same idempotency key with same and different payloads
- accepted, definitive-failure, and uncertain send paths
- out-of-order and duplicate delivery events
- attachment authorization
- thread tombstones and redirects

### End-to-end checks

- desktop and mobile inbox behavior
- Product/Domain and mailbox filters and pagination
- secure reply routing and unsigned fallback routing
- generated draft is absent from canonical history until accepted send
- full-body search authorization and indexing lag
- export, deletion, and restore drills

Automated tests never use a remote Email Service binding that can send real
email.

## 27. Explicitly deferred

- autonomous outbound replies
- per-user tenants or tenant provisioning
- marketing and bulk campaigns
- CRM behavior
- external IMAP/provider synchronization
- Think sessions without a concrete requirement for Think's chat lifecycle
- splitting the application into multiple Workers without measured need

## 28. Primary documentation

- Agents email routing: https://developers.cloudflare.com/agents/communication-channels/email/
- Agents SDK: https://developers.cloudflare.com/agents/
- Durable Object design: https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/
- Durable Object SQLite: https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/
- Email Service events: https://developers.cloudflare.com/email-service/platform/event-subscriptions/
- AI Search: https://developers.cloudflare.com/ai-search/
- D1: https://developers.cloudflare.com/d1/
- R2: https://developers.cloudflare.com/r2/
