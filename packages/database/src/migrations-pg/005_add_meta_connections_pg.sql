CREATE TABLE meta_connections (
  id               UUID PRIMARY KEY,
  name             TEXT NOT NULL,
  identity_label   TEXT,
  status           TEXT NOT NULL CHECK (status IN ('unverified', 'disconnected')),
  profile_id       UUID NOT NULL UNIQUE,
  last_verified_at TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL,
  updated_at       TIMESTAMPTZ NOT NULL
);

ALTER TABLE ad_accounts
  ADD COLUMN meta_connection_id UUID REFERENCES meta_connections(id);

CREATE INDEX idx_ad_accounts_meta_connection_id ON ad_accounts(meta_connection_id);
