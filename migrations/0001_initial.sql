PRAGMA foreign_keys = ON;

CREATE TABLE mailboxes (
  id TEXT PRIMARY KEY,
  address TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),
  subject TEXT NOT NULL,
  participant_name TEXT,
  participant_address TEXT NOT NULL,
  preview TEXT NOT NULL DEFAULT '',
  unread INTEGER NOT NULL DEFAULT 1,
  message_count INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  from_address TEXT NOT NULL,
  to_address TEXT NOT NULL,
  subject TEXT NOT NULL,
  text_body TEXT NOT NULL DEFAULT '',
  provider_message_id TEXT,
  in_reply_to TEXT,
  dedupe_key TEXT NOT NULL,
  object_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('received', 'pending', 'sent', 'failed')),
  occurred_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (mailbox_id, dedupe_key)
);

CREATE INDEX threads_mailbox_updated ON threads(mailbox_id, updated_at DESC);
CREATE INDEX messages_thread_time ON messages(thread_id, occurred_at ASC);
CREATE INDEX messages_provider_id ON messages(provider_message_id);

INSERT INTO mailboxes (id, address, name, color) VALUES
  ('support', 'support@example.com', 'Atlas Support', '#ef6c35'),
  ('hello', 'hello@example.com', 'Orbit Studio', '#2d6cdf');

INSERT INTO threads (id, mailbox_id, subject, participant_name, participant_address, preview, unread, message_count, updated_at) VALUES
  ('thread_welcome', 'support', 'Webhook retries after a timeout', 'Maya Chen', 'maya@northwind.dev', 'We are seeing duplicate events after our endpoint times out. Is there a recommended retry strategy?', 1, 2, unixepoch() - 420),
  ('thread_invoice', 'support', 'Invoice for July usage', 'Jon Bell', 'jon@acme.test', 'Could you resend the July invoice with our updated company address?', 1, 1, unixepoch() - 2800),
  ('thread_launch', 'hello', 'Launch partnership idea', 'Priya Shah', 'priya@paperkite.studio', 'We would love to feature Orbit in our launch week roundup.', 0, 3, unixepoch() - 8400),
  ('thread_feedback', 'hello', 'A tiny bit of feedback', 'Noah Williams', 'noah@fieldnotes.test', 'The new onboarding is dramatically clearer. One small suggestion for the import screen...', 0, 1, unixepoch() - 16200);

INSERT INTO messages (id, thread_id, mailbox_id, direction, from_address, to_address, subject, text_body, provider_message_id, dedupe_key, status, occurred_at) VALUES
  ('msg_welcome_1', 'thread_welcome', 'support', 'inbound', 'maya@northwind.dev', 'support@example.com', 'Webhook retries after a timeout', 'Hi Atlas team. We are seeing duplicate events after our endpoint times out. Is there a recommended retry strategy? We currently return a 504 after 15 seconds. Thanks, Maya', '<welcome-1@northwind.dev>', 'seed:welcome:1', 'received', unixepoch() - 3600),
  ('msg_welcome_2', 'thread_welcome', 'support', 'outbound', 'support@example.com', 'maya@northwind.dev', 'Re: Webhook retries after a timeout', 'Hi Maya. Retries use exponential backoff, and duplicate delivery is possible. Use the event ID as an idempotency key and return a 2xx response as soon as the event is durably queued. Atlas Support', '<welcome-2@example.com>', 'seed:welcome:2', 'sent', unixepoch() - 1800),
  ('msg_invoice_1', 'thread_invoice', 'support', 'inbound', 'jon@acme.test', 'support@example.com', 'Invoice for July usage', 'Hello. Could you resend the July invoice with our updated company address? The new address is already saved in our billing profile. Jon', '<invoice-1@acme.test>', 'seed:invoice:1', 'received', unixepoch() - 2800),
  ('msg_launch_1', 'thread_launch', 'hello', 'inbound', 'priya@paperkite.studio', 'hello@example.com', 'Launch partnership idea', 'Hi Orbit team. We would love to feature Orbit in our launch week roundup. Would you be open to sharing a short quote and a product image? Priya', '<launch-1@paperkite.studio>', 'seed:launch:1', 'received', unixepoch() - 12000),
  ('msg_launch_2', 'thread_launch', 'hello', 'outbound', 'hello@example.com', 'priya@paperkite.studio', 'Re: Launch partnership idea', 'Hi Priya. That sounds like a good fit. Send over the deadline and image requirements and we will put something together. Orbit Studio', '<launch-2@example.com>', 'seed:launch:2', 'sent', unixepoch() - 10000),
  ('msg_launch_3', 'thread_launch', 'hello', 'inbound', 'priya@paperkite.studio', 'hello@example.com', 'Re: Launch partnership idea', 'Perfect. We need the quote and a 1600x900 image by Friday afternoon.', '<launch-3@paperkite.studio>', 'seed:launch:3', 'received', unixepoch() - 8400),
  ('msg_feedback_1', 'thread_feedback', 'hello', 'inbound', 'noah@fieldnotes.test', 'hello@example.com', 'A tiny bit of feedback', 'The new onboarding is dramatically clearer. One small suggestion: preserve the selected file when the import validation fails.', '<feedback-1@fieldnotes.test>', 'seed:feedback:1', 'received', unixepoch() - 16200);
