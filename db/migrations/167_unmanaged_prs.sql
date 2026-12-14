-- 167_unmanaged_prs.sql — issue #1223: open PRs with no convergence loop here (orphaned by an
-- instance move, bot PRs, external contributions). EXPAND only (one new table + index).
--
-- Written ONLY by the poller's orphan scan (`scanUnmanagedPrs`, app/unmanagedPrs.ts), which replaces a
-- repo's rows on each scan (idempotent), and by Adopt (`adoptUnmanagedPr`, app/service.ts), which drops
-- the adopted row. Served by GET /unmanaged-prs and the Unmanaged PRs page.
--
-- The runner wraps each file in its own transaction, so this file must NOT contain BEGIN/COMMIT.
CREATE TABLE IF NOT EXISTS unmanaged_prs (
  pr_key         TEXT PRIMARY KEY,  -- owner/repo#N
  repo           TEXT NOT NULL,
  number         INTEGER NOT NULL,
  title          TEXT,
  url            TEXT NOT NULL,
  author         TEXT,
  classification TEXT NOT NULL,     -- orphaned | bot | external
  head_ref       TEXT,
  draft          INTEGER,           -- 1 when a draft, NULL otherwise (badge columns gate on non-empty)
  ci_state       TEXT,              -- head commit status-check rollup (SUCCESS | FAILURE | PENDING | …)
  mergeable      TEXT,              -- MERGEABLE | CONFLICTING | UNKNOWN
  pr_created_at  TEXT,
  age_days       INTEGER NOT NULL DEFAULT 0,
  scanned_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_unmanaged_prs_repo ON unmanaged_prs (repo);
