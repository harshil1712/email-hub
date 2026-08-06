PRAGMA foreign_keys = ON;

-- 0006: High-entropy scoped API tokens for CLI/MCP automation.
--
-- Only the SHA-256 hash of the bearer secret and a non-secret 12-char prefix
-- are stored; the plaintext secret is returned exactly once at creation and is
-- never persisted or logged. The actor identity, JSON scopes array, and optional
-- Product/Domain + mailbox boundaries are stored so the Worker derives
-- authorization exclusively from D1, never from client-supplied fields.
--
-- Product/Domain is one combined organizational boundary inside the single
-- shared workspace. A token may be scoped to a Product/Domain, to a specific
-- mailbox (which must belong to that domain when both are supplied), or be
-- workspace-global (both null).

CREATE TABLE api_tokens (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  actor_subject      TEXT NOT NULL,
  actor_email        TEXT NOT NULL,
  scopes_json        TEXT NOT NULL,
  product_domain_id  TEXT REFERENCES product_domains(id) ON DELETE SET NULL,
  mailbox_id         TEXT REFERENCES mailboxes(id) ON DELETE SET NULL,
  token_hash         TEXT NOT NULL,
  prefix             TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'active',
  expires_at         INTEGER,
  last_used_at       INTEGER,
  created_by_subject TEXT NOT NULL,
  created_at         INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at         INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Lookup hint only; the 12-char prefix is not secret and collision resistance
-- comes from constant-time comparison of the full SHA-256 hash.
CREATE INDEX api_tokens_prefix ON api_tokens(prefix);
CREATE INDEX api_tokens_status_actor ON api_tokens(status, actor_subject);
CREATE INDEX api_tokens_domain ON api_tokens(product_domain_id, status);