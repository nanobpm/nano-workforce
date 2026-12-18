<<<<<<<< HEAD:db/migrations/182_feature_prerequisites_run_key.sql
-- 182_feature_prerequisites_run_key.sql — issue #1384 review: show the OWNING run in `/status`.
========
-- 216_feature_prerequisites_run_key.sql — issue #1384 review: show the OWNING run in `/status`.
>>>>>>>> 1d5d45f (chore: renumber #1384 migrations to 214-216 after main took 211):db/migrations/216_feature_prerequisites_run_key.sql
--
-- `process_key` is the `prerequisite-wait` helper instance (kept for lifecycle tracking). Cancelling
-- that helper does not release its parent, so `/status` must expose the ROOT run key (the feature/epic
-- instance an operator cancels). `run_key` holds the helper's root process-instance key, resolved by
-- the probe through the engine; NULL when the engine did not report it.
--
-- EXPAND only (nullable column). The runner wraps each file in its own transaction.
ALTER TABLE feature_prerequisites ADD COLUMN run_key TEXT;
