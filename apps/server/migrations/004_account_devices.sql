-- stagehand:foreign_keys=off
-- Devices (browser extension, phone plugin) are paired once to the owner's account and follow the active workshop.
-- paired_clients / pairing_codes lose their workshop binding (SQLite table rebuild); device tokens become account-level.

CREATE TABLE paired_clients_new (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('extension', 'plugin')),
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER,
  expires_at INTEGER NOT NULL,
  status_json TEXT
);
INSERT INTO paired_clients_new (id, owner_id, kind, label, created_at, last_seen_at, revoked_at, expires_at, status_json)
  SELECT id, owner_id, kind, label, created_at, last_seen_at, revoked_at, expires_at, status_json FROM paired_clients;
DROP TABLE paired_clients;
ALTER TABLE paired_clients_new RENAME TO paired_clients;
CREATE INDEX paired_clients_owner ON paired_clients(owner_id);

CREATE TABLE pairing_codes_new (
  code_hash TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('extension', 'plugin')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
INSERT INTO pairing_codes_new (code_hash, owner_id, kind, created_at, expires_at, used_at)
  SELECT code_hash, owner_id, kind, created_at, expires_at, used_at FROM pairing_codes;
DROP TABLE pairing_codes;
ALTER TABLE pairing_codes_new RENAME TO pairing_codes;

UPDATE tokens SET workshop_id = NULL WHERE kind IN ('extension', 'plugin');

-- The workshop devices follow when no run is in progress (last one the owner created, imported or selected).
ALTER TABLE owners ADD COLUMN active_workshop_id TEXT;
