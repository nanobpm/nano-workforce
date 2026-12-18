<<<<<<<< HEAD:db/migrations/180_feature_prerequisites.sql
-- 180_feature_prerequisites.sql — issue #1384: park a follow-up behind its unmerged parent PR.
========
-- 214_feature_prerequisites.sql — issue #1384: park a follow-up behind its unmerged parent PR.
>>>>>>>> 1d5d45f (chore: renumber #1384 migrations to 214-216 after main took 211):db/migrations/214_feature_prerequisites.sql
--
-- When an implement agent reports that its subject code exists only on an unmerged PR
-- (`status: "waiting"` + `blockedOnPr`, or an escalation that names one), the implement cell records
-- the edge here and parks on a bounded probe loop instead of escalating. The row is
-- `pr_dependencies`-style (subject → the PR it waits on) with `source = 'prerequisite'`; it is a
-- separate table because the dependent is a feature/slice SUBJECT with no PR yet, which the
-- merge-stage `pr_dependencies` reader must never see.
--   state = 'parked'   → waiting for `depends_on_key` to merge (shown in `/status` as `parked`)
--         = 'merged'   → the parent merged; the run resumed from the base branch
--         = 'closed'   → the parent closed unmerged; the run escalated once
--         = 'timed_out'→ the parent stayed open past the wait bound; the run escalated
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
-- `id` is the single-column row identity the vanished-instance reconcile pass keys its orphan update
-- on (it reads the FIRST pk column), so orphaning one slice's edge never touches a live sibling that
-- shares its subject_key; the edge's natural identity stays UNIQUE below.
CREATE TABLE IF NOT EXISTS feature_prerequisites (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_key     TEXT NOT NULL,
  depends_on_key  TEXT NOT NULL,
  source          TEXT NOT NULL DEFAULT 'prerequisite',
  state           TEXT NOT NULL,
  process_key     TEXT NOT NULL DEFAULT '',  -- the owning implement-cell instance ('' when unknown)
  reason          TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (subject_key, depends_on_key, process_key)
);
CREATE INDEX IF NOT EXISTS ix_feature_prerequisites_state ON feature_prerequisites (state);
