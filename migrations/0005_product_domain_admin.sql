PRAGMA foreign_keys = ON;

-- 0005: Product/Domain + mailbox administration.
--
-- Product/Domain is one combined organizational level inside a single shared
-- workspace (see ARCHITECTURE.md section 2). The admin surface manages that
-- level and its child mailboxes, including disabled rows. All configuration
-- fields needed by the admin UI already exist on product_domains (name, color,
-- ai_instructions, ai_tone, docs_search_scope, routing_onboarded,
-- sending_onboarded, spf_verified, dkim_verified, dmarc_verified, active).
--
-- This migration adds only the genuinely needed missing field: a mailbox
-- `updated_at` so configuration changes are observable and orderable in the
-- admin list and audit. No speculative description/note fields are added; no
-- applied column is dropped or renamed.
--
-- SQLite's ALTER TABLE ... ADD COLUMN only accepts a constant default, so the
-- column is added with the constant `0` and then backfilled from `created_at`
-- in a separate UPDATE. This keeps the migration portable across D1 and stock
-- SQLite (which reject non-constant defaults such as `DEFAULT (unixepoch())`
-- on ADD COLUMN).

ALTER TABLE mailboxes ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;

UPDATE mailboxes SET updated_at = created_at WHERE updated_at = 0;