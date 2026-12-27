-- 277_followup_harvests_review_claim_tokened.sql — issue #1299: mark a follow-up review claim whose
-- instance was started WITH the `followupReviewClaim` token. NULL = a claim made before the token
-- existed, the only claim a token-less (legacy) review instance may own. EXPAND only (nullable column).
ALTER TABLE followup_harvests ADD COLUMN review_claim_tokened INTEGER;
