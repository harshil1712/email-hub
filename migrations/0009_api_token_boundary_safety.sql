PRAGMA foreign_keys = ON;

-- 0009: Preserve API-token boundary meaning when configuration is deleted.
--
-- `product_domain_id` and `mailbox_id` intentionally use ON DELETE SET NULL so
-- configuration can be removed without deleting token audit metadata. Before
-- this migration, however, authorization could not distinguish a genuinely
-- workspace-global null/null token from a scoped token whose referenced row had
-- been deleted. `boundary_scope` is an immutable issuance-time discriminator:
-- authorization now fails closed if a scoped token has lost its required ID.
--
-- Existing rows are backfilled before the default can affect future inserts.
ALTER TABLE api_tokens ADD COLUMN boundary_scope TEXT NOT NULL DEFAULT 'global';

UPDATE api_tokens
SET boundary_scope = CASE
  WHEN mailbox_id IS NOT NULL THEN 'mailbox'
  WHEN product_domain_id IS NOT NULL THEN 'product_domain'
  ELSE 'global'
END;

-- Deleting a boundary invalidates every token tied to it before the foreign key
-- clears the ID. The discriminator remains scoped as a second fail-closed
-- defense, while the token row remains available for audit/history.
CREATE TRIGGER IF NOT EXISTS revoke_api_tokens_before_mailbox_delete
BEFORE DELETE ON mailboxes
BEGIN
  UPDATE api_tokens
  SET status = 'revoked', updated_at = unixepoch()
  WHERE mailbox_id = OLD.id AND status = 'active';
END;

CREATE TRIGGER IF NOT EXISTS revoke_api_tokens_before_product_domain_delete
BEFORE DELETE ON product_domains
BEGIN
  UPDATE api_tokens
  SET status = 'revoked', updated_at = unixepoch()
  WHERE product_domain_id = OLD.id AND status = 'active';
END;
