-- 268_issue_claims_claim_login.sql — issue #1687: persist the login that acquired an issue claim, so a
-- release after a credential/login change removes only THAT login's assignment (never the new viewer's).
-- EXPAND only: nullable column; an unrecorded login falls back to the current viewer.
ALTER TABLE issue_claims ADD COLUMN claim_login TEXT;
