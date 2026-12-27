-- Issue #2045: the hash of the exact Copilot review body an auto-accept decision was made on. An accept row
-- grants its head only while that review is still the current one. NULL = recorded before this column
-- existed: it cannot prove which review it saw, so it grants nothing, on its own head or carried (fail closed).
-- EXPAND only.
ALTER TABLE auto_accept_decisions ADD COLUMN review_hash TEXT;
