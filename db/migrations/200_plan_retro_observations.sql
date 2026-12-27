-- Retro feed-forward (issue #85): typed within-epic process HYPOTHESES the `senior:retro` agent
-- nominates alongside its promotion PR, for the ProcessOS domain-signal plane to consume as INPUT.
--
-- One row per observation, written by `pr.retro-record` (app/retroObservations.ts). Additive and
-- absent-safe: a retro that emits no observations writes no rows, and consumers fall back to the
-- raw `plan_retros` / `plan_blackboard` content. Every row carries `origin` (always 'agent-retro')
-- so the plane never conflates an unmeasured agent hypothesis with measured evidence.
CREATE TABLE plan_retro_observations (
  observation_key  TEXT PRIMARY KEY,           -- "<plan_key>#<idx>" (idempotent across job retries)
  plan_key         TEXT NOT NULL REFERENCES plans(plan_key),
  idx              INTEGER NOT NULL,           -- position in the agent's processObservations[]
  observation      TEXT NOT NULL,              -- free-text within-epic finding
  role             TEXT NOT NULL,              -- closed Role: knowledge|claim|constraint|defect|handoff|decision|note
  class_hint       TEXT,                       -- generic pattern class (redundant-recompute, contention, defect, …)
  scope_json       TEXT NOT NULL,              -- generic Scope extra-dims, e.g. {"wave":0,"actor":"planner"}
  evidence_json    TEXT NOT NULL,              -- JSON array of evidence strings (rows/PRs it derives from)
  candidate_action TEXT,                       -- the process change it suggests (a hypothesis, never a directive)
  confidence       REAL,                       -- 0..1 agent prior, NULL when not given
  origin           TEXT NOT NULL,              -- provenance marker: always 'agent-retro'
  created_at       TEXT NOT NULL
);

CREATE INDEX plan_retro_observations_plan ON plan_retro_observations(plan_key);
