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
DELETE FROM pr_dependencies WHERE source = 'overlap';
UPDATE pr_overlaps SET relation = 'informational' WHERE relation IN ('waits-on', 'leads');
