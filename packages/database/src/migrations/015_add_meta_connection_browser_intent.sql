-- 015_add_meta_connection_browser_intent.sql
-- Browser intent + generation: the durable record of what a human operator has
-- asked of the real browser attached to a Meta connection.
--
-- THIS GATE IS DATA ONLY
--
-- Nothing reads these columns yet. No service, route, Browser Control call site
-- or scheduler consumes them. They exist so that the intent a person expressed
-- survives a process restart, and so a later gate can fence an in-flight attempt
-- against a newer one. Adding them now — unwired — keeps that later change to a
-- pure consumer instead of a schema migration on a live database.
--
-- WHY A NEW COLUMN, NOT AN EXISTING FIELD
--
-- `status`, `provisioning_state` and `campaign_reporting_enabled` are all
-- already load-bearing with their own single-writer methods (see migration 014
-- for the same argument in full). None of them means "the operator asked for the
-- browser". Overloading any of them would conflate a human's expressed wish
-- with connection health, verification state, or collection intent — and every
-- existing guard written against those columns would silently change meaning.
--
-- BROWSER INTENT IS INTENT, NOT STATE
--
-- `browser_intent` records what was ASKED FOR, never what is true of a running
-- browser. `operator_opened` does not assert that any browser process exists,
-- that a window is up, or that a human completed a login. A crash between the
-- intent write and the actual open therefore leaves a truthful record: the
-- intent was genuinely recorded. Whether anything is running is a separate
-- question for a later gate to answer from the process, not from this column.
--
-- THE THREE VALUES
--
--   never_opened     no operator browser action has ever been recorded.
--   operator_opened  the operator last asked for the browser to be OPEN.
--   operator_stopped the operator last asked for the browser to be STOPPED.
--
-- `never_opened` is distinct from `operator_stopped` on purpose. They mean
-- different things to any future consumer: "never asked" is not the same claim
-- as "explicitly asked to stop", and collapsing them would erase the fact that
-- an operator once intervened. It also gives `abortBrowserOpen` somewhere
-- honest to restore a pre-existing `operator_stopped` — see below.
--
-- FAIL-CLOSED DEFAULT
--
-- DEFAULT 'never_opened' is deliberate and is the safe direction: an existing
-- row that has never been touched must not suddenly claim the operator asked for
-- an open browser, and must not claim they asked for one to stop either.
-- `never_opened` asserts nothing about a real browser, so a connection that
-- genuinely has one running reads conservatively rather than optimistically.
--
-- GENERATION
--
-- `browser_generation` is a monotonic counter, incremented in the SAME
-- statement as every operator intent transition. It exists so a writer can say
-- "only apply this if the generation is still the one I observed", which is what
-- stops a slow, late-arriving result from an Open attempt clobbering a newer
-- Stop or Open (an ABA hazard). NOT NULL + DEFAULT 0 plus a CHECK that rejects
-- negatives means a corrupt or negative value is impossible at rest rather than
-- merely unlikely.
--
-- SQLite has no unsigned integer types, so non-negativity is enforced by the
-- CHECK rather than by the column type — the SQLite-side expression of the same
-- guarantee BIGINT's natural 0 floor gives on PostgreSQL.
ALTER TABLE meta_connections
  ADD COLUMN browser_intent TEXT NOT NULL DEFAULT 'never_opened'
  CHECK (browser_intent IN ('never_opened', 'operator_opened', 'operator_stopped'));

ALTER TABLE meta_connections
  ADD COLUMN browser_generation INTEGER NOT NULL DEFAULT 0
  CHECK (browser_generation >= 0);

-- Deliberately no index. `browser_intent` is never a filter predicate on this
-- small, admin-scale table — it is always read as part of a full row load by id
-- or by listAll(), exactly like `campaign_reporting_enabled` in migration 014.