// pr.persist-escalation — records the round that raised an escalation and opens an escalation
// row for a human to answer. Handles both the agent-raised path (status = needs_input | blocked)
// and the MAX_ROUNDS guard (status = blocked, question set by the process). Returns
// `escalationId` for the UI.
//
// A BLANK question is a NON-escalation (nano-workforce ADR 0002 §1): it must never open an
// answerable escalation. The convergence-loop `gw-status` gateway enforces this upstream — its
// `f_escalate` arm now requires a non-blank question, so a blank-question round re-enters the
// durable review wait instead of routing here (see app/roundResultDefault.ts). This worker keeps
// the same rule as defence-in-depth via the canonical taxonomy: if a blank-question job ever
// reaches it, it opens NO escalation and reports `escalated:false` rather than FABRICATING a
// question (the retired failure mode) or throwing an un-remediable incident. EVERY convergence-loop
// escalation arm — the agent-verdict `persist-escalation` AND the four control-flow arms
// (`persist-escalation-noprogress`, `persist-review-stalled`, `persist-escalation-blockedcomments`,
// `persist-escalation-maxrounds`) — now routes its `escalated` output through the `gw-escalated`
// gateway (issue #333): a `false` return re-enters the loop via `gw-guard` instead of flowing into
// the `wait-answer` catch, so a non-escalation (e.g. a blank `convergeBlockReason`) can never wedge
// a token on a durable wait that has no escalation for a human to answer.

import type { AppJobHandler, DataLayer } from "@nanobpm/urban";
import { abandonTokenFromUrl } from "../../app/abandon.ts";
import { lastActivatedWorker } from "../../app/agentActivationLedger.ts";
import { agentSlaEscalationQuestion } from "../../app/agentSlaEscalation.ts";
import { supervisorPush } from "../../app/authFaultEscalation.ts";
import { liveDesignRulings, withDesignRulings } from "../../app/designRuling.ts";
import { classifyEscalation } from "../../app/escalationTaxonomy.ts";
import { captureFrictionFromJob } from "../../app/friction.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { parsePr } from "../../app/prParse.ts";
import { ORPHANED_PR_STATUS } from "../../app/prProjection.ts";
import { ensurePr } from "../../app/prSubmit.ts";
import { terminatePrLoop } from "../../app/prTermination.ts";
import { getRunAgentSla } from "../../app/runAgentSla.ts";
import { parseScopeRulingRequest, scopeRulingQuestion, stripScopeRulingMarkers } from "../../app/scopeRuling.ts";
import { serialTx } from "../../app/serialTx.ts";
import { withAgentResult } from "../../app/supervisorPushBridge.ts";
import { WORKSPACE_FAULT_KIND } from "../../app/workspaceFault.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`EscalationIn` in convergence-loop.bpmn) — ADR 0040.
// Framework-injected variables (`io.nanobpm.agentResult`, `agent`) are read through the
// `Record`-typed helpers below rather than the envelope.
type In = WorkerInputs["pr.persist-escalation"];

// A string variable, or undefined when it is absent, empty, or whitespace-only.
// The write boundary owns *type* defaults (undefined -> column DEFAULT/NULL); this
// owns a *domain* rule: a blank prompt or status counts as "missing" so it can't
// reach the escalation control flow or the UI answer form.
function nonBlank(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

const AGENT_RESULT_KEY = "io.nanobpm.agentResult";
/** The convergence-loop element that escalates the review round's OWN verdict (issue #1193 scope). */
export const AGENT_VERDICT_ELEMENT = "persist-escalation";
/** The convergence-loop element that escalates the scope-integrity gate's verdict. */
export const SCOPE_GATE_ELEMENT = "persist-escalation-scope";

/** Clears the typed scope-ruling request on every return, so a later escalation never inherits it. */
const CLEAR_SCOPE_REQUEST = { scopeRulingIssue: null, scopeRulingRemainder: null, scopeRulingEvidence: null, scopeRulingRepo: null };

/**
 * Issue #1704: route a TYPED closing-scope ruling request through the canonical scope-integrity gate.
 * Only the review round's own verdict and the scope gate's escalation may carry one (their agent just
 * reported it). Returns the canonical question and whether this escalation is a scope escalation
 * (`scopePending`, so `record-answer` captures `scopeAnsweredBy` from the completion's auth identity).
 * Any other question is stripped of a forged material marker and left as-is.
 */
export function routeScopeQuestion(input: {
  elementId: string | undefined;
  vars: object;
  question: string | undefined;
  repo: string | undefined;
  prNumber: number | undefined;
  prUrl: string | undefined;
}): { question: string | undefined; scope: boolean } {
  const req = input.elementId === AGENT_VERDICT_ELEMENT || input.elementId === SCOPE_GATE_ELEMENT ? parseScopeRulingRequest(input.vars) : undefined;
  if (req && input.repo) {
    return { question: scopeRulingQuestion({ repo: input.repo, prNumber: input.prNumber, prUrl: input.prUrl, lead: input.question, req }), scope: true };
  }
  const q = input.question === undefined ? undefined : stripScopeRulingMarkers(input.question) || undefined;
  return { question: q, scope: input.elementId === SCOPE_GATE_ELEMENT };
}
function transcriptOf(vars: Record<string, unknown>): string | null {
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const env = vars[AGENT_RESULT_KEY] as { output?: unknown } | undefined;
  return typeof env?.output === "string" ? env.output : null;
}

// The c8ctl harness completes each agent job with an `agent` variable (its profile name), which
// propagates here. Record it on the round/escalation so a human can identify the servicing worker
// from the durable history. Reuses the `nonBlank` domain rule (blank/absent -> NULL column).
function workerOf(vars: Record<string, unknown>): string | undefined {
  return nonBlank(vars.agent);
}

/** PR-row statuses after which a run is RESOLVED: no escalation may be opened or stamped on top of them
 * (PR #1457 review) — a late delivery would otherwise overwrite `merged`/`orphaned` with `escalated`. */
export const RESOLVED_PR_STATUSES: ReadonlySet<string> = new Set(["merged", "abandoned", ORPHANED_PR_STATUS]);

type PrFenceRow = { pr_key: string; process_key: string | null; status?: string | null };

/** Why a job may NOT escalate on `row`: `superseded` (another run owns it), `resolved:<status>` (the run
 * already reached a resolved terminal), or null (may escalate). Ownership fails open when either identity
 * is absent (fresh row / unit fixtures), matching the converge-gate `ownsRun` rule. */
export function escalationRejection(row: PrFenceRow | undefined, processInstanceKey: string | null): string | null {
  if (!row) return null;
  const owner = row.process_key ?? null;
  if (owner !== null && processInstanceKey !== null && String(owner) !== processInstanceKey) return "superseded";
  if (typeof row.status === "string" && RESOLVED_PR_STATUSES.has(row.status)) return `resolved:${row.status}`;
  return null;
}

/** Round statuses that read as a human hold (a blocked / needs-input round awaiting an escalation). */
const HUMAN_HOLD_ROUND_STATUSES: ReadonlySet<string> = new Set(["blocked", "needs_input"]);
/** Terminal round status for a hold whose escalation was rejected because its run was superseded. */
export const SUPERSEDED_ROUND_STATUS = "superseded";


/**
 * Issue #1564: when ownership of a PR row changes between pr.persist-round recording a blocked /
 * needs_input round and this worker rejecting the escalation as superseded, that round row would stay a
 * human hold with no escalation. Retire THIS instance's hold rows (matched on pr_key, round_no and
 * process_instance_key — never the replacement run's rows) to the terminal `superseded` status.
 */
export async function markSupersededHolds(data: DataLayer, prKey: string, round: number, pik: string): Promise<number> {
  // One serialTx: the lookup and the update commit atomically and never join (and get rolled back
  // with) another handler's suspended transaction on the shared connection (app/serialTx.ts) — a
  // rollback after the stale instance is cancelled would otherwise re-strand the hold with no delivery
  // left to repair it (PR #1659 review).
  return serialTx(data.open(), async (t) => {
    const rounds = t.table<RoundRow>("rounds", "id");
    const rows = await rounds.find({ pr_key: prKey, round_no: round, process_instance_key: pik });
    let marked = 0;
    for (const r of rows) {
      if (typeof r.status !== "string" || !HUMAN_HOLD_ROUND_STATUSES.has(r.status)) continue;
      await rounds.update(r.id, { status: SUPERSEDED_ROUND_STATUS, ended_at: new Date().toISOString() });
      marked++;
    }
    return marked;
  });
}

type RoundRow = { id: number; pr_key: string; round_no: number; process_instance_key: string | null; status: string | null; ended_at: string | null };

const handler: AppJobHandler<In> = async (job, app) => {
  // Issue #1101: capture the preceding agent's self-reported `friction` result notes (idempotent, best-effort).
  await captureFrictionFromJob(app.data, job);
  const { prKey, round, summary, repo, prNumber, prUrl, abandonUrl } = job.variables;
  // `status` drives the escalation kind (control flow); a blank/absent status is an
  // unclassified escalation -> a question needing input. `question` is returned as a
  // process variable below so the downstream `wait-answer` userTask + `pr-escalation.form`
  // can display it, so it must be a concrete, non-blank value. `summary` is left undefined
  // so the write boundary omits it and the nullable column stays NULL.
  const rawStatus = nonBlank(job.variables.status);
  const status = rawStatus ?? "needs_input";
  const transcript = transcriptOf(job.variables);
  // Agent-task SLA path (issue #879): the merge-loop's fix-ci / rebase interrupting SLA timer boundary
  // routed here with `agentSlaJobType` set on the SLA end event. Rather than the old blanket "exceeded
  // its time budget … check its progress" FEEL `else` (which misdiagnoses a never-activated,
  // queue-starved job as hung), build the accurate never-started-vs-hung question — naming the job type
  // and how long it waited — from the durable activation ledger. `agentSlaJobType` is set ONLY on the
  // SLA arm, so it authoritatively selects this path; every other escalation (agent verdict, merge
  // blocked, rebase conflict) leaves it unset and keeps its FEEL-built `question`. It is CLEARED on
  // every return below so a later non-SLA escalation in the same looping instance can never inherit a
  // stale value.
  const slaJobType = nonBlank(job.variables.agentSlaJobType);
  const slaQuestion = slaJobType
    ? await agentSlaEscalationQuestion(app.data, {
        processInstanceKey: job.processInstanceKey != null ? String(job.processInstanceKey) : "",
        jobType: slaJobType,
        sla: nonBlank(job.variables.agentSlaTimeout) ?? "PT2H",
        // Issue #1160: name where this PR's SLA came from (explicit / size label / default).
        source: (await getRunAgentSla(app.data, nonBlank(job.variables.prKey)))?.source ?? null,
        recovery: "Reply to retry, or investigate why no capacity was available.",
      })
    : undefined;
  // Classify this job through the single canonical taxonomy (ADR 0002 §1). Only a
  // decision-required escalation opens an answerable escalation row. A blank question (or any
  // non-human-blocking status that reached here defensively) is a NON-escalation: open nothing
  // and report `escalated:false` — never FABRICATE a question and never throw. The `gw-status`
  // gateway already routes blank-question rounds back into the durable review wait, so this is
  // defence-in-depth, not the primary guard.
  const parsedKey = parsePr(prKey);
  const routed = routeScopeQuestion({
    elementId: job.elementId,
    vars: job.variables,
    question: nonBlank(job.variables.question),
    repo: repo ?? parsedKey?.repo,
    prNumber: typeof prNumber === "number" ? prNumber : parsedKey?.number,
    prUrl,
  });
  const question = slaQuestion ?? routed.question;
  const disposition = classifyEscalation({
    kind: "review-round",
    status: rawStatus,
    question,
    // Issue #1193: an auth-fault question on a round the supervisor already pushed is not escalated —
    // but ONLY on the review loop's agent-verdict escalation, where `io.nanobpm.agentResult` is the
    // just-finished round's own push. Every other raise site (merge-loop failures, no-progress, max
    // rounds, …) may carry a STALE envelope from an earlier agent job, so it never suppresses.
    supervisorPushed: slaQuestion === undefined && job.elementId === AGENT_VERDICT_ELEMENT && supervisorPush(job.variables).pushed,
  });
  // Ownership fence (issue #1139): EVERY escalation arm — agent verdict, converge-gate block, a stale
  // merge-loop's deps timeout on a pre-change definition — funnels through this ONE writer, so it is
  // fenced here once rather than at each caller. A job whose process instance no longer owns the PR row
  // (`pull_requests.process_key` names another run) is superseded: it opens nothing and never stamps the
  // replacement run's row `escalated`. Fails open only when either identity is absent (fresh row / unit
  // fixtures), matching the converge-gate `ownsRun` rule. `escalated:false` routes both loops' gateways
  // away from the durable answer wait. The fence runs BEFORE the non-escalation early return below
  // (PR #1457 review): a superseded job that would merely return `escalated:false` (supervisor-push
  // suppression, blank question) would otherwise route on to pr.persist-round and overwrite the
  // replacement run's `current_round`.
  const pik = job.processInstanceKey != null ? String(job.processInstanceKey) : null;
  const NOT_ESCALATED = { escalationId: null, escalated: false, agentSlaJobType: null, ...CLEAR_SCOPE_REQUEST };
  // A rejected delivery must NOT continue its loop: returning the ordinary `escalated:false` would route a
  // superseded merge loop on to `pr.arm-merge` / a convergence loop on to `pr.persist-round`, mutating the
  // replacement run's row (PR #1457 review). Terminate the stale instance through the canonical loop door
  // instead — this works on every deployed process definition, since it needs no model change.
  // Cancellation is STRICT: a swallowed cancel failure would complete this job with `escalated:false`
  // while the stale instance stays live and routes on to mutate the replacement run's row. Throwing fails
  // the job instead (retried / incident), so the stale instance can never proceed past this step.
  const reject = async (reason: string) => {
    console.log(`[persist-escalation]: ${prKey} ${reason} (instance ${pik}) — no escalation opened; terminating the stale instance`);
    if (reason === "superseded" && pik !== null) await markSupersededHolds(app.data, prKey, round, pik);
    if (pik !== null && app.engine) await terminatePrLoop(app.data, app.engine, prKey, pik, `stale escalation rejected (${reason})`, true);
    return NOT_ESCALATED;
  };
  const pre = escalationRejection(await app.data.table<PrFenceRow>("pull_requests", "pr_key").get(prKey), pik);
  if (pre !== null) return reject(pre);
  // Issue #1193 / #1951: a SUPPRESSED auth-fault escalation (the supervisor already pushed the round)
  // re-enters the loop via `f_escReenter` and reaches pr.persist-round, which fails closed on a
  // needs_input/blocked status. Normalize the explicitly suppressed outcome here — the round's commit
  // IS on the remote, so it is an `addressed` round — while a malformed result still fails closed there.
  if (disposition === "transient" && (rawStatus === "needs_input" || rawStatus === "blocked")) return { ...NOT_ESCALATED, status: "addressed" };
  if (disposition !== "decision-required" || question === undefined) return NOT_ESCALATED;
  // Issue #1548: `pr.workspace-fault` routed a streak of no-workspace rounds here — a distinct
  // infrastructure escalation, and those rounds are NOT review rounds (no round row).
  const workspaceFault = job.variables.workspaceFaultEscalate === true;
  const kind = workspaceFault ? WORKSPACE_FAULT_KIND : status === "needs_input" ? "question" : "blocker";
  // Issue #1424: the harness does not always complete the job with an `agent` variable, which left
  // `escalations.worker` NULL so nobody could tell which host serviced the round. Fall back to the
  // poller's activation ledger: the leasing worker of the latest activated agent job in this instance.
  const worker =
    workerOf(job.variables) ??
    (await lastActivatedWorker(app.data, job.processInstanceKey != null ? String(job.processInstanceKey) : ""));
  const now = new Date().toISOString();

  // Heal a missing FK parent (engine/app.db desync) before the child `rounds`/`escalations`
  // inserts so this never dies with an opaque `FOREIGN KEY constraint failed` incident. Prefer
  // the carried repo/prNumber; if either is missing (an older in-flight instance, or a
  // process-variable regression) fall back to parsing them out of the canonical `owner/repo#N`
  // prKey so the heal still runs.
  const parsed = parsePr(prKey);
  const healRepo = repo ?? parsed?.repo;
  const healNumber = typeof prNumber === "number" ? prNumber : parsed?.number;
  if (healRepo && typeof healNumber === "number") {
    await ensurePr(app.data, {
      prKey,
      repo: healRepo,
      number: healNumber,
      url: prUrl,
      round,
      abandonToken: abandonTokenFromUrl(abandonUrl),
      // Bind the recovering job's instance as owner (issue #1366 review): insert-only, an existing owner is kept.
      processKey: job.processInstanceKey != null ? String(job.processInstanceKey) : null,
    });
  }

  // Skip the round insert when the caller already recorded this round (the "review stalled"
  // arm runs after `persist-round`): re-inserting would duplicate the `pr_key`/`round_no` row.
  if (job.variables.recordRound !== false && !workspaceFault) {
    await app.data.table("rounds", "id").insert({
      pr_key: prKey,
      round_no: round,
      status,
      summary,
      transcript,
      worker,
      started_at: now,
      ended_at: now,
      // Stamp the writing run's identity (issue #786) so the round-record row carries the same
      // run-identity column pr.persist-round scopes its idempotent upsert by. A pr.persist-round
      // resume for this same numeric round then reuses ONLY its own row, never this escalation row.
      process_instance_key: job.processInstanceKey != null ? String(job.processInstanceKey) : null,
    });
  }
  // Open the escalation row and stamp the PR to `escalated` ATOMICALLY, in ONE transaction (Copilot
  // review of #829). `pr.persist-escalation` is the SOLE producer of a PR's escalated generation, and the
  // escalated-PR self-heal (`pollUserTasks` in app/service.ts) fences its repair on a snapshot of the PR
  // generation (`process_key` + `updated_at`) plus the `open` escalation ids it observes. If the fresh
  // `open` row were INSERTED before the PR's `updated_at` re-stamp — two separate writes, as this worker
  // used to do — a heal snapshot landing between them would capture the new escalation while the PR still
  // matched the OLD generation; its compare-and-swap, still matching the un-bumped `updated_at`, could then
  // WIN and retire the just-opened escalation to `stale`, orphaning a live user task and dropping the
  // operator's next answer. Committing the insert and the generation re-stamp together closes that window
  // categorically: the heal can only ever observe the new escalation AND the bumped `updated_at` atomically,
  // so its snapshot-fenced CAS misses (the discriminator moved) and never clobbers. The same transaction
  // also means a crash mid-write rolls back cleanly — never an `open` escalation row with no `escalated` PR.
  let escalationId: number | bigint = 0;
  let rejected: string | null = null;
  // Issue #1870: show the PR's live design rulings on the escalation itself (the persisted row, the
  // user task, the API and the cockpit all read this question), so whoever answers sees what was
  // already decided. Read in the same transaction as the insert.
  let shown: string = question;
  await serialTx(app.data.open(), async (t) => {
    // Re-check the fence inside the transaction: a takeover between the pre-check and here must not escalate.
    rejected = escalationRejection(await t.table<PrFenceRow>("pull_requests", "pr_key").get(prKey), pik);
    if (rejected !== null) return;
    shown = withDesignRulings(question, await liveDesignRulings(app.data, prKey, t));
    escalationId = await t.table("escalations", "id").insert({
      pr_key: prKey,
      round_no: round,
      kind,
      question: shown,
      transcript,
      worker,
      status: "open",
      asked_at: now,
    });
    await t.table("pull_requests", "pr_key").update(prKey, {
      status: "escalated",
      current_round: round,
      updated_at: now,
    });
  });
  if (rejected !== null) return reject(rejected);

  return {
    escalationId: Number(escalationId),
    escalated: true,
    question: shown,
    agentSlaJobType: null,
    ...CLEAR_SCOPE_REQUEST,
    // Issue #1704: a typed scope-ruling request escalates through the canonical scope gate, so its
    // answer's provenance reaches the classifier (`scopeAnswer` / `scopeAnsweredBy` via record-answer).
    ...(slaQuestion === undefined && routed.scope ? { scopePending: true } : {}),
    // An infrastructure escalation clears only its marker (pr.workspace-fault already reset the streak);
    // any other escalation is a NON-infrastructure round, so it breaks the consecutive-fault streak
    // exactly as pr.persist-round does — a later fault must not inherit a stale count/host/diagnostic.
    ...(workspaceFault
      ? { workspaceFaultEscalate: false }
      : { workspaceFaultCount: 0, workspaceFaultHosts: "", workspaceFaultCloneError: "" }),
  };
};

export default retryingGithubWorker(withAgentResult(handler));
