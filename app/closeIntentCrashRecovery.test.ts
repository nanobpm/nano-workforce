// Issue #1857: fault injection for the close+reopen nudge's close-intent protocol (issue #1782, PR #1791).
//
// The nudge (`maybeEnsureFreshHeadRun`) walks four durable transitions:
//   requestClose → gh pr close → confirmClosed → gh pr reopen → completeNudge
// Each test here KILLS the poller at one boundary (the pass never resumes: its pending promise is dropped,
// so none of its in-memory cleanup runs — exactly what a crash or a restart leaves behind) and then boots a
// fresh pass over the SAME database (real SQLite with the real migrations) against a simulated GitHub PR.
// The restarted passes also see DELAYED and STALE GitHub reads (an OPEN snapshot taken before the close
// applied, a CLOSED snapshot taken before the reopen applied), the eventual-consistency interleavings the
// lease and the fresh re-reads exist for. After recovery every scenario must satisfy:
//   - the PR nwf closed ends OPEN (or, where nwf cannot prove the close was its own, keeps the intent so the
//     merge path escalates) — never left closed with no intent, never read as terminal;
//   - the nudged head is recorded exactly once and the PR is never nudged (closed) twice for one head;
//   - the intent is settled once the nudge is proven to have run.
import { afterEach, beforeEach, mock, test } from "node:test";
import { assertEquals } from "#test-assert";
import { closeIntentDb } from "../test/closeIntentDb.ts";
import { CLOSE_REQUEST_LEASE_MS, closedPrIsGone, readCloseIntent } from "./closeIntent.ts";
import { FRESH_HEAD_RUN_TIMEOUT_MS, type PrState } from "./github.ts";
import { GITHUB_CALL_DEADLINE_MS } from "./githubTransient.ts";
import { parseMergeProtocol } from "./mergeProtocol.ts";
import { maybeEnsureFreshHeadRun } from "./mergeStage.ts";
import type { PullRequest } from "./prSubmit.ts";

const KEY = "o/r#1";
const OWNER = "p1";
const REOPEN = parseMergeProtocol({ freshHeadRun: "reopen", land: { method: "gh-merge" } });
const T0 = Date.parse("2026-01-01T00:00:00.000Z");

beforeEach(() => mock.timers.enable({ apis: ["Date"], now: T0 }));
afterEach(() => mock.timers.reset());

type Ensure = Parameters<typeof maybeEnsureFreshHeadRun>[8];
type KillPoint = "after-request" | "after-close" | "after-confirm" | "after-reopen";

/** The simulated GitHub PR: its true state, plus every mutation nwf applied to it. */
class FakeGitHub {
  state: "open" | "closed" = "open";
  closes = 0;
  reopens = 0;
  closedAtMs = 0;
  readonly eventId = 4242;
  close(): void {
    this.state = "closed";
    this.closes++;
    this.closedAtMs = Date.now();
  }
  reopen(): void {
    this.state = "open";
    this.reopens++;
  }
  snapshot(head = "h1"): PrState {
    return prState(this.state, head);
  }
}

function prState(state: "open" | "closed", head = "h1"): PrState {
  return {
    merged: false,
    state,
    mergeStateStatus: "BLOCKED",
    failingChecks: 0,
    failingCheckNames: [],
    totalChecks: 0,
    presentCheckNames: [],
    pendingCheckNames: [],
    checkGateConclusions: {},
    isDraft: false,
    headRefOid: head,
  };
}

function prRow(): PullRequest {
  return {
    pr_key: KEY,
    repo: "o/r",
    number: 1,
    url: "https://github.com/o/r/pull/1",
    title: "t",
    status: "waiting_merge",
    current_round: 0,
    process_key: OWNER,
    waiting_since: null,
    last_review_id: null,
    outcome: null,
    created_at: "t",
    updated_at: "t",
    converged_at: null,
    merged_at: null,
    active_worker: null,
    lease_until: null,
    last_nudge_at: null,
    fresh_head_run_head: null,
    abandon_token: null,
    incident_key: null,
    incident_message: null,
    root_request_key: null,
  };
}

/** A pass that never finishes: the process died here. Nothing after it (cleanup, settle, retry) runs. */
const killed = (): Promise<never> => new Promise<never>(() => {});

/** The production `ensureFreshHeadRun` contract against the fake, killed at `kill` (or run to completion). */
function nudge(gh: FakeGitHub, kill?: KillPoint): Ensure {
  return async (_r, _n, action, _c, _v, onClosing, opts, onClosed) => {
    if (action !== "reopen") return false;
    await onClosing?.();
    if (kill === "after-request") return killed();
    gh.close();
    if (kill === "after-close") return killed();
    await onClosed?.(gh.closedAtMs, gh.eventId);
    if (kill === "after-confirm") return killed();
    if (opts?.stillOwns && !(await opts.stillOwns())) return "closed";
    gh.reopen();
    if (kill === "after-reopen") return killed();
    return true;
  };
}

/** An ensure that must never run: the restarted pass is not allowed to nudge again. */
function noNudge(counter: { n: number }): Ensure {
  return async () => {
    counter.n++;
    return true;
  };
}

/** The evidence-bound recovery reopen against the fake (the `reopenPullRequestWithRetry` contract). */
function recoveryReopen(gh: FakeGitHub): Parameters<typeof maybeEnsureFreshHeadRun>[11] {
  return async (_r, _n, closedSinceMs, closedEventId, stillOwns) => {
    if (gh.state !== "closed") return true;
    if (closedSinceMs > gh.closedAtMs || (closedEventId !== undefined && closedEventId !== gh.eventId)) return false;
    if (stillOwns && !(await stillOwns())) return false;
    gh.reopen();
    return true;
  };
}

function boot() {
  const d = closeIntentDb([{ pr_key: KEY, process_key: OWNER, status: "waiting_merge" }]);
  const gh = new FakeGitHub();
  const pass = (st: PrState, ensure: Ensure, readOpen: () => Promise<boolean> = async () => gh.state === "open") =>
    maybeEnsureFreshHeadRun(d.data, "o/r", 1, KEY, REOPEN, "waiting", st, { ...prRow(), fresh_head_run_head: (d.pr(KEY)?.fresh_head_run_head as string | null) ?? null }, ensure, async () => false, async () => 0, recoveryReopen(gh), readOpen);
  return { ...d, gh, pass };
}

/** Starts a pass that dies at `kill`, then lets its synchronous-until-the-kill work drain. */
async function crash(b: ReturnType<typeof boot>, kill: KillPoint): Promise<void> {
  void b.pass(b.gh.snapshot(), nudge(b.gh, kill));
  for (let i = 0; i < 50; i++) await new Promise<void>((r) => setImmediate(r));
}

const tick = (ms: number) => mock.timers.tick(ms);

test("crash after requestClose (close never sent): in-flight inside the lease, then the nudge is retried exactly once", async () => {
  const b = boot();
  await crash(b, "after-request");
  assertEquals([b.gh.state, b.gh.closes, (await readCloseIntent(b.data, KEY))?.state], ["open", 0, "close-requested"]);
  // Restart inside the lease: the close may still be in flight, so nothing settles and nothing re-nudges.
  const none = { n: 0 };
  tick(CLOSE_REQUEST_LEASE_MS - 1);
  await b.pass(b.gh.snapshot(), noNudge(none));
  assertEquals([none.n, (await readCloseIntent(b.data, KEY))?.state], [0, "close-requested"]);
  // Past the lease an OPEN PR proves the close never landed: the request is dropped...
  tick(2);
  await b.pass(b.gh.snapshot(), noNudge(none));
  assertEquals([none.n, await readCloseIntent(b.data, KEY), b.pr(KEY)?.fresh_head_run_head], [0, null, null]);
  // ...and the next pass retries the nudge, which completes once.
  assertEquals(await b.pass(b.gh.snapshot(), nudge(b.gh)), true);
  assertEquals([b.gh.state, b.gh.closes, b.gh.reopens, b.pr(KEY)?.fresh_head_run_head, await readCloseIntent(b.data, KEY)], ["open", 1, 1, "h1", null]);
});

test("crash after gh pr close, before confirmClosed: the closed PR is never reopened unproven, never read as terminal, and escalates", async () => {
  const b = boot();
  await crash(b, "after-close");
  assertEquals([b.gh.state, (await readCloseIntent(b.data, KEY))?.state], ["closed", "close-requested"]);
  // Restart, even long after the lease: an unconfirmed request on a CLOSED PR is an unknown close (it could
  // be a person's), so it is neither reopened nor dropped.
  tick(CLOSE_REQUEST_LEASE_MS * 10);
  const none = { n: 0 };
  assertEquals(await b.pass(b.gh.snapshot(), noNudge(none)), false);
  assertEquals([none.n, b.gh.reopens, b.gh.state, (await readCloseIntent(b.data, KEY))?.state], [0, 0, "closed", "close-requested"]);
  // The kept intent vetoes every terminal reading (no false abandonment): the merge path escalates on it.
  assertEquals(await closedPrIsGone(b.data, KEY, async () => b.gh.state === "closed", OWNER), false);
});

test("crash after confirmClosed, before the reopen: the restarted pass reopens it bound to nwf's close evidence", async () => {
  const b = boot();
  await crash(b, "after-confirm");
  const intent = await readCloseIntent(b.data, KEY);
  assertEquals([b.gh.state, intent?.state, intent?.closed_since_ms, intent?.closed_event_id], ["closed", "closed-observed", T0, b.gh.eventId]);
  const none = { n: 0 };
  // A DELAYED read: the restarted pass's snapshot says closed; recovery reopens on nwf's evidence.
  tick(1000);
  assertEquals(await b.pass(prState("closed"), noNudge(none)), true);
  assertEquals([none.n, b.gh.state, b.gh.closes, b.gh.reopens, b.pr(KEY)?.fresh_head_run_head, await readCloseIntent(b.data, KEY)], [0, "open", 1, 1, "h1", null]);
  // A later STALE closed snapshot (taken before the reopen applied) re-nudges nothing and reopens nothing.
  assertEquals(await b.pass(prState("closed"), noNudge(none)), false);
  assertEquals([none.n, b.gh.closes, b.gh.reopens], [0, 1, 1]);
});

test("crash after the reopen, before completeNudge: the restarted pass settles the intent and records the head without re-nudging", async () => {
  const b = boot();
  await crash(b, "after-reopen");
  assertEquals([b.gh.state, (await readCloseIntent(b.data, KEY))?.state], ["open", "closed-observed"]);
  const none = { n: 0 };
  // A STALE closed snapshot (taken before the reopen applied): the recovery reopen finds the PR open
  // already and only settles; it never re-closes or double-reopens.
  assertEquals(await b.pass(prState("closed"), noNudge(none)), true);
  assertEquals([none.n, b.gh.closes, b.gh.reopens, b.pr(KEY)?.fresh_head_run_head, await readCloseIntent(b.data, KEY)], [0, 1, 1, "h1", null]);
});

test("crash after the reopen, restart sees OPEN but the fresh re-read lags (stale CLOSED): the evidence is kept until a read agrees", async () => {
  const b = boot();
  await crash(b, "after-reopen");
  const none = { n: 0 };
  // The scan says OPEN but the fresh confirming read is a lagging replica still reporting CLOSED.
  await b.pass(prState("open"), noNudge(none), async () => false);
  assertEquals([none.n, (await readCloseIntent(b.data, KEY))?.state, b.pr(KEY)?.fresh_head_run_head], [0, "closed-observed", null]);
  // Once reads converge the nudge is settled exactly once.
  await b.pass(prState("open"), noNudge(none));
  assertEquals([none.n, await readCloseIntent(b.data, KEY), b.pr(KEY)?.fresh_head_run_head, b.gh.closes], [0, null, "h1", 1]);
});

test("a delayed OPEN read (taken before the close applied) inside the lease never drops an in-flight close", async () => {
  const b = boot();
  await crash(b, "after-request");
  // The close lands late (GitHub applied it seconds after the request), but the restarted pass read OPEN
  // before that. Inside the lease the request survives, so the late close is still nwf's recorded close.
  tick(30_000);
  const none = { n: 0 };
  await b.pass(prState("open"), noNudge(none));
  b.gh.close();
  assertEquals([none.n, (await readCloseIntent(b.data, KEY))?.state], [0, "close-requested"]);
  // The PR is closed under nwf's intent: never terminal, never reopened unproven.
  assertEquals(await closedPrIsGone(b.data, KEY, async () => true, OWNER), false);
  assertEquals(await b.pass(b.gh.snapshot(), noNudge(none)), false);
  assertEquals([none.n, b.gh.reopens, (await readCloseIntent(b.data, KEY))?.state], [0, 0, "close-requested"]);
});

// The lease (CLOSE_REQUEST_LEASE_MS, 10 min) bounds how long after `requestClose` an OPEN read may still
// predate the close. It is a CONSERVATIVE BOUND DERIVED FROM THE CLIENT DEADLINES, not from measured GitHub
// latency (none has been recorded yet): `requestClose` is persisted immediately before `gh pr close`, which
// runs under FRESH_HEAD_RUN_TIMEOUT_MS (30 s, the kill deadline of every `gh` write in the nudge), and the
// fresh confirming read runs under GITHUB_CALL_DEADLINE_MS (120 s, the default deadline of every GitHub call).
// A close still in flight when the lease ends would have to outlive both deadlines several times over. Whether
// the bound fits real close->CLOSED read latency is to be checked against the recorded `pr_close_attempts`
// timings once that table has production data (issue #1865). This sweep pins the boundary behaviour so
// a change to the lease is a deliberate one.
test("lease bound: well above the client deadlines that bound an in-flight close", () => {
  assertEquals(CLOSE_REQUEST_LEASE_MS, 10 * 60 * 1000);
  assertEquals(CLOSE_REQUEST_LEASE_MS >= 4 * (FRESH_HEAD_RUN_TIMEOUT_MS + GITHUB_CALL_DEADLINE_MS), true);
});

test("lease boundary: every OPEN read before the lease keeps the request; the first one at the lease drops it", async () => {
  assertEquals(CLOSE_REQUEST_LEASE_MS, 10 * 60 * 1000);
  for (const ageMs of [0, 1_000, 5_000, 30_000, 60_000, 5 * 60_000, CLOSE_REQUEST_LEASE_MS - 1, CLOSE_REQUEST_LEASE_MS]) {
    mock.timers.reset();
    mock.timers.enable({ apis: ["Date"], now: T0 });
    const b = boot();
    await crash(b, "after-request");
    tick(ageMs);
    await b.pass(b.gh.snapshot(), noNudge({ n: 0 }));
    const kept = (await readCloseIntent(b.data, KEY)) !== null;
    assertEquals(kept, ageMs < CLOSE_REQUEST_LEASE_MS, `request aged ${ageMs}ms`);
  }
});
