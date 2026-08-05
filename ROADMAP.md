# Email Hub Roadmap

## Current MVP

- Unified inbox across product mailboxes
- One Email Agent per mailbox
- Inbound email ingestion
- D1 thread and message metadata
- Raw MIME storage in R2
- AI-generated reply drafts
- Human-approved outbound replies
- Responsive desktop and mobile interface

## Launch Blockers

### Authentication and authorization

- Verify Cloudflare Access identity inside the Worker.
- Restrict every mailbox, thread, draft, and send operation to authorized users.
- Add an audit record for outbound email actions.

Complete when unauthenticated and unauthorized requests cannot read email, generate drafts, or send replies.

### Mailbox provisioning

- Add and disable mailboxes from the application.
- Create or document the required Email Routing rule.
- Validate that sending and routing domains are onboarded.
- Replace migration-based mailbox configuration.

Complete when a mailbox can be connected without editing SQL or source code.

### Attachments

- Extract attachment metadata during ingestion.
- Store attachment bodies in R2.
- Add authorized download endpoints.
- Render safe attachment previews and downloads.

Complete when inbound attachments can be viewed without exposing raw R2 objects.

### Delivery status

- Subscribe to Email Sending events through Queues.
- Record delivered, deferred, bounced, rejected, failed, and complained states.
- Show delivery status beside outbound messages.

Complete when every outbound recipient has an accurate final or pending status.

### Reliable ingestion and sending

- Make D1 writes batch-safe where possible.
- Clean up orphaned R2 objects after failed ingestion.
- Reconcile outbound messages left in an uncertain pending state.
- Add duplicate-delivery and failure-recovery integration tests.

Complete when retries cannot create duplicate messages or silently lose mail.

## Inbox Features

- Compose a new email outside an existing thread.
- Archive, reopen, mark unread, and delete threads.
- Add labels and mailbox filters.
- Add pagination and full-text search.
- Support CC, BCC, and multiple participants.
- Improve RFC email threading with `References` handling.
- Show HTML email safely after sanitization.
- Add empty, offline, and error recovery states.

## AI Features

- Generate thread summaries from the full conversation.
- Classify intent, urgency, and sentiment.
- Add product-specific instructions and tone.
- Search product documentation when drafting replies.
- Show sources used to create a draft.
- Add draft feedback and evaluation tracking.
- Detect prompt injection and sensitive-data requests.

AI-generated email must continue to require human approval until a narrowly scoped automation policy is implemented.

## Team Features

- Assign threads to team members.
- Add internal notes and mentions.
- Show presence and prevent conflicting replies.
- Add roles for owners, operators, and read-only users.
- Record mailbox and message activity history.

## Observability

- Import Email Service analytics before the 31-day retention window expires.
- Add mailbox delivery and response-time metrics.
- Surface ingestion, AI, and sending failures.
- Correlate Agent, thread, message, and Email Service IDs.
- Add retention and deletion controls for email data.

## Developer Interfaces

- Add a CLI for listing, reading, drafting, and sending email.
- Add scoped API tokens for automation.
- Add an MCP server with approval-backed send tools.
- Publish a typed API client.

The CLI and MCP server should use the existing Hono API rather than implementing separate email logic.

## Deferred

- Autonomous general-purpose replies
- Marketing or bulk email campaigns
- CRM functionality
- External email providers and IMAP synchronization
- Dedicated Thread Agents or Think sessions

These should only be added after the core inbox is secure and reliable.
