// pr.apply-closer-look-assessment — apply the closer-look ASSESSOR agent's decision (issue #1398).
//
// Runs right after `senior:closer-look-assess`. The decision logic, the durable record and the GitHub
// side effects (follow-up issue + `nano-assessment: accept` comment) live in app/closerLookAssessor.ts;
// this worker binds them to the job and the real GitHub client. Its result routes like a converge-gate
// result: a send-back is an ack-only block carrying the narrow instruction as `operatorFeedbackBrief`
// (the bounded review-round path); an escalation is a non-ack-only block (a human); an accept is not
// blocked and re-enters the converge-gate, which reads the acceptance comment it just posted.
import type { AppJobHandler } from "@nanobpm/urban";
import { type AssessorGithub, applyAssessment } from "../../app/closerLookAssessor.ts";
import { frictionGithub } from "../../app/friction.ts";
import type { WorkerInputs, WorkerOutputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.apply-closer-look-assessment"] & Record<string, unknown>;
type Out = WorkerOutputs["pr.apply-closer-look-assessment"];

/** The real GitHub side effects (operator credentials, like the auto-accept follow-up). */
export function defaultAssessorGithub(token: string): AssessorGithub {
  const gh = frictionGithub(token);
  return {
    createIssue: (repo, issue) => gh.createIssue(repo, issue),
    comment: async (repo, number, body) => {
      await gh.comment(repo, number, body);
    },
  };
}

/** Build the handler with an injectable GitHub client (tests stub it). */
export function makeHandler(github: () => AssessorGithub): AppJobHandler<In, Out> {
  return async (job, app) => {
    const v = job.variables;
    const out = await applyAssessment(app.data, github(), {
      prKey: v.prKey,
      repo: v.repo,
      prNumber: v.prNumber,
      head: v.assessorHead,
      verdict: typeof v.assessorVerdict === "string" ? v.assessorVerdict : "",
      raw: {
        decision: v.closerLookDecision,
        category: v.closerLookCategory,
        reason: v.closerLookReason,
        instruction: v.closerLookInstruction,
        followUpTitle: v.followUpTitle,
        followUpBody: v.followUpBody,
      },
    });
    app.log.info("closer-look assessment applied", { prKey: v.prKey, head: v.assessorHead, decision: out.assessorDecision });
    return {
      convergeBlocked: out.convergeBlocked,
      convergeBlockReason: out.convergeBlockReason,
      convergeAckOnly: out.convergeAckOnly,
      operatorFeedbackBrief: out.operatorFeedbackBrief,
      assessorDecision: out.assessorDecision,
      ...(out.followUpUrl ? { followUpUrl: out.followUpUrl } : {}),
    };
  };
}

export default makeHandler(() => defaultAssessorGithub(process.env.GITHUB_TOKEN ?? ""));
