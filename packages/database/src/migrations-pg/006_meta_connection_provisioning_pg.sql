ALTER TABLE meta_connections
  ADD COLUMN provisioning_state TEXT NOT NULL DEFAULT 'draft'
  CHECK (provisioning_state IN ('draft', 'provisioning', 'awaiting_human_login', 'verifying', 'connected', 'failed'));

ALTER TABLE meta_connections
  ADD COLUMN created_by_user_id UUID REFERENCES users(id);
