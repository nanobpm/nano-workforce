-- 208_auto_accept_overlap_hardening.sql — issue #1139: auto-accept + overlap hardening.
--
-- `auto_accept_policies.pending` makes per-run policy init crash-safe. Every admission door
-- (app/autoAccept.ts `admitWithAutoAcceptPolicy`) first journals its intent in ONE statement
-- (pending = 1, the previous committed value kept in `prior_after_rounds` / `prior_present`), then
-- admits the run, then finalizes in ONE statement. A crash in between leaves `pending = 1`, which every
-- reader treats as OFF (fail closed: the human assessment applies) — never as an inherited threshold.
--
-- `pr_deps_timeouts` persists each dependency-wait timeout firing (keyed by the timer's job), so a
-- redelivered timeout replays its recorded verdict instead of acting twice, and records a firing that
-- was ignored because its run had already resolved or been superseded.
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
ALTER TABLE auto_accept_policies ADD COLUMN pending INTEGER;            -- 1 while an admission is mid-init; NULL = committed
ALTER TABLE auto_accept_policies ADD COLUMN prior_after_rounds INTEGER; -- committed value before the pending admission
ALTER TABLE auto_accept_policies ADD COLUMN prior_present INTEGER;      -- 1 when a committed row existed before it

CREATE TABLE IF NOT EXISTS pr_deps_timeouts (
  pr_key   TEXT NOT NULL,
  job_key  TEXT NOT NULL,
  owner    TEXT,          -- the process instance the timer belonged to
  verdict  TEXT NOT NULL, -- 'rewait' | 'escalate' | 'ignored'
  reason   TEXT,
  fired_at TEXT NOT NULL,
  PRIMARY KEY (pr_key, job_key)
);

-- `overlap_projection_rev` is the DURABLE revision of the overlap projection (PR #1457 review): every
-- mutation of `pr_overlaps` / `pr_dependencies` (or a PR's status, which the section renders) bumps it
-- in the SAME transaction via the triggers below, so a body writer stamps the revision it read
-- together with the projection — never the time it resumed — and a stale snapshot written by a slow
-- process can no longer out-rank a newer one. Seeded at the current epoch-ms so it out-ranks any
-- wall-clock stamp written by an earlier release. The triggers only cover the stored tables; rendered
-- inputs they cannot see (the derived lifecycle status, current_round, waiting_deps_since) are covered
-- by `fp`: a writer whose rendered snapshot differs from the last stamped one advances `rev` by CAS.
CREATE TABLE IF NOT EXISTS overlap_projection_rev (
  id  INTEGER PRIMARY KEY CHECK (id = 1),
  rev INTEGER NOT NULL,
  fp  TEXT  -- fingerprint of the rendered projection last stamped at `rev` (app/prOverlap.ts stampOverlapProjection)
);
INSERT OR IGNORE INTO overlap_projection_rev (id, rev) VALUES (1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
CREATE TRIGGER IF NOT EXISTS trg_overlap_rev_ov_ins AFTER INSERT ON pr_overlaps BEGIN UPDATE overlap_projection_rev SET rev = rev + 1 WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS trg_overlap_rev_ov_upd AFTER UPDATE ON pr_overlaps BEGIN UPDATE overlap_projection_rev SET rev = rev + 1 WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS trg_overlap_rev_ov_del AFTER DELETE ON pr_overlaps BEGIN UPDATE overlap_projection_rev SET rev = rev + 1 WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS trg_overlap_rev_dep_ins AFTER INSERT ON pr_dependencies BEGIN UPDATE overlap_projection_rev SET rev = rev + 1 WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS trg_overlap_rev_dep_upd AFTER UPDATE ON pr_dependencies BEGIN UPDATE overlap_projection_rev SET rev = rev + 1 WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS trg_overlap_rev_dep_del AFTER DELETE ON pr_dependencies BEGIN UPDATE overlap_projection_rev SET rev = rev + 1 WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS trg_overlap_rev_pr_status AFTER UPDATE OF status ON pull_requests WHEN OLD.status IS NOT NEW.status BEGIN UPDATE overlap_projection_rev SET rev = rev + 1 WHERE id = 1; END;
