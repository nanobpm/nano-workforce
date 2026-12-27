// POST /app/api/actions/accept-assessment → operationId `acceptAssessment` (issue #1699).
//
// The ONE typed door for accepting a human assessment of a "Needs a closer look" verdict, on BOTH the
// convergence loop (`wait-answer`) and the merge loop (`wait-merge-answer`). The decision logic lives in
// app/assessmentAcceptance.ts; this delegate only wires its I/O seam to GitHub, the read model, the
// completion ledger and the canonical human completer.

import { completeEscalationAsHuman, escalationTaskGate, taskCompletions } from "../app/agentCompletion.ts";
import { type AcceptAssessmentIo, acceptAssessment } from "../app/assessmentAcceptance.ts";
import { declaredAgentOf, withDeclaredAgentLine } from "../app/declaredAgent.ts";
import { fetchLatestCopilotReview, fetchPrHead, fetchReviewThreads } from "../app/github.ts";
import { attributionOf, completionActorKind, isAuthenticated } from "../app/identity.ts";
import { listIssueComments, postIssueComment } from "../app/issuePrLink.ts";
import { userTasks } from "../app/userTasks.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

const POST_TIMEOUT_MS = 15_000;

// The same optional shared-secret guard as the other write hooks (x-hook-secret), enforced when
// NANO_PR_WEBHOOK_SECRET is set — checked before any I/O: the server's GitHub account is the acceptor,
// so an unauthenticated HTTP caller must never be able to drive it.
const WEBHOOK_SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("acceptAssessment", async ({ req, body, caller }, app) => {
  if (WEBHOOK_SECRET && req.headers.get("x-hook-secret") !== WEBHOOK_SECRET) {
    app.log.warn("accept-assessment rejected: missing/invalid shared secret");
    return { status: 401, body: { ok: false, error: "unauthorized" } };
  }
  if (!body || typeof body !== "object") return { status: 400, body: { ok: false, error: "request body is required" } };
  // Assessment acceptance is human-only: reject a verified machine client BEFORE posting the GitHub
  // acceptance marker, which (posted by a trusted account) would otherwise stand as a human decision.
  if (completionActorKind(caller) === "agent") {
    app.log.warn("accept-assessment: machine client refused");
    return { status: 403, body: { ok: false, error: "forbidden: assessment acceptance requires a human caller" } };
  }
  // Issue #1189: the verified caller is authorized on the OPEN task inside `acceptAssessment` (io.authorize),
  // after a completed-acceptance replay (read-only) and BEFORE any side effect (the GitHub marker, the
  // completion). It fails closed: an engine task that cannot be resolved cannot be authorized, so no marker
  // is posted. Anonymous (auth disabled) skips the lookup — behaviour unchanged.
  const userTaskKey = str(body.userTaskKey);
  // The acceptor is the verified caller, never the body; with auth off the body's name (or `operator`).
  const actor = isAuthenticated(caller) ? attributionOf(caller) : str(body.operator) || "operator";
  const token = process.env.GITHUB_TOKEN ?? "";
  // Issue #2024: the declared agent is recorded and named on the GitHub comment; it never changes who
  // the acceptor is or whether the acceptance counts.
  const declaredAgent = declaredAgentOf(req, app.log);
  const io: AcceptAssessmentIo = {
    openTask: async (key) => {
      const row = await userTasks(app.data).get(key);
      return row ? { elementId: row.element_id, question: row.question, subjectKey: row.subject_key, processInstanceKey: row.process_key } : null;
    },
    priorAcceptance: async (key) => {
      for (const r of await taskCompletions(app.data).find({ user_task_key: key })) {
        if (Number(r.reverted) !== 0) continue;
        try {
          const v: unknown = JSON.parse(r.variables_json);
          if (v !== null && typeof v === "object" && !Array.isArray(v) && "answer" in v && v.answer === "accept") {
            return { completionId: r.id, acceptor: r.actor_id, elementId: r.element_id ?? null, variables: { ...v } };
          }
        } catch {
          // an unreadable ledger row proves nothing
        }
      }
      return null;
    },
    prHead: async (repo, n) => (await fetchPrHead(repo, n, token))?.headSha ?? null,
    latestReview: (repo, n) => fetchLatestCopilotReview(repo, n, token),
    threads: (repo, n) => fetchReviewThreads(repo, n, token),
    comments: (repo, n) => listIssueComments(repo, n, token),
    authorize: async (key) => {
      const denied = await escalationTaskGate(app.data, app.engine, key, caller, null, { failClosed: true });
      if (!denied) return null;
      app.log.warn("accept-assessment: caller not authorized on the task", { userTaskKey: key });
      return denied.forbidden
        ? { status: 403, error: "forbidden: not the assignee, a candidate, or an operator" }
        : { status: 409, error: `cannot verify task ownership: ${denied.reason ?? "task not open on the engine"}` };
    },
    // The marker stays the comment's first line, unchanged; the declared agent goes on its own line.
    postComment: (repo, n, text) => postIssueComment(repo, n, withDeclaredAgentLine(text, declaredAgent), token, POST_TIMEOUT_MS),
    complete: async (key, task, variables, acceptor) => {
      const r = await completeEscalationAsHuman(app.data, app.engine, {
        userTaskKey: key,
        operatorId: acceptor,
        variables,
        ...(task.processInstanceKey ? { processInstanceKey: task.processInstanceKey } : {}),
        caller,
        declaredAgent,
      });
      if (!r.ok || r.completionId === undefined) return { ok: false, reason: r.reason ?? "not completed" };
      await userTasks(app.data).delete(key).catch(() => undefined);
      return { ok: true, completionId: r.completionId };
    },
  };
  let r: Awaited<ReturnType<typeof acceptAssessment>>;
  try {
    r = await acceptAssessment(io, {
      userTaskKey,
      prKey: str(body.prKey),
      expectedHead: str(body.expectedHead),
      rationale: str(body.rationale),
      actor,
    });
  } catch (err) {
    app.log.warn("accept-assessment failed", { error: err instanceof Error ? err.message : String(err) });
    return { status: 502, body: { ok: false, error: "GitHub or engine read failed; retry" } };
  }
  if (!r.ok) {
    app.log.warn("accept-assessment refused", { error: r.error });
    return { status: r.status, body: r };
  }
  app.log.info("assessment accepted", { outcome: r.outcome, workflow: r.workflow, head: r.head });
  return { status: 200, body: r };
});
