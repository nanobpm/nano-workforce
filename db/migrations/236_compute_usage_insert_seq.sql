-- A never-reused insertion sequence for compute_command_usage (PR #1618 drill-down pagination).
-- The drill-down pins page membership to "inserted at or before the first page's read". rowid can't
-- carry that: retention deletes expired rows and SQLite may hand the highest deleted rowid to the
-- next insert, which would then join an already-pinned set. insert_seq comes from a monotonic
-- counter that is never decremented, so a deleted row's number is never reissued. Upserts
-- (ON CONFLICT DO UPDATE) fire no INSERT trigger, so a row keeps its number.
ALTER TABLE compute_command_usage ADD COLUMN insert_seq INTEGER;
UPDATE compute_command_usage SET insert_seq = rowid;
CREATE TABLE IF NOT EXISTS compute_command_usage_seq (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL);
INSERT INTO compute_command_usage_seq (id, n) SELECT 1, COALESCE(MAX(rowid), 0) FROM compute_command_usage;
CREATE TRIGGER IF NOT EXISTS trg_compute_command_usage_insert_seq AFTER INSERT ON compute_command_usage
BEGIN
  UPDATE compute_command_usage_seq SET n = n + 1 WHERE id = 1;
  UPDATE compute_command_usage SET insert_seq = (SELECT n FROM compute_command_usage_seq WHERE id = 1) WHERE rowid = NEW.rowid;
END;
