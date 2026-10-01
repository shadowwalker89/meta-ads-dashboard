CREATE TABLE meta_connections (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  identity_label   TEXT,
  status           TEXT NOT NULL CHECK (status IN ('unverified', 'disconnected')),
  profile_id       TEXT NOT NULL UNIQUE,
  last_verified_at TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

ALTER TABLE ad_accounts
  ADD COLUMN meta_connection_id TEXT REFERENCES meta_connections(id);

CREATE INDEX idx_ad_accounts_meta_connection_id ON ad_accounts(meta_connection_id);
