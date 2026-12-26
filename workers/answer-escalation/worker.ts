// pr.answer-escalation — retires the escalation the operator just answered, for BOTH the review loop
// (`wait-answer`, convergence-loop.bpmn) and the merge loop (`wait-merge-answer`, merge-loop.bpmn).
// Both loops now park on a native `wait-*` userTask (backed by `pr-escalation.form`) and run this same
// reconcile step on completion (#256) — there is one answer path, not two.
// Completing that task resumes the token, but the engine folds the completed instance's variables
// away — so without this step the durable `escalations` audit row raised by `pr.persist-escalation`
// would stay `status="open"` forever, its `answer`/`answered_at` never recorded. That both loses the
// Q&A audit trail and (because `activePrs` derives `openEscalation` from the open-row status — the
// single source of truth, ADR "derivation over duplication") would keep surfacing a phantom open
// escalation on `/status` after it was answered.
//
// It answers the newest still-open `escalations` row, marks any duplicate open rows `stale` (a
// retry of `pr.persist-escalation` can leave more than one open), AND moves the `pull_requests` row
// off `status="escalated"` back to `"converging"`, so an answered escalation is never left dangling
// and `/status` never shows an escalated PR with a null question or a phantom open row. The token
// resume itself is owned by the engine (userTask completion), so this worker only reconciles the
// durable rows; it returns no variables, leaving the submitted `answer` untouched so it flows on to
// the next review round.

import type { AppJobHandler } from "@nanobpm/urban";
import { generationGuard, recordAdjudication } from "../../app/adjudications.ts";
import { taskCompletions } from "../../app/agentCompletion.ts";
import { designRulingHistory, designRulingsBrief, recordDesignRuling } from "../../app/designRuling.ts";
import { runGh, useGh } from "../../app/github.ts";
import { githubFetch, githubHttpError, retryingGithubWorker } from "../../app/githubTransient.ts";
import { endOpenMergeAuditWait } from "../../app/reviewWaitAudit.ts";
import { answeredByFromActorKind, isOperatorDecision, postAgentScopeDecisionNote, type ScopeNoteDeps } from "../../app/scopeDecision.ts";
import { serialSection, serialTx } from "../../app/serialTx.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

interface Escalation extends Record<string, unknown> {
  id: number;
  pr_key: string;
  status: string;
  question: string;
  answer: string | null;
  answered_at: string | null;
}

// The PR-row fields this worker reconciles when an escalation is answered. Only `status`/`updated_at`
// are written; the rest of the row is untouched. `process_key` is READ (never written here) to reject a
// delayed/redelivered job from a superseded process instance (Copilot review of #806).
interface PullRequest extends Record<string, unknown> {
  pr_key: string;
  status: string;
  process_key: string | null;
  updated_at: string;
}

// Input typed off the model data envelope (`PrAnswerEscalationIn` in convergence-loop.bpmn) — ADR 0040.
type In = WorkerInputs["pr.answer-escalation"];
// A string variable, or undefined when it is absent/blank. The form marks `answer` required, so a
// blank here would be an out-of-band completion; record it as NULL rather than an empty string.
function nonBlank(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}
// A finite integer variable, or undefined when absent/blank/non-numeric. The `completedCompletionId`
// envelope field is typed `integer`, so it arrives as a number; tolerate a numeric string defensively.
function nonBlankInt(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** The real GitHub seam for the "scope reduced by agent decision" note (issue #1108). Honours the
 *  shared transport selection (`useGh()` — gh vs. `GITHUB_TOKEN` REST, Copilot review of #1109) and
 *  reads EVERY commit through the paginated PR-commits API: `gh pr view --json commits` caps at 100,
 *  so an issue referenced only by a later commit would escape the note (scope-classify.md forbids the
 *  capped read for the same reason). */
const GH_TIMEOUT_MS = 30_000;
async function tokenApi(path: string, init: { method?: string; body?: string } = {}): Promise<Response> {
  const token = process.env.GITHUB_TOKEN ?? "";
  if (!token) throw new Error("no GitHub transport: gh unavailable and GITHUB_TOKEN unset");
  const r = await githubFetch(`https://api.github.com/${path}`, { site: "answer-escalation.token-api",
    ...init,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
    signal: AbortSignal.timeout(GH_TIMEOUT_MS),
  });
  if (!r.ok) throw githubHttpError(r);
  return r;
}
const ghScopeNoteDeps: ScopeNoteDeps = {
  prReferenceText: async (repo, prNumber) => {
    if (await useGh()) {
      const head = await runGh(["pr", "view", String(prNumber), "--repo", repo, "--json", "title,body", "--jq", '[.title, (.body // "")] | join("\\n")'], { site: "answer-escalation.token-api", timeoutMs: GH_TIMEOUT_MS });
      const commits = await runGh(["api", "--paginate", `repos/${repo}/pulls/${prNumber}/commits?per_page=100`, "--jq", ".[].commit.message"], { site: "answer-escalation.token-api", timeoutMs: GH_TIMEOUT_MS });
      return `${head.trim()}\n${commits.trim()}`;
    }
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const pr = (await (await tokenApi(`repos/${repo}/pulls/${prNumber}`)).json()) as { title?: string; body?: string | null };
    const parts: string[] = [pr.title ?? "", pr.body ?? ""];
    // GitHub's PR-commits endpoint returns at most 250 commits; page until a short page.
    for (let page = 1; page <= 10; page++) {
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const batch = (await (await tokenApi(`repos/${repo}/pulls/${prNumber}/commits?per_page=100&page=${page}`)).json()) as { commit?: { message?: string } }[];
      for (const c of batch) parts.push(c.commit?.message ?? "");
      if (batch.length < 100) break;
    }
    return parts.join("\n");
  },
  comment: async (repo, number, body) => {
    if (await useGh()) {
      await runGh(["issue", "comment", String(number), "--repo", repo, "--body", body], { site: "answer-escalation.token-api", timeoutMs: GH_TIMEOUT_MS });
      return;
    }
    await tokenApi(`repos/${repo}/issues/${number}/comments`, { method: "POST", body: JSON.stringify({ body }) });
  },
  isOpenIssue: async (repo, number) => {
    if (await useGh()) {
      const out = await runGh(["api", `repos/${repo}/issues/${number}`, "--jq", '(.state == "open") and (.pull_request == null)'], { site: "answer-escalation.token-api", timeoutMs: GH_TIMEOUT_MS });
      return out.trim() === "true";
    }
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const issue = (await (await tokenApi(`repos/${repo}/issues/${number}`)).json()) as { state?: string; pull_request?: unknown };
    return issue.state === "open" && issue.pull_request == null;
  },
  hasNote: async (repo, number, key) => {
    if (await useGh()) {
      const out = await runGh(["api", "--paginate", `repos/${repo}/issues/${number}/comments?per_page=100`, "--jq", ".[].body"], { site: "answer-escalation.token-api", timeoutMs: GH_TIMEOUT_MS });
      return out.includes(key);
    }
    for (let page = 1; page <= 50; page++) {
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const batch = (await (await tokenApi(`repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`)).json()) as { body?: string }[];
      if (batch.some((c) => (c.body ?? "").includes(key))) return true;
      if (batch.length < 100) return false;
    }
    // Too many comments to scan: treat as already noted (fail closed — never risk a duplicate).
    return true;
  },
};

/** Build the handler over an injectable GitHub seam (tests pass a fake; production uses `gh`). */
export function makeAnswerEscalationHandler(scopeNoteDeps: ScopeNoteDeps = ghScopeNoteDeps): AppJobHandler<In> {
  return (job, app) => answerEscalation(job, app, scopeNoteDeps);
}

async function answerEscalation(job: Parameters<AppJobHandler<In>>[0], app: Parameters<AppJobHandler<In>>[1], scopeNoteDeps: ScopeNoteDeps): Promise<Record<string, unknown>> {
  const { prKey } = job.variables;
  const answer = nonBlank(job.variables.answer);
  // The exact identity of the `wait-*` completion that resumed THIS token (Copilot review of #806),
  // stamped by `completeUserTaskAttributed` on the resumed token. Used to correlate the durable
  // adjudication to the completion the engine actually accepted; absent for an out-of-band resume.
  const completedUserTaskKey = nonBlank(job.variables.completedUserTaskKey);
  // The exact ledger id of the winning completion (Copilot review of #806), stamped by
  // `completeUserTaskAttributed`. When present it uniquely identifies the winner — even against a
  // same-answer losing racer on the same `user_task_key` — so record-answer selects that exact row
  // rather than correlating by answer. Absent for an out-of-band resume.
  const completedCompletionId = nonBlankInt(job.variables.completedCompletionId);
  // The durable id of the escalation THIS completion answers (Copilot review of #806). The originating
  // `pr.persist-escalation` returns its inserted `escalations.id` as a process variable (`EscalationOut`),
  // which the `wait-*` completion carries through here. Answering by this exact id — rather than the
  // newest open row — is what makes a REDELIVERED older answer safe: if the process has since opened a
  // NEWER escalation (a different question), a stale Q1 `record-answer` whose `escalationId` no longer
  // matches any open row is a no-op instead of misfiling Q1's answer under Q2's fingerprint and retiring
  // Q2 unanswered. Absent for a pre-#806 / out-of-band resume — we then fall back to the newest open row.
  const escalationId = nonBlankInt(job.variables.escalationId);
  const prs = app.data.table<PullRequest>("pull_requests", "pr_key");
  // Reject a delayed/redelivered job from a SUPERSEDED process instance (Copilot review of #806).
  // `pull_requests.process_key` always tracks the CURRENT loop instance for this PR — the convergence
  // instance at submit, reassigned to the merge instance at merge-start (app/service.ts). A job whose
  // `processInstanceKey` no longer matches is from an old run that a re-submit (or the merge hand-off)
  // replaced; accepting it would let a stale process reinsert its adjudication after the fresh run's
  // reset, or even answer the new run's open escalation, so a re-submit would not be a reliable
  // fresh-decision boundary. No-op such jobs BEFORE any adjudication/escalation/PR write. When the
  // current process is unknown (no row / null `process_key`) we cannot classify the job as stale, so
  // we proceed rather than silently drop a legitimate operator answer.
  //
  // The `process_key` is read AS LATE AS POSSIBLE — immediately before the writes below, not at handler
  // entry — so a concurrent re-submit that advances `process_key` and resets the adjudication memory is
  // observed here (Copilot review of #806). Paired with submitPr advancing `process_key` BEFORE it
  // clears the memory, this shrinks the reset window to a single check-then-write step: a straggler is
  // rejected once the new identity is installed, and any pre-advance insert is cleared by the
  // post-advance reset.
  const jobProcessKey = job.processInstanceKey != null ? String(job.processInstanceKey) : undefined;
  // This one worker services BOTH loops' answer steps (`record-answer` in the convergence loop AND
  // `record-merge-answer` in the merge loop, #256). Only a CONVERGENCE answer may feed the durable
  // adjudication memory the convergence poller replays — a merge-loop decision recorded here would let
  // a later convergence `wait-answer` with the same text replay a merge-context answer that was never a
  // convergence adjudication (Copilot review of #806). The originating step stamps `answerContext` via a
  // literal ioMapping so this reconcile can tell them apart.
  const isConvergence = nonBlank(job.variables.answerContext) === "convergence";
  const escs = app.data.table<Escalation>("escalations", "id");
  // Retire EVERY still-open escalation for this PR. `pr.persist-escalation` always INSERTs a new
  // open row, so a retry/duplicate activation can leave more than one open — answering only the
  // newest would leave an older duplicate `open`, a phantom `activePrs` keeps deriving while the PR
  // is still `escalated`. Answer the newest (it carries the operator's reply) and mark any remaining
  // open rows `stale`, mirroring `submitPr`'s resubmit cleanup.
  const open = (await escs.find({ pr_key: prKey, status: "open" })).sort((a, b) => b.id - a.id);
  const currentProcessKey = nonBlank((await prs.find({ pr_key: prKey }))[0]?.process_key);
  if (currentProcessKey !== undefined && jobProcessKey !== undefined && jobProcessKey !== currentProcessKey) {
    return {};
  }
  // The escalation this completion actually answers. Prefer the exact `escalationId` the winning
  // completion carried; fall back to the newest open row only when it is absent (a pre-#806 / out-of-band
  // resume). If an `escalationId` was carried but no OPEN row bears it, this is a redelivered answer for
  // an escalation that has already been retired (or superseded by a newer question) — no-op rather than
  // misfile the answer under a different escalation's question (Copilot review of #806).
  // Who answered (issue #1108) — derived from the winning completion's AUTH identity in the ledger,
  // never from the answer text. `unknown` until a ledger row is correlated (fails safe: non-operator).
  // Resolved INDEPENDENTLY of the open-row guard below (Copilot review of #1109): if a prior attempt
  // retired the escalation and then crashed before its completion was accepted, the retry finds no open
  // target — but the winning completion's ledger identity is unchanged, so the operator's decision must
  // still be reported as `operator`. The open-row guard keeps fencing the WRITES and the note.
  const adjudicator = isConvergence
    ? await latestAdjudicator(app, job.processInstanceKey, answer, completedUserTaskKey, completedCompletionId)
    : undefined;
  const answeredBy = answeredByFromActorKind(adjudicator?.kind);
  const target = escalationId != null ? open.find((e) => e.id === escalationId) : open[0];
  // Whether THIS delivery actually retired the escalation (the guarded UPDATE changed a row) — the
  // fence for the privileged scope note, not the earlier non-atomic read of `open`.
  let retiredNow = false;
  // The committed attribution of the winning completion (convergence answers only) — the ONE source of
  // a design ruling's author (issue #1870): only a `human` kind ever records a ruling.
  let committed: { id: string; kind: string; notFirstHand?: boolean } | undefined;
  if (target !== undefined) {
    const ts = new Date().toISOString();
    // Persist the DURABLE adjudication FIRST, BEFORE the escalation/PR rows transition off `open`
    // (issue #806, Copilot review — crash safety). `recordAdjudication` is INSERT-if-absent idempotent,
    // so if the worker crashes after this write but before the row transitions, a retry re-finds the
    // still-open row and re-records a no-op; whereas recording it LAST would mean a crash in the window
    // after the rows flip loses the adjudication entirely (the retry finds no open row and returns), so
    // the answered question could re-escalate after restart. Scoped to convergence answers only.
    // Held in the process-wide serial queue (#1809 review): its autocommitted statements must never
    // join — and be rolled back with — another handler's suspended `serialTx` transaction, because
    // `pr.scope-rulings` trusts only a COMMITTED adjudication once the escalation is retired.
    if (isConvergence) {
      await serialSection(async () => {
        // Re-read the attribution INSIDE the same serial section as the write (#1809 review): a ledger
        // row seen earlier could have belonged to a since-rolled-back transaction, so only an
        // attribution that is COMMITTED now may stamp an operator ruling.
        committed = await latestAdjudicator(app, job.processInstanceKey, answer, completedUserTaskKey, completedCompletionId);
        // Re-check the target is STILL open inside this serial section (#1899 review): a delayed duplicate
        // delivery that read it open before another delivery retired it — and a later answer replaced its
        // ruling and tombstoned its decision — must not record (and so revive) the replaced decision. A
        // crash-retry before retirement still finds it open; after retirement the decision is durable.
        if (!(await escs.find({ pr_key: prKey, status: "open" })).some((e) => e.id === target.id)) return;
        await recordAdjudication(app.data, {
        prKey,
        question: target.question,
        answer,
        adjudicatedBy: committed?.id,
        adjudicatedKind: committed?.kind,
        // Link the decision to the winning completion (issue #806 review) so a later revert of that
        // completion can tombstone it even when it is a FIRST-HAND agent answer with no
        // `source_adjudication_id`. INSERT-if-absent, so it pins to the original first-hand winner.
        sourceCompletionId: completedCompletionId,
        // Run generation this answer belongs to: every adjudication write is fenced on the PR's current
        // `process_key` still matching it, so a pre-reset straggler (one that passed the check above,
        // then paused across a re-submit that advanced `process_key` and cleared the memory) cannot
        // resurrect a stale adjudication after the reset (issue #806, Copilot review). Undefined when the
        // job carries no instance key — the fence then fails open, exactly like the staleness gate above.
        expectedProcessKey: jobProcessKey,
      });
      });
    }
    // Fence the escalation/PR transitions on the run generation too (Copilot review of #806). The
    // ownership check above is READ-TIME — not atomic with these writes — so in the window between it
    // and here a concurrent re-submit could advance `process_key` and open a FRESH escalation; a naive
    // `escs.update`/`prs.update` would then answer the new run's snapshot and flip its PR to
    // `converging`. Each write is now a guarded conditional statement carrying the SAME `generationGuard`
    // predicate as the adjudication writes (one guard, no second implementation): it applies only while
    // the PR's current `process_key` still matches this job's generation, so a superseded worker touches
    // nothing. Fails open when `jobProcessKey` is undefined, exactly like the gate above.
    const guard = generationGuard(prKey, jobProcessKey);
    const isMerge = nonBlank(job.variables.answerContext) === "merge";
    // ONE transaction (issue #1129 review — atomicity): retiring the escalation, staling duplicates,
    // moving the PR status and (for a merge answer) closing the audit wait commit together or not at
    // all, so a failure mid-way can never leave the escalation answered with a stale status/wait. A
    // redelivery after a rollback re-finds the still-open row and redoes the whole unit.
    retiredNow = await serialTx(app.data.open(), async (db) => {
      const res = await db.exec(
        `UPDATE "escalations" SET "answer" = ?, "status" = 'answered', "answered_at" = ? WHERE "id" = ? AND "status" = 'open' AND ${guard.sql}`,
        [answer ?? null, ts, target.id, ...guard.params],
      );
      if ((res?.changed ?? 0) === 0) return false;
      // Issue #1870: an operator's answer to a design escalation (churn, closer look, round cap) is a
      // ruling binding every later round; it commits with the retirement or not at all.
      if (isConvergence) {
        await recordDesignRuling(db, { prKey, escalationId: target.id, question: target.question, answer, adjudicatorId: committed?.id, adjudicatorKind: committed?.kind, notFirstHand: committed?.notFirstHand, sourceCompletionId: completedCompletionId });
      }
      // Mark any OTHER still-open row `stale` (a `pr.persist-escalation` retry can leave more than one
      // open for the same question). We retire every open row except the one we just answered so a phantom
      // `activePrs` never keeps deriving while the PR is `escalated`.
      for (const dup of open) {
        if (dup.id === target.id) continue;
        await db.exec(
          `UPDATE "escalations" SET "status" = 'stale' WHERE "id" = ? AND ${guard.sql}`,
          [dup.id, ...guard.params],
        );
      }
      // Move the PR off `status="escalated"` back to
      // `"converging"` now that the question is answered. Without this the row stays `escalated` (with
      // a now-null derived `openEscalation`) until the re-entered round's `persist-round` runs — a
      // `/status` inconsistency and a divergence from the merge path both loops are meant to share.
      // A MERGE-loop answer returns the PR to the merge stage (`merging`), not `converging`: an
      // operator `fix:` answer routes straight into the CI-fix subprocess without passing `arm-merge`,
      // and the job-activation poller keys the stage's job type off this status (issue #1129 review).
      // A non-fix merge answer re-arms, and `pr.arm-merge` then writes `waiting_merge` as before.
      const resumedStatus = isMerge ? "merging" : "converging";
      await db.exec(
        `UPDATE "pull_requests" SET "status" = ?, "updated_at" = ? WHERE "pr_key" = ? AND ${guard.sql}`,
        [resumedStatus, ts, prKey, ...guard.params],
      );
      if (isMerge) {
        await endOpenMergeAuditWait(app.data, prKey, "answer-escalation", "merge escalation answered; wait ended", ts, guard, undefined, db);
      }
      return true;
    });
  }
  // A merge answer moves past whatever wait raised the escalation (a review request or a human
  // assessment). A `fix:` answer skips `arm-merge`, so close the audit wait here too — the ONE shared
  // writer — or /status keeps reporting `waiting_review`/`waiting_human_assessment` while the fix agent
  // runs (issue #1129 review). Runs when THIS delivery retired the escalation OR on a redelivery of the
  // SAME answer to the exact `escalationId` after a crash between retirement and this cleanup (so a
  // failed cleanup is recovered, not skipped). The insert itself is generation-fenced atomically, so a
  // superseded worker never closes a replacement run's wait.
  if (nonBlank(job.variables.answerContext) === "merge") {
    // On a redelivery, bind the cleanup to the ORIGINAL answer's `answered_at`: only a wait opened at or
    // before that answer is the one it ended. A delayed duplicate arriving after the run opened a NEWER
    // wait must leave that live wait open (issue #1129 review).
    const retried =
      retiredNow || escalationId == null
        ? undefined
        : (await escs.find({ pr_key: prKey })).find((e) => e.id === escalationId && e.status === "answered" && (e.answer ?? undefined) === (answer ?? undefined));
    const cutoff = typeof retried?.answered_at === "string" ? retried.answered_at : undefined;
    if (!retiredNow && cutoff !== undefined) {
      await endOpenMergeAuditWait(app.data, prKey, "answer-escalation", "merge escalation answered; wait ended", new Date().toISOString(), generationGuard(prKey, jobProcessKey), cutoff);
    }
  }
  if (!isConvergence) return {};
  // A SCOPE escalation answered by anything other than the operator is not an operator decision: post
  // the visible "scope reduced by agent decision" note on the PR and its linked issues (issue #1108).
  // Best-effort — a GitHub failure never fails the reconcile. Posted only when THIS delivery's guarded
  // UPDATE retired the row, or on a retry of the SAME answer to the exact `escalationId` after a crash
  // between that UPDATE and the post; per-target marker dedupe (inside postAgentScopeDecisionNote)
  // makes either path post at most once.
  const repo = nonBlank(job.variables.repo);
  const prNumber = nonBlankInt(job.variables.prNumber);
  const crashRetry =
    !retiredNow &&
    escalationId != null &&
    (await escs.find({ pr_key: prKey })).some((e) => e.id === escalationId && e.status === "answered" && (e.answer ?? undefined) === (answer ?? undefined));
  if ((retiredNow || crashRetry) && job.variables.scopePending === true && !isOperatorDecision(answeredBy) && repo !== undefined && prNumber !== undefined) {
    await postAgentScopeDecisionNote(
      { repo, prNumber, prUrl: nonBlank(job.variables.prUrl) ?? `${repo}#${prNumber}`, answeredBy, answer, decisionId: target?.id ?? escalationId, declaredAgent: adjudicator?.declaredAgent ?? null },
      scopeNoteDeps,
    );
  }
  // No ledger fold here (issue #1794 review): `pr.scope-rulings` rebuilds the classifier's ruling ledger
  // from the persisted escalation + adjudication rows before every classification, so this task is not a
  // second writer of `scopeRulings`.
  // The binding rulings brief every later review round and the assessor receive (issue #1870),
  // re-derived from the durable rows so it reflects this answer and any ruling it replaced.
  return { answeredBy, designRulingsBrief: designRulingsBrief(await designRulingHistory(app.data, prKey)) };
}

/** Who just completed this `wait-answer`: the `{ id, kind }` of the `task_completions` row that
 *  actually WON the user-task race, so the durable adjudication is attributed to the completion the
 *  engine accepted — never a losing racer's transient row NOR an older round's completion. Both
 *  canonical completers (`completeUserTaskAttributed`) insert their ledger row BEFORE calling
 *  `completeUserTask` and the loser only removes its row AFTER the engine rejects it, so a bare
 *  "newest row for this process instance" can transiently select a higher-id LOSER; and because a
 *  convergence-loop instance is REUSED across rounds, an older round's completion (or a delayed
 *  same-answer redelivery) with a higher id can also linger for the SAME process instance (Copilot
 *  review of #806). Correlate on the EXACT completion identity: the resumed token carries the
 *  `completedCompletionId` — the ledger id of the exact completion the engine accepted — so the winner
 *  is the row with that id, unambiguous even when both racers submitted the IDENTICAL answer (answer
 *  correlation alone cannot separate two same-answer rows on one `user_task_key`; the higher-id one may
 *  be the loser). A pre-#806-fix out-of-band resume that carried no `completedCompletionId` falls back
 *  to the exact `completedUserTaskKey` + winning-answer correlation, and attributes ONLY when that
 *  leaves exactly one candidate — an ambiguous same-answer set fails open rather than guess a winner.
 *  The KIND (`human`/`agent`, ADR
 *  0046) is preserved so a later auto-resume replays with the ORIGINAL attribution and never launders
 *  an agent decision into a human one. `undefined` (fails open to a fresh human task) when the identity
 *  is unavailable or no ledger row exactly matches — rather than attribute a wrong one. */
async function latestAdjudicator(app: Parameters<AppJobHandler<In>>[1], processInstanceKey: unknown, winningAnswer: string | undefined, completedUserTaskKey: string | undefined, completedCompletionId: number | undefined): Promise<{ id: string; kind: string; notFirstHand: boolean; declaredAgent: string | null } | undefined> {
  // Exact ledger-id match by PRIMARY KEY. The engine resumed this token with exactly ONE completion's
  // variables, and that completion stamped its own (globally unique) ledger id here — so look the
  // winner up DIRECTLY by primary key, BEFORE the process-instance fallback below. It must NOT be found
  // via a `process_instance_key`-scoped query: the canonical completers (`completeUserTaskAttributed`)
  // resolve the task through the typed `openUserTasks` seam, which deliberately omits `processInstanceKey`
  // (app/service.ts), so EVERY real ledger row is stored with `process_instance_key = null`. A
  // `process_instance_key`-filtered lookup therefore never matched the winning row and always failed
  // open — recording a null adjudicator and letting the convergence poller re-park an already-answered
  // question (Copilot review). Selecting nothing still returns undefined and fails open (never attribute
  // a wrong row).
  if (completedCompletionId != null) {
    const exact = await taskCompletions(app.data).get(completedCompletionId);
    // `autoApplied` carries a replay's provenance (issue #1870 review): a reverted or auto-applied
    // completion never records a fresh design ruling.
    return exact ? { id: exact.actor_id, kind: exact.actor_kind, notFirstHand: exact.auto_applied !== 0 || exact.reverted !== 0, declaredAgent: exact.declared_agent ?? null } : undefined;
  }
  // Process-instance fallback for a resume that carried no completion id (a pre-fix / out-of-band
  // token): require the carried user-task identity, then — when the winning answer is known — keep only
  // rows whose recorded answer matches it, dropping the same-task losing racer whose recorded submission
  // differs. Without a completion id there is no evidence WHICH row won, so attribute ONLY when the
  // candidate set is exactly one (Copilot review of #806): more than one same-answer row on this
  // `user_task_key` is the very ambiguity the completion id was added to resolve — picking the newest
  // could attribute to the losing racer — so return undefined and fail open to a human rather than guess.
  const key = processInstanceKey != null ? String(processInstanceKey) : "";
  if (key === "") return undefined;
  const rows = await taskCompletions(app.data).find({ process_instance_key: key });
  if (completedUserTaskKey == null || completedUserTaskKey === "") return undefined;
  let candidates = rows.filter((r) => String(r.user_task_key) === completedUserTaskKey);
  if (winningAnswer != null && winningAnswer !== "") {
    candidates = candidates.filter((r) => completionAnswer(r.variables_json) === winningAnswer);
  }
  if (candidates.length !== 1) return undefined;
  const only = candidates[0];
  return { id: only.actor_id, kind: only.actor_kind, notFirstHand: only.auto_applied !== 0 || only.reverted !== 0, declaredAgent: only.declared_agent ?? null };
}

/** The trimmed `answer` field recorded in a completion's `variables_json`, or undefined when the JSON
 *  is unparseable or carries no string answer. Used to correlate a ledger row with the submission the
 *  engine actually accepted (see `latestAdjudicator`). */
function completionAnswer(variablesJson: unknown): string | undefined {
  if (typeof variablesJson !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(variablesJson);
    if (parsed === null || typeof parsed !== "object" || !("answer" in parsed)) return undefined;
    const answer = parsed.answer;
    return typeof answer === "string" && answer.trim() !== "" ? answer.trim() : undefined;
  } catch {
    return undefined;
  }
}

export default retryingGithubWorker(makeAnswerEscalationHandler());
