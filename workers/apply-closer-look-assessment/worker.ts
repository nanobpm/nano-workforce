// pr.apply-closer-look-assessment — apply the closer-look ASSESSOR agent's decision (issue #1398).
//
// Runs right after `senior:closer-look-assess`. The decision logic, the durable record and the GitHub
// side effects (follow-up issue + `nano-assessment: accept` comment) live in app/closerLookAssessor.ts;
// this worker binds them to the job and the real GitHub client. Its result routes like a converge-gate
// result: a send-back is an ack-only block carrying the narrow instruction as `operatorFeedbackBrief`
// (the bounded review-round path); an escalation is a non-ack-only block (a human); an accept is not
// blocked and re-enters the converge-gate, which reads the acceptance comment it just posted.
import type { AppJobHandler } from "@nanobpm/urban";
import { MARKER_SCAN_PAGE_CAP } from "../../app/autoAccept.ts";
import { type AssessorGithub, applyAssessment } from "../../app/closerLookAssessor.ts";
import { DEFERRED_LABEL, DEFERRED_LABEL_COLOR, DEFERRED_LABEL_DESCRIPTION, defaultDeferredGithub } from "../../app/deferredFollowUp.ts";
import { frictionGithub } from "../../app/friction.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { listIssueComments } from "../../app/issuePrLink.ts";
import { isTrustedAuthor } from "../../app/operatorFeedback.ts";
import type { WorkerInputs, WorkerOutputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.apply-closer-look-assessment"] & Record<string, unknown>;
type Out = WorkerOutputs["pr.apply-closer-look-assessment"];

/** The real GitHub side effects (operator credentials, like the auto-accept follow-up). */
export function defaultAssessorGithub(token: string): AssessorGithub {
  const gh = frictionGithub(token);
  const deferred = defaultDeferredGithub(token);
  return {
    ensureLabel: (repo, label) => deferred.ensureLabel(repo, label),
    labelFollowUp: async (repo, number) => {
      await deferred.ensureLabel(repo, { name: DEFERRED_LABEL, color: DEFERRED_LABEL_COLOR, description: DEFERRED_LABEL_DESCRIPTION });
      await deferred.addLabels(repo, number, [DEFERRED_LABEL]);
    },
    createIssue: (repo, issue) => gh.createIssue(repo, issue),
    comment: async (repo, number, body) => {
      await gh.comment(repo, number, body);
    },
    async hasCommentWithMarker(repo, number, marker) {
      const comments = await listIssueComments(repo, number, token);
      if (comments === null) throw new Error(`closer-look assessor comment dedupe: cannot read comments on ${repo}#${number}`);
      return comments.some((c) => c.body.includes(marker) && isTrustedAuthor(c.association, c.login));
    },
    async findIssueByMarker(repo, marker, since) {
      for (let page = 1; page <= MARKER_SCAN_PAGE_CAP; page++) {
        const { issues, more } = await gh.listIssuesSincePage(repo, since, page);
        // Marker possession is not authorisation: adopt only a trusted-author issue carrying it.
        const hit = issues.find((i) => i.body.includes(marker) && isTrustedAuthor(i.authorAssociation, i.author));
        if (hit) return { number: hit.number, url: hit.url };
        if (!more) return null;
      }
      throw new Error(`closer-look assessor follow-up dedupe: more than ${MARKER_SCAN_PAGE_CAP} pages of issues since ${since}`);
    },
  };
}

export type OwnsRun = (app: Parameters<AppJobHandler<In, Out>>[1], prKey: string, processInstanceKey: string | null) => Promise<boolean>;

/** The ownership fence (same as the converge-gate's): a superseded run must not touch the replacement
 *  run's durable record or GitHub. Fails open only when either key is absent. */
export const dbOwnsRun: OwnsRun = async (app, prKey, processInstanceKey) => {
  const owner = (await app.data.table<{ pr_key: string; process_key: string | null }>("pull_requests", "pr_key").get(prKey))?.process_key ?? null;
  return owner === null || processInstanceKey === null || String(owner) === processInstanceKey;
};

/** Pure: would the NEXT ack-only block exceed the loop's budget? Mirrors the BPMN: the apply step's
 *  output increments `ackRetryRound` on an ack-only block and `gw-ack-retry` dispatches only while
 *  `ackRetryRound <= ackRetryMax`. Absent/non-numeric values fail closed to "exhausted" only when a
 *  max is known; with no max at all there is no budget to exhaust. */
export function retryBudgetExhausted(round: unknown, max: unknown): boolean {
  if (typeof max !== "number" || !Number.isFinite(max)) return false;
  const r = typeof round === "number" && Number.isFinite(round) ? round : 0;
  return r + 1 > max;
}

/** Build the handler with an injectable GitHub client and ownership fence (tests stub them). */
export function makeHandler(github: () => AssessorGithub, ownsRun: OwnsRun = dbOwnsRun): AppJobHandler<In, Out> {
  return async (job, app) => {
    const v = job.variables;
    const pik = job.processInstanceKey == null ? null : String(job.processInstanceKey);
    if (!(await ownsRun(app, v.prKey, pik))) {
      app.log.info("closer-look assessment skipped: superseded run", { prKey: v.prKey, processInstanceKey: pik });
      // No durable write, no GitHub side effect. `gw-assessor-outcome` routes `superseded` straight to
      // a side-effect-free end event (never gw-ack-retry → persist-escalation, which is unfenced and
      // would escalate the replacement run's PR row).
      return {
        convergeBlocked: false,
        convergeBlockReason: `Convergence blocked: this run no longer owns ${v.prKey} (superseded); the closer-look assessment was not applied.`,
        convergeAckOnly: false,
        operatorFeedbackBrief: "",
        assessorDecision: "superseded",
      };
    }
    const out = await applyAssessment(app.data, github(), {
      prKey: v.prKey,
      repo: v.repo,
      prNumber: v.prNumber,
      head: v.assessorHead,
      verdict: typeof v.assessorVerdict === "string" ? v.assessorVerdict : "",
      retryBudgetExhausted: retryBudgetExhausted(v.ackRetryRound, v.ackRetryMax),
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

export default retryingGithubWorker(makeHandler(() => defaultAssessorGithub(process.env.GITHUB_TOKEN ?? "")));
