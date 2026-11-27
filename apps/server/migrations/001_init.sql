-- Stagehand initial schema. Timestamps are epoch milliseconds (server clock).
CREATE TABLE owners (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

CREATE TABLE owner_login_codes (
  code_hash TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE workshops (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  total_duration_sec INTEGER NOT NULL,
  sections_json TEXT NOT NULL,
  settings_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX workshops_owner ON workshops(owner_id);

CREATE TABLE paired_clients (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  workshop_id TEXT NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('extension', 'plugin')),
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER,
  expires_at INTEGER NOT NULL,
  status_json TEXT
);
CREATE INDEX paired_clients_workshop ON paired_clients(workshop_id);

CREATE TABLE tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('owner', 'plugin', 'extension')),
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  workshop_id TEXT REFERENCES workshops(id) ON DELETE CASCADE,
  client_id TEXT REFERENCES paired_clients(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE pairing_codes (
  code_hash TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  workshop_id TEXT NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('extension', 'plugin')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  workshop_id TEXT NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  status TEXT NOT NULL,
  timer_json TEXT NOT NULL,
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL DEFAULT 0,
  milestone_json TEXT,
  ai_tokens_used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX sessions_workshop ON sessions(workshop_id, created_at);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  native_id TEXT,
  source_key TEXT NOT NULL,
  original_timestamp TEXT,
  observed_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  author_key TEXT NOT NULL,
  author_name TEXT NOT NULL,
  identity_quality TEXT NOT NULL,
  text TEXT NOT NULL,
  scope TEXT NOT NULL,
  is_replay INTEGER NOT NULL DEFAULT 0,
  classification TEXT,
  classified_by TEXT,
  cluster_id TEXT,
  UNIQUE (session_id, source_key)
);
CREATE INDEX messages_session_time ON messages(session_id, observed_at);

CREATE TABLE clusters (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  data_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX clusters_session ON clusters(session_id);

CREATE TABLE alerts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  cluster_id TEXT NOT NULL,
  status TEXT NOT NULL,
  data_json TEXT NOT NULL,
  raised_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX alerts_session ON alerts(session_id, raised_at);

CREATE TABLE saved_questions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source_alert_id TEXT,
  status TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX saved_questions_session ON saved_questions(session_id);

CREATE TABLE session_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  at INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
CREATE INDEX session_events_session ON session_events(session_id, seq);

CREATE TABLE processed_actions (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  client_action_id TEXT NOT NULL,
  type TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (session_id, client_action_id)
);

CREATE TABLE metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  ref TEXT,
  value_ms INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX metrics_session ON metrics(session_id, kind);
