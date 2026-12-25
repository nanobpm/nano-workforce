-- Issue #1940: the repositories a run's submitter was authorized for at admission (a JSON array of
-- `owner/name`), so PR enrollment can enforce the repository boundary for every enrollment path
-- (contract-met agent results, escalation resumes, implicit agent converge/merge). NULL when no
-- repository authorization was in force (auth disabled, a machine client, or a pre-#1940 row).
ALTER TABLE run_submitters ADD COLUMN authorized_repos TEXT;
-- 1 when the run was launched by a caller exempt from repository authorization (a machine client),
-- recorded independently of the escalation assignee it may inherit from a staged revision.
ALTER TABLE run_submitters ADD COLUMN repo_scope_exempt INTEGER;
