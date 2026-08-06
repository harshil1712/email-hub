PRAGMA foreign_keys = ON;

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  actor_subject TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  action TEXT NOT NULL,
  mailbox_id TEXT REFERENCES mailboxes(id) ON DELETE SET NULL,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  idempotency_key TEXT,
  metadata TEXT,
  occurred_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (mailbox_id, action, idempotency_key)
);

CREATE INDEX audit_events_action_time ON audit_events(action, occurred_at DESC);
CREATE INDEX audit_events_actor_time ON audit_events(actor_subject, occurred_at DESC);