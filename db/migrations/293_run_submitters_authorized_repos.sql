-- Issue #1940: the repositories a run's submitter was authorized for at admission (a JSON array of
-- `owner/name`), so PR enrollment can enforce the repository boundary for every enrollment path
-- (contract-met agent results, escalation resumes, implicit agent converge/merge). NULL when no
-- repository authorization was in force (auth disabled, a machine client, or a pre-#1940 row).
ALTER TABLE run_submitters ADD COLUMN authorized_repos TEXT;
