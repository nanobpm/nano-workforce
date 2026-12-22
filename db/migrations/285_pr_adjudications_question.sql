-- 285_pr_adjudications_question.sql — issue #1821: store the EXACT decided question with each durable
-- adjudication. The scope-ruling rebuild (`pr.scope-rulings`) previously recovered the question text by
-- fingerprint from the PR's escalation history, which picks the NEWEST wording sharing a fingerprint —
-- not necessarily the one the answer decided. Additive and nullable: legacy rows keep NULL and fall
-- back to the escalation-history lookup.
ALTER TABLE "pr_adjudications" ADD COLUMN "question" TEXT;
