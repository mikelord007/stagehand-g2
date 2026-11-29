-- Google Calendar import, workshop context (materials) and teacher-approved answers posted to meeting chat.

ALTER TABLE workshops ADD COLUMN calendar_json TEXT;

-- One Google account per owner. Tokens are encrypted at rest (AES-256-GCM, key from STAGEHAND_SECRET_KEY or data/secret.key).
CREATE TABLE google_accounts (
  owner_id TEXT PRIMARY KEY REFERENCES owners(id) ON DELETE CASCADE,
  email TEXT,
  scopes TEXT NOT NULL,
  refresh_token_enc TEXT NOT NULL,
  access_token_enc TEXT,
  access_expires_at INTEGER,
  last_sync_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE oauth_states (
  state_hash TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  code_verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE calendar_candidates (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  event_updated TEXT NOT NULL,
  -- CalendarCandidate (shared schema)
  data_json TEXT NOT NULL,
  -- Event text the model reads: description, attachments, links.
  event_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, event_id)
);

CREATE TABLE workshop_context (
  workshop_id TEXT PRIMARY KEY REFERENCES workshops(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  brief TEXT,
  error TEXT,
  updated_at INTEGER
);

-- Sources belong to a workshop, or (before import) to a calendar candidate of an owner.
CREATE TABLE context_sources (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  workshop_id TEXT REFERENCES workshops(id) ON DELETE CASCADE,
  candidate_event_id TEXT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT,
  text TEXT,
  pdf_base64 TEXT,
  chars INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  error TEXT,
  manual INTEGER NOT NULL DEFAULT 0,
  fetched_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX context_sources_workshop ON context_sources(workshop_id);
CREATE INDEX context_sources_candidate ON context_sources(owner_id, candidate_event_id);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  workshop_id TEXT NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  alert_id TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'leased', 'posted', 'failed')),
  lease_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX outbox_session_status ON outbox(session_id, status);
