-- 183_pr_waiting_deps_since.sql — issue #1279: when a PR ENTERED `waiting_deps`.
--
-- `updated_at` is bumped by writers that do not change `status` (incident mirroring, activation
-- lease cleanup), so it cannot say how long a follower has waited on its overlap leader. Triggers
-- stamp the entry time on every transition INTO `waiting_deps`, whichever writer makes it, so no
-- writer can forget it. Read by `readOverlapsByPr` (app/prOverlap.ts).
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
ALTER TABLE pull_requests ADD COLUMN waiting_deps_since TEXT;
CREATE TRIGGER IF NOT EXISTS trg_pr_waiting_deps_since_update
AFTER UPDATE OF status ON pull_requests
WHEN NEW.status = 'waiting_deps' AND OLD.status IS NOT 'waiting_deps'
BEGIN
  UPDATE pull_requests SET waiting_deps_since = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE pr_key = NEW.pr_key;
END;
CREATE TRIGGER IF NOT EXISTS trg_pr_waiting_deps_since_insert
AFTER INSERT ON pull_requests
WHEN NEW.status = 'waiting_deps'
BEGIN
  UPDATE pull_requests SET waiting_deps_since = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE pr_key = NEW.pr_key;
END;
