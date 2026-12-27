-- Issue #1994: the hash of the exact Copilot review body the closer-look assessor assessed. An accept row
-- grants its head only while that review is still the current one. NULL = recorded before this column
-- existed: it cannot prove which review it saw, so it grants nothing for the current head (fail closed).
-- EXPAND only.
ALTER TABLE closer_look_assessments ADD COLUMN review_hash TEXT;
