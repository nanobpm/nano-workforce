-- 211_overlap_ordering_off.sql — issue #1496: automatic overlap ordering is OFF by default.
--
-- Overlaps are still detected and shown, but no longer add `pr_dependencies` edges unless a repo opts
-- in (merge-protocol `overlap.serialize`). Drop every existing automatic edge (`source = 'overlap'`);
-- explicit declarations (`source` NULL / other) are untouched. Their overlap rows become
-- informational. A PR parked in `waiting_deps` with no remaining dependency is released by the
-- poller's next dependency pass (`pollMerges`), which publishes `deps-cleared` for it — the ONE
-- canonical release path, so this migration publishes nothing itself. An opted-in repo re-derives
-- its edges on the next enrollment.
--
-- The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
-- PR bodies still showing a retired "Waits on"/"Leads" section are queued for the poller's body
-- refresh (`retryStaleOverlapBodies`), which re-renders them and drains the queue.
CREATE TABLE IF NOT EXISTS overlap_body_refresh (pr_key TEXT PRIMARY KEY);
INSERT OR IGNORE INTO overlap_body_refresh (pr_key)
  SELECT pr_key FROM pr_overlaps WHERE relation IN ('waits-on', 'leads')
  UNION SELECT pr_key FROM pr_dependencies WHERE source = 'overlap'
  UNION SELECT depends_on_key FROM pr_dependencies WHERE source = 'overlap';
DELETE FROM pr_dependencies WHERE source = 'overlap';
UPDATE pr_overlaps SET relation = 'informational' WHERE relation IN ('waits-on', 'leads');
