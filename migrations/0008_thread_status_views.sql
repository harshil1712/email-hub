PRAGMA foreign_keys = ON;

-- Add "resolved" to the threads.status vocabulary. The Drizzle enum is the
-- source of truth; the column itself remains a plain TEXT column so existing
-- rows require no backfill.

-- Index for active/resolved mailbox-scoped list views ordered by activity.
CREATE INDEX IF NOT EXISTS threads_status_mailbox_updated
  ON threads(status, mailbox_id, updated_at);

-- Index for resolved/active list views that do not filter by mailbox.
CREATE INDEX IF NOT EXISTS threads_status_updated
  ON threads(status, updated_at);

-- Index for the "sent" view: non-tombstoned threads that own an accepted
-- outbound route, ordered by when the route was created. Keeps the sent-view
-- query from fanning out to ThreadAgents.
CREATE INDEX IF NOT EXISTS outbound_routes_thread_created
  ON outbound_routes(thread_id, created_at);
