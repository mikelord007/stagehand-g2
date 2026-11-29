-- Several accounts, each optionally bound to one Google identity ("Sign in with Google"), app-device sign-in
-- requests that are approved in the system browser and collected by polling, and a per-account daily AI budget.

-- The stable Google subject id of the identity that signs in to this account (NULL = setup-code-only account).
ALTER TABLE owners ADD COLUMN google_sub TEXT;
ALTER TABLE owners ADD COLUMN email TEXT;
CREATE UNIQUE INDEX owners_google_sub ON owners(google_sub) WHERE google_sub IS NOT NULL;

-- A sign-in started in the app (possibly an embedded WebView) and completed in the system browser.
-- The poll secret is stored hashed; the bearer token is minted when an approved request is collected (once).
CREATE TABLE login_requests (
  id TEXT PRIMARY KEY,
  poll_secret_hash TEXT NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
  message TEXT,
  owner_id TEXT REFERENCES owners(id) ON DELETE CASCADE,
  email TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX login_requests_expires ON login_requests(expires_at);

-- OAuth states are bound to their flow: 'connect' (calendar for a signed-in account) or 'login' (a login request).
-- States live 10 minutes, so the table is recreated rather than rebuilt.
DROP TABLE oauth_states;
CREATE TABLE oauth_states (
  state_hash TEXT PRIMARY KEY,
  flow TEXT NOT NULL CHECK (flow IN ('connect', 'login')),
  owner_id TEXT REFERENCES owners(id) ON DELETE CASCADE,
  login_request_id TEXT REFERENCES login_requests(id) ON DELETE CASCADE,
  code_verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK ((flow = 'connect' AND owner_id IS NOT NULL AND login_request_id IS NULL)
      OR (flow = 'login' AND owner_id IS NULL AND login_request_id IS NOT NULL))
);

-- AI tokens (input + output) per account per UTC day, across chat classification, calendar, briefs and answers.
CREATE TABLE ai_usage (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_id, day)
);
