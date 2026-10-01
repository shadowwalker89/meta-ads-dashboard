-- 007_add_meta_connection_reporting_pg.sql
-- Campaign Reporting: an independent, operator-controlled Start/Stop switch
-- for automated campaign collection on a Meta connection.
--
-- PostgreSQL twin of 014_add_meta_connection_reporting.sql. The reasoning
-- (why a new column rather than reusing `status` or `provisioning_state`, and
-- why the default is fail-closed) is documented there and is identical here.
--
-- PROVIDER PARITY
--
-- The only intentional difference is the native boolean type: BOOLEAN here,
-- INTEGER 0/1 in SQLite. Both are NOT NULL and both default to Stopped, so the
-- DOMAIN value a repository returns for a pre-existing row is `false` on
-- either provider. There is deliberately no place where the two providers can
-- disagree about the meaning of this column — the exact class of divergence
-- that previously made updateProvisioningState behave differently on the two.
ALTER TABLE meta_connections
  ADD COLUMN campaign_reporting_enabled BOOLEAN NOT NULL DEFAULT FALSE;

-- Deliberately no index — see the SQLite twin. This table is admin-scale and
-- the column is always read as part of a full row load, never as a filter.