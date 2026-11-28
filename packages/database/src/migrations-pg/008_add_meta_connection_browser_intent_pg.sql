-- 008_add_meta_connection_browser_intent_pg.sql
-- Browser intent + generation: the durable record of what a human operator has
-- asked of the real browser attached to a Meta connection.
--
-- PostgreSQL twin of 015_add_meta_connection_browser_intent.sql. The reasoning
-- (why new columns rather than existing fields, why browser intent is intent and
-- not observed state, why 'never_opened' is the fail-closed default, and why the
-- generation counter exists) is documented there and is identical here.
--
-- THIS GATE IS DATA ONLY
--
-- Nothing reads these columns yet. No service, route, Browser Control call site
-- or scheduler consumes them. They exist so that the intent a person expressed
-- survives a process restart, and so a later gate can fence an in-flight attempt
-- against a newer one.
--
-- PROVIDER PARITY
--
-- Two intentional differences from SQLite, both forced by the platform and
-- neither capable of changing a domain value a repository returns:
--
--   1. BIGINT rather than INTEGER for `browser_generation`. PostgreSQL has no
--      64-bit-integer gap-free-by-default hazard the way a JS number has, but
--      node-postgres delivers int8 as a STRING (see pg-row-convert.ts), so the
--      value is parsed with the same guarded `bigIntColumn()` helper already
--      used for Meta's counters rather than being cast blindly. SQLite's
--      INTEGER is a JS number at the driver boundary and needs no such step.
--
--   2. The >= 0 floor is expressed as an explicit CHECK rather than being
--      implied by the type. In PostgreSQL BIGINT is signed, so the constraint is
--      doing real work here rather than restating a property the column already
--      has.
--
-- Everything a caller can observe — the three-value CHECK, NOT NULL, the
-- defaults, and the meaning of each value — is identical across the two
-- providers. There is deliberately no place where the two can disagree about
-- the meaning of these columns.
ALTER TABLE meta_connections
  ADD COLUMN browser_intent TEXT NOT NULL DEFAULT 'never_opened'
  CHECK (browser_intent IN ('never_opened', 'operator_opened', 'operator_stopped'));

ALTER TABLE meta_connections
  ADD COLUMN browser_generation BIGINT NOT NULL DEFAULT 0
  CHECK (browser_generation >= 0);

-- Deliberately no index — see the SQLite twin. This table is admin-scale and
-- both columns are always read as part of a full row load, never as a filter.