PRAGMA foreign_keys = ON;

-- The original prototype migration included two example Product/Domains,
-- mailboxes, threads, and messages. Production workspaces must start empty.
--
-- Do not remove a template mailbox that an existing installation has adopted.
-- Each target is selected only while its complete mailbox-scoped dataset still
-- matches the original seed and no operational/user-created records reference
-- it. This migration intentionally leaves modified or extended data untouched.
CREATE TABLE IF NOT EXISTS _template_seed_cleanup_targets (
  mailbox_id TEXT PRIMARY KEY,
  product_domain_id TEXT NOT NULL
);

DELETE FROM _template_seed_cleanup_targets;

INSERT INTO _template_seed_cleanup_targets (mailbox_id, product_domain_id)
SELECT 'support', 'support'
WHERE EXISTS (
  SELECT 1
  FROM mailboxes m
  JOIN product_domains p ON p.id = m.product_domain_id
  WHERE m.id = 'support'
    AND m.address = 'support@example.com'
    AND m.name = 'Atlas Support'
    AND p.id = 'support'
    AND p.name = 'Atlas Support'
)
AND (SELECT COUNT(*) FROM mailboxes WHERE product_domain_id = 'support') = 1
AND (SELECT COUNT(*) FROM threads WHERE mailbox_id = 'support') = 2
AND (
  SELECT COUNT(*) FROM threads
  WHERE mailbox_id = 'support'
    AND id IN ('thread_welcome', 'thread_invoice')
) = 2
AND (SELECT COUNT(*) FROM messages WHERE mailbox_id = 'support') = 3
AND (
  SELECT COUNT(*) FROM messages
  WHERE mailbox_id = 'support'
    AND (
      (id = 'msg_welcome_1' AND dedupe_key = 'seed:welcome:1') OR
      (id = 'msg_welcome_2' AND dedupe_key = 'seed:welcome:2') OR
      (id = 'msg_invoice_1' AND dedupe_key = 'seed:invoice:1')
    )
) = 3
AND NOT EXISTS (SELECT 1 FROM inbound_objects WHERE mailbox_id = 'support')
AND NOT EXISTS (SELECT 1 FROM outbound_routes WHERE mailbox_id = 'support')
AND NOT EXISTS (SELECT 1 FROM delivery_event_receipts WHERE mailbox_id = 'support')
AND NOT EXISTS (SELECT 1 FROM send_intent_projection WHERE mailbox_id = 'support')
AND NOT EXISTS (SELECT 1 FROM route_repair_requests WHERE mailbox_id = 'support')
AND NOT EXISTS (
  SELECT 1 FROM api_tokens
  WHERE mailbox_id = 'support' OR product_domain_id = 'support'
)
AND NOT EXISTS (
  SELECT 1 FROM audit_events
  WHERE mailbox_id = 'support'
     OR thread_id IN ('thread_welcome', 'thread_invoice')
);

INSERT INTO _template_seed_cleanup_targets (mailbox_id, product_domain_id)
SELECT 'hello', 'hello'
WHERE EXISTS (
  SELECT 1
  FROM mailboxes m
  JOIN product_domains p ON p.id = m.product_domain_id
  WHERE m.id = 'hello'
    AND m.address = 'hello@example.com'
    AND m.name = 'Orbit Studio'
    AND p.id = 'hello'
    AND p.name = 'Orbit Studio'
)
AND (SELECT COUNT(*) FROM mailboxes WHERE product_domain_id = 'hello') = 1
AND (SELECT COUNT(*) FROM threads WHERE mailbox_id = 'hello') = 2
AND (
  SELECT COUNT(*) FROM threads
  WHERE mailbox_id = 'hello'
    AND id IN ('thread_launch', 'thread_feedback')
) = 2
AND (SELECT COUNT(*) FROM messages WHERE mailbox_id = 'hello') = 4
AND (
  SELECT COUNT(*) FROM messages
  WHERE mailbox_id = 'hello'
    AND (
      (id = 'msg_launch_1' AND dedupe_key = 'seed:launch:1') OR
      (id = 'msg_launch_2' AND dedupe_key = 'seed:launch:2') OR
      (id = 'msg_launch_3' AND dedupe_key = 'seed:launch:3') OR
      (id = 'msg_feedback_1' AND dedupe_key = 'seed:feedback:1')
    )
) = 4
AND NOT EXISTS (SELECT 1 FROM inbound_objects WHERE mailbox_id = 'hello')
AND NOT EXISTS (SELECT 1 FROM outbound_routes WHERE mailbox_id = 'hello')
AND NOT EXISTS (SELECT 1 FROM delivery_event_receipts WHERE mailbox_id = 'hello')
AND NOT EXISTS (SELECT 1 FROM send_intent_projection WHERE mailbox_id = 'hello')
AND NOT EXISTS (SELECT 1 FROM route_repair_requests WHERE mailbox_id = 'hello')
AND NOT EXISTS (
  SELECT 1 FROM api_tokens
  WHERE mailbox_id = 'hello' OR product_domain_id = 'hello'
)
AND NOT EXISTS (
  SELECT 1 FROM audit_events
  WHERE mailbox_id = 'hello'
     OR thread_id IN ('thread_launch', 'thread_feedback')
);

-- Backfill may already have created routing projections. They contain only
-- identifiers and are safe to remove before the legacy directory rows.
DELETE FROM message_routes
WHERE mailbox_id IN (SELECT mailbox_id FROM _template_seed_cleanup_targets);

DELETE FROM messages
WHERE mailbox_id IN (SELECT mailbox_id FROM _template_seed_cleanup_targets);

DELETE FROM threads
WHERE mailbox_id IN (SELECT mailbox_id FROM _template_seed_cleanup_targets);

DELETE FROM mailboxes
WHERE id IN (SELECT mailbox_id FROM _template_seed_cleanup_targets);

DELETE FROM product_domains
WHERE id IN (SELECT product_domain_id FROM _template_seed_cleanup_targets);

DROP TABLE _template_seed_cleanup_targets;
