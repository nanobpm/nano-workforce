// Regression guard for the frugal-CI self-heal escalation fall-through (PR #455 review).
//
// `maybeEnsureFreshHeadRun` gates the `"draft"` merge branch: the poller `continue`s (re-polls)
// when it returns `true`, and falls through to the actionable "mark it ready" escalation when it
// returns `false`. The bug: it returned `true` whenever an action was *selected*, even if
// `ensureFreshHeadRun` FAILED (`ok === false`, e.g. missing permission / repo policy). A draft PR
// whose self-heal can never succeed would then `continue` forever, re-attempting `gh pr ready`/
// reopen every pass and never escalating to a human. The fix returns `ok`, so a persistently
// failing self-heal falls through to escalation. These tests pin: return value tracks `ok`;
// persistence (`fresh_head_run_head`) happens only on success; and no action → no attempt.
import { DEFAULT_MERGEABLE_WAIT_TIMEOUT } from "./mergeableWait.ts";
import { isoDurationToMs } from "./reviewWait.ts";
import { beforeEach, test } from "node:test";
import { assert, assertEquals, assertRejects } from "#test-assert";
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { NUDGE_GH_TIMEOUT_MS, type PrState, REOPEN_RETRY_DELAYS_MS, RUN_CHECK_DELAYS_MS } from "./github.ts";
import { parseMergeProtocol } from "./mergeProtocol.ts";
import {
  mergeReadySubscription,
  beginNwfCloseObservation,
  clearNwfClosedMarkerIfOpen,
  escalateThenResetFreshHeadRun,
  FRESH_HEAD_RUN_MAX_ATTEMPTS,
  FRESH_HEAD_RUN_NUDGE_WORST_CASE_MS,
  FRESH_HEAD_RUN_STALE_CLAIM_MS,
  freshHeadRunBackoffMs,
  freshHeadRunRetryGate,
  healNwfClosedPr,
  maybeEnsureFreshHeadRun,
  nwfCloseNudgesInFlight,
  parkForNoHeadRunEscalation,
  type PullRequest,
  resetNwfCloseNudgeStateForTests,
} from "./service.ts";

// PR #1307 review: the close-nudge generation/in-flight tracking is module state. Reset it before
// EVERY test so one test's leaked state (e.g. a never-resolving in-flight nudge) can never mask or
// fake another test's generation-check result. The "state isolation" tests below fail if it leaks.
beforeEach(() => resetNwfCloseNudgeStateForTests());

const CLOSED_LIVE = { readLiveness: async () => "closed" as const };

const READY = parseMergeProtocol({ freshHeadRun: "ready", land: { method: "gh-merge" } });

function memData(seed: PullRequest): { data: DataLayer; row: () => PullRequest } {
  const rows: PullRequest[] = [{ ...seed }];
  const table = {
    async get(id: string) {
      return rows.find((x) => x.pr_key === id) ?? null;
    },
    async update(id: string, patch: Partial<PullRequest>) {
      const r = rows.find((x) => x.pr_key === id);
      if (r) Object.assign(r, patch);
    },
  };
  // The CAS claim (`claimFreshHeadRunAttempt`) is the only raw statement on this path; emulate it.
  const exec = async (sql: string, p: unknown[]) => {
    if (sql.includes("SET fresh_head_run_done_at = ?")) {
      const d = rows.find((x) => x.pr_key === p[2]);
      if (!d || (d.fresh_head_run_head ?? null) !== p[3] || (d.fresh_head_run_attempts ?? null) !== p[4] || (d.fresh_head_run_at ?? null) !== p[5]) return { changed: 0 };
      d.fresh_head_run_done_at = String(p[0]);
      return { changed: 1 };
    }
    const r = rows.find((x) => x.pr_key === p[4]);
    if (!sql.includes("fresh_head_run_at IS ?") || !r) return { changed: 0 };
    const same = r.status === p[5] && (r.fresh_head_run_head ?? null) === p[6] &&
      (r.fresh_head_run_attempts ?? null) === p[7] && (r.fresh_head_run_at ?? null) === p[8];
    if (!same) return { changed: 0 };
    Object.assign(r, { fresh_head_run_head: p[0], fresh_head_run_attempts: p[1], fresh_head_run_at: p[2], fresh_head_run_done_at: null });
    return { changed: 1 };
  };
  const data = { table: () => table, open: () => ({ exec }) } as unknown as DataLayer;
  return { data, row: () => rows[0] };
}

function draftState(overrides: Partial<PrState> = {}): PrState {
  return {
    merged: false,
    state: "open",
    mergeStateStatus: "DRAFT",
    failingChecks: 0,
    failingCheckNames: [],
    totalChecks: 0, // no head run yet → frugal-CI stuck state
    presentCheckNames: [],
    pendingCheckNames: [],
    checkGateConclusions: {},
    isDraft: true,
    headRefOid: "h1",
    ...overrides,
  };
}

function prRow(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    pr_key: "o/r#1",
    repo: "o/r",
    number: 1,
    url: "https://github.com/o/r/pull/1",
    title: "t",
    status: "waiting_merge",
    current_round: 0,
    process_key: null,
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
    ...overrides,
  };
}

test("maybeEnsureFreshHeadRun: successful self-heal returns true and records the head", async () => {
  const { data, row } = memData(prRow());
  const ret = await maybeEnsureFreshHeadRun(
    data,
    "o/r",
    1,
    "o/r#1",
    READY,
    "draft",
    draftState(),
    prRow(),
    async () => "ok", "", undefined, undefined, async () => false,
  );
  assertEquals(ret, "applied"); // caller re-polls
  assertEquals(row().fresh_head_run_head, "h1"); // attempt recorded for the head
  assertEquals(row().fresh_head_run_attempts, 1);
});

test("maybeEnsureFreshHeadRun: a FAILED self-heal is recorded as an attempt and retried, not suppressed", async () => {
  const { data, row } = memData(prRow());
  const ret = await maybeEnsureFreshHeadRun(
    data,
    "o/r",
    1,
    "o/r#1",
    READY,
    "draft",
    draftState(),
    prRow(),
    async () => "failed", "", undefined, undefined, async () => false, // ensureFreshHeadRun could not perform the action (e.g. permission)
  );
  assertEquals(ret, "attempted"); // retried after backoff; escalates only once the budget is spent
  assertEquals(row().fresh_head_run_attempts, 1);
});

test("maybeEnsureFreshHeadRun: a throwing self-heal is caught and counted as an attempt", async () => {
  const { data, row } = memData(prRow());
  const ret = await maybeEnsureFreshHeadRun(
    data,
    "o/r",
    1,
    "o/r#1",
    READY,
    "draft",
    draftState(),
    prRow(),
    async () => {
      throw new Error("boom");
    },
    "",
    undefined,
    undefined,
    async () => false, // no human draft hold
  );
  assertEquals(ret, "attempted");
  assertEquals(row().fresh_head_run_attempts, 1);
});

test("maybeEnsureFreshHeadRun: no applicable action never attempts the self-heal and returns false", async () => {
  const { data } = memData(prRow());
  let attempted = false;
  const ret = await maybeEnsureFreshHeadRun(
    data,
    "o/r",
    1,
    "o/r#1",
    READY,
    "draft",
    draftState({ totalChecks: 1 }), // required run already present → no action selected
    prRow(),
    async () => {
      attempted = true;
      return "ok";
    },
    async () => false, // no human draft hold
  );
  assertEquals(ret, "none");
  assert(!attempted, "must not attempt a self-heal when no action applies");
});

// PR #968 review (finding 2): the draft-promotion path must NOT record `fresh_head_run_head`, or it
// would suppress the close/reopen a `freshHeadRun: "reopen"` repo needs to START CI on
// `opened`/`reopened`-only workflows. After promotion the PR is no longer a draft, so the next poll
// re-classifies it `waiting` and lands HERE. This pins that subsequent pass: a non-draft with no
// head run and a NULL `fresh_head_run_head` (promotion left it untouched) MUST still fire the reopen.
test("maybeEnsureFreshHeadRun: a promoted draft (non-draft, no run, marker untouched) still fires the reopen", async () => {
  const REOPEN = parseMergeProtocol({ freshHeadRun: "reopen", land: { method: "gh-merge" } });
  const { data, row } = memData(prRow()); // fresh_head_run_head: null — promotion did NOT record it
  let action: string | null = null;
  const ret = await maybeEnsureFreshHeadRun(
    data,
    "o/r",
    1,
    "o/r#1",
    REOPEN,
    "waiting", // the post-promotion verdict (isDraft flipped false → no longer "draft")
    draftState({ isDraft: false, totalChecks: 0 }), // promoted, but no head run yet
    prRow(),
    async (_repo, _n, act) => {
      action = act;
      return "ok";
    },
    async () => false, // no human draft hold
  );
  assertEquals(ret, "applied"); // the close/reopen CI-start fired (not suppressed)
  assertEquals(action, "reopen");
  assertEquals(row().fresh_head_run_head, "h1");
});

// Issue #1257: a close+reopen nudge whose reopen failed must never be silently abandoned.
const REOPEN = parseMergeProtocol({ freshHeadRun: "reopen", land: { method: "gh-merge" } });

test("maybeEnsureFreshHeadRun: a nudge that LEFT the PR closed records nwf_closed_at (#1257)", async () => {
  const { data, row } = memData(prRow());
  const ret = await maybeEnsureFreshHeadRun(
    data,
    "o/r",
    1,
    "o/r#1",
    REOPEN,
    "waiting",
    draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }),
    prRow(),
    async () => "left-closed",
  );
  assertEquals(ret, "attempted");
  assertEquals(typeof row().nwf_closed_at, "string"); // the merge path will reopen, not abandon
  assertEquals(row().fresh_head_run_head, "h1"); // recorded → a retry is a toggle, never a second close
});

// PR #1307 review: the in-flight guard must cover EVERY outcome-marker write, so a racing OPEN read
// can never clear the marker between the nudge's GitHub calls and its marker write-back.
for (const outcome of ["left-closed", "ok", "failed"] as const) {
  test(`maybeEnsureFreshHeadRun: the in-flight guard is held through the ${outcome} marker write (PR #1307)`, async () => {
    const { data } = memData(prRow());
    const table = data.table("pull_requests");
    const orig = table.update.bind(table);
    const guardAtWrite: boolean[] = [];
    table.update = async (id: string, patch: Partial<PullRequest>) => {
      if ("nwf_closed_at" in patch) guardAtWrite.push(nwfCloseNudgesInFlight.has("o/r#1"));
      return orig(id, patch);
    };
    await maybeEnsureFreshHeadRun(
      data, "o/r", 1, "o/r#1", REOPEN, "waiting",
      draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }), prRow(), async () => outcome,
    );
    assert(guardAtWrite.length >= 2);
    assert(guardAtWrite.every(Boolean), `guard released before a marker write: ${guardAtWrite}`);
    assertEquals(nwfCloseNudgesInFlight.has("o/r#1"), false); // released afterwards
  });
}

// PR #1307 review: a rejected close-intent write (after a won claim) must still release the guard,
// or a later deliberate human close would be mistaken for an nwf-owned close and reopened.
test("maybeEnsureFreshHeadRun: a rejected close-intent write releases the in-flight guard (PR #1307)", async () => {
  const { data } = memData(prRow());
  const table = data.table("pull_requests");
  const orig = table.update.bind(table);
  table.update = async (id: string, patch: Partial<PullRequest>) => {
    if ("nwf_closed_at" in patch) throw new Error("db down");
    return orig(id, patch);
  };
  let nudged = false;
  await assertRejects(() =>
    maybeEnsureFreshHeadRun(
      data, "o/r", 1, "o/r#1", REOPEN, "waiting",
      draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }), prRow(), async () => {
        nudged = true;
        return "ok";
      },
    ),
  );
  assertEquals(nudged, false); // no close without a durable intent
  assertEquals(nwfCloseNudgesInFlight.has("o/r#1"), false);
});

// PR #1307 review: the probe's park must compare the budget it judged exhausted, so a concurrent
// claim for a NEW head makes the park lose instead of clearing that head's live claim.
function parkData(row: PullRequest): { data: DataLayer; row: PullRequest } {
  const exec = async (_sql: string, p: unknown[]) => {
    const same = row.pr_key === p[3] && row.status === p[4] && (row.fresh_head_run_head ?? null) === p[5] &&
      (row.fresh_head_run_attempts ?? null) === p[6] && (row.fresh_head_run_at ?? null) === p[7];
    if (!same) return { changed: 0 };
    Object.assign(row, { status: p[0], no_head_run_job_key: p[1], fresh_head_run_head: null, fresh_head_run_attempts: 0, fresh_head_run_at: null });
    return { changed: 1 };
  };
  return { data: { open: () => ({ exec }) } as unknown as DataLayer, row };
}

test("parkForNoHeadRunEscalation: a budget claimed for a new head since the probe's read loses the park (PR #1307)", async () => {
  const seen = { fresh_head_run_head: "old", fresh_head_run_attempts: 5, fresh_head_run_at: "2026-01-01T00:00:00Z" };
  const { data, row } = parkData({ ...prRow(), status: "waiting_merge", fresh_head_run_head: "new", fresh_head_run_attempts: 1, fresh_head_run_at: "2026-01-01T00:30:00Z" });
  assertEquals(await parkForNoHeadRunEscalation(data, "o/r#1", seen), false);
  assertEquals(row.status, "waiting_merge");
  assertEquals(row.fresh_head_run_head, "new"); // the new head's claim survives
});

test("parkForNoHeadRunEscalation: an unchanged exhausted budget parks and resets (PR #1307)", async () => {
  const seen = { fresh_head_run_head: "old", fresh_head_run_attempts: 5, fresh_head_run_at: "2026-01-01T00:00:00Z" };
  const { data, row } = parkData({ ...prRow(), status: "waiting_merge", ...seen });
  assertEquals(await parkForNoHeadRunEscalation(data, "o/r#1", seen, "77"), true);
  assertEquals(row.status, "merging");
  assertEquals(row.no_head_run_job_key, "77"); // the verdict is persisted with the park, keyed by job
  assertEquals(row.fresh_head_run_head, null);
});

test("healNwfClosedPr: a PR nwf did not close is left to the normal abandon path", async () => {
  const { data } = memData(prRow());
  let called = false;
  const r = await healNwfClosedPr(data, "o/r#1", "o/r", 1, async () => {
    called = true;
    return true;
  }, CLOSED_LIVE);
  assertEquals(r, "not-ours");
  assertEquals(called, false);
});

test("healNwfClosedPr: reopens a PR nwf left closed and clears the marker (#1257)", async () => {
  const { data, row } = memData(prRow({ nwf_closed_at: "2026-12-14T09:37:52Z" }));
  const r = await healNwfClosedPr(data, "o/r#1", "o/r", 1, async () => true, CLOSED_LIVE);
  assertEquals(r, "reopened");
  assertEquals(row().nwf_closed_at, null);
});

test("healNwfClosedPr: a reopen that still fails reports still-closed (escalate, never abandon)", async () => {
  const { data, row } = memData(prRow({ nwf_closed_at: "2026-12-14T09:37:52Z" }));
  const r = await healNwfClosedPr(data, "o/r#1", "o/r", 1, async () => false, CLOSED_LIVE);
  assertEquals(r, "still-closed");
  assertEquals(row().nwf_closed_at, "2026-12-14T09:37:52Z"); // kept → keeps blocking abandonment
});

test("nwf_closed_at: human reopens after escalation, then human closes -> abandoned, not auto-reopened (#1257)", async () => {
  const { data, row } = memData(prRow({ nwf_closed_at: "2026-12-14T09:37:52Z" }));
  // nwf's own reopen failed: still-closed, marker kept (escalation raised).
  assertEquals(await healNwfClosedPr(data, "o/r#1", "o/r", 1, async () => false, CLOSED_LIVE), "still-closed");
  // A human reopens; the next live-state read sees it open and clears the marker.
  assertEquals(await clearNwfClosedMarkerIfOpen(data, "o/r#1", "open", beginNwfCloseObservation("o/r#1")), true);
  assertEquals(row().nwf_closed_at, null);
  // The human later closes it deliberately: no marker -> normal abandon path, no reopen attempted.
  let reopened = false;
  const r = await healNwfClosedPr(data, "o/r#1", "o/r", 1, async () => {
    reopened = true;
    return true;
  }, CLOSED_LIVE);
  assertEquals(r, "not-ours");
  assertEquals(reopened, false);
});

test("clearNwfClosedMarkerIfOpen: keeps the marker while the PR is closed or unreadable", async () => {
  for (const liveness of ["closed", "unknown", "merged"] as const) {
    const { data, row } = memData(prRow({ nwf_closed_at: "t" }));
    assertEquals(await clearNwfClosedMarkerIfOpen(data, "o/r#1", liveness, beginNwfCloseObservation("o/r#1")), false);
    assertEquals(row().nwf_closed_at, "t");
  }
});

test("maybeEnsureFreshHeadRun: close intent is persisted BEFORE the destructive nudge (#1257)", async () => {
  const { data, row } = memData(prRow());
  let seen: unknown = "unset";
  await maybeEnsureFreshHeadRun(
    data,
    "o/r",
    1,
    "o/r#1",
    REOPEN,
    "waiting",
    draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }),
    prRow(),
    async () => {
      seen = row().nwf_closed_at;
      throw new Error("crash mid-retry");
    },
  );
  assertEquals(typeof seen, "string"); // a restart mid-nudge still finds the marker
  assertEquals(typeof row().nwf_closed_at, "string"); // uncertain → kept
});

for (const outcome of ["ok", "failed"] as const) {
  test(`maybeEnsureFreshHeadRun: a confirmed-open ${outcome} nudge clears the close intent (#1257)`, async () => {
    const { data, row } = memData(prRow());
    await maybeEnsureFreshHeadRun(
      data,
      "o/r",
      1,
      "o/r#1",
      REOPEN,
      "waiting",
      draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }),
      prRow(),
      async () => outcome,
    );
    assertEquals(row().nwf_closed_at, null);
  });
}

// PR #1307 review: a concurrent OPEN read (the merge worker) landing while the nudge is in flight —
// marker persisted, close not yet applied — must NOT clear the close intent, or a restart after the
// close leaves an unmarked CLOSED PR that recovery abandons as human-closed.
test("clearNwfClosedMarkerIfOpen: an OPEN read during an in-flight nudge keeps the close intent", async () => {
  const { data, row } = memData(prRow());
  let markerDuringNudge: unknown = "unset";
  await maybeEnsureFreshHeadRun(
    data,
    "o/r",
    1,
    "o/r#1",
    REOPEN,
    "waiting",
    draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }),
    prRow(),
    async () => {
      // The racing merge worker observed OPEN before the close landed.
      assertEquals(await clearNwfClosedMarkerIfOpen(data, "o/r#1", "open", beginNwfCloseObservation("o/r#1")), false);
      markerDuringNudge = row().nwf_closed_at;
      return "left-closed"; // then the "restart" point: the PR is closed
    },
  );
  assertEquals(typeof markerDuringNudge, "string");
  assertEquals(typeof row().nwf_closed_at, "string");
  // Once the nudge is no longer in flight, a genuine OPEN observation clears it as before.
  assertEquals(await clearNwfClosedMarkerIfOpen(data, "o/r#1", "open", beginNwfCloseObservation("o/r#1")), true);
});

// PR #1307 review (round 7): a pre-nudge OPEN read delivered AFTER the nudge finished must not clear.
test("clearNwfClosedMarkerIfOpen: a stale OPEN read begun before a (now finished) nudge keeps the intent", async () => {
  const { data, row } = memData(prRow());
  const obs = beginNwfCloseObservation("o/r#1"); // read issued before the nudge
  await maybeEnsureFreshHeadRun(
    data,
    "o/r",
    1,
    "o/r#1",
    REOPEN,
    "waiting",
    draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }),
    prRow(),
    async () => "left-closed",
  );
  assertEquals(await clearNwfClosedMarkerIfOpen(data, "o/r#1", "open", obs), false);
  assertEquals(typeof row().nwf_closed_at, "string");
});

// PR #1307 review (round 7): a nudge that starts while the helper awaits `.get()` must win.
test("clearNwfClosedMarkerIfOpen: a nudge starting during the marker read keeps the intent", async () => {
  const { data, row } = memData(prRow({ nwf_closed_at: "t" }));
  const inner = data.table("prs");
  let nudge: Promise<unknown> | null = null;
  const racing = {
    async get(id: string) {
      const r = await inner.get(id);
      nudge ??= maybeEnsureFreshHeadRun(
        data,
        "o/r",
        1,
        "o/r#1",
        REOPEN,
        "waiting",
        draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }),
        prRow(),
        () => new Promise(() => {}), // stays in flight
      );
      return r;
    },
    update: inner.update.bind(inner),
  };
  const wrapped = { table: () => racing } as unknown as DataLayer;
  const obs = beginNwfCloseObservation("o/r#1");
  assertEquals(await clearNwfClosedMarkerIfOpen(wrapped, "o/r#1", "open", obs), false);
  assert(nudge !== null);
  assertEquals(typeof row().nwf_closed_at, "string");
});

// PR #1307 review (round 9): a delayed heal confirmation must not erase a NEWER nudge's marker.
test("healNwfClosedPr: an OPEN confirmation delivered after a newer nudge started keeps its marker", async () => {
  const { data, row } = memData(prRow({ nwf_closed_at: "t" }));
  let nudge: Promise<unknown> | null = null;
  const r = await healNwfClosedPr(data, "o/r#1", "o/r", 1, async () => {
    nudge = maybeEnsureFreshHeadRun(
      data,
      "o/r",
      1,
      "o/r#1",
      REOPEN,
      "waiting",
      draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }),
      prRow(),
      () => new Promise(() => {}), // newer nudge stays in flight
    );
    await Promise.resolve();
    return true;
  }, CLOSED_LIVE);
  assertEquals(r, "reopened");
  assert(nudge !== null);
  assertEquals(typeof row().nwf_closed_at, "string");
});

// PR #1307 review (round 9): the nudge is verified by the required-check-aware presence count.
test("maybeEnsureFreshHeadRun: run verification uses the required-check presence count", async () => {
  const REQ = parseMergeProtocol({
    freshHeadRun: "reopen",
    land: { method: "gh-merge" },
    requiredChecks: [{ name: "build" }],
  });
  const { data } = memData(prRow());
  let seen: number | null | undefined;
  await maybeEnsureFreshHeadRun(
    data,
    "o/r",
    1,
    "o/r#1",
    REQ,
    "waiting",
    draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }),
    prRow(),
    async (_r, _n, _a, deps) => {
      seen = await deps?.countHeadRuns?.("h1");
      return "ok";
    },
    "",
    async () => draftState({ isDraft: false, totalChecks: 2, presentCheckNames: ["mergify", "lint"] }),
  );
  assertEquals(seen, 0); // ancillary checks present, required `build` missing
});

// PR #1307 review (round 10): the verification read is bounded so a hung gh read cannot stall the poller.
test("maybeEnsureFreshHeadRun: run verification read carries an enforced timeout", async () => {
  const REQ = parseMergeProtocol({
    freshHeadRun: "reopen",
    land: { method: "gh-merge" },
    requiredChecks: [{ name: "build" }],
  });
  const { data } = memData(prRow());
  let timeoutMs: number | undefined;
  let seen: number | null | undefined = 99;
  await maybeEnsureFreshHeadRun(
    data,
    "o/r",
    1,
    "o/r#1",
    REQ,
    "waiting",
    draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }),
    prRow(),
    async (_r, _n, _a, deps) => {
      seen = await deps?.countHeadRuns?.("h1");
      return "ok";
    },
    "",
    async (_repo, _n, _t, opts) => {
      timeoutMs = opts?.timeoutMs;
      throw new Error("gh killed: timeout");
    },
  );
  assertEquals(timeoutMs, NUDGE_GH_TIMEOUT_MS);
  assertEquals(seen, null); // a timed-out read is UNKNOWN, never a count
});

// PR #1307 review (human send-back): recovery must never leave a PR without its required run.
// The nudge is re-verified every pass and retried — non-destructively — with backoff, escalating
// only after FRESH_HEAD_RUN_MAX_ATTEMPTS failures.
const NOW = Date.parse("2026-12-17T12:00:00Z");
const nonDraft = () => draftState({ isDraft: false, mergeStateStatus: "BLOCKED" });

test("maybeEnsureFreshHeadRun: a head still without a run after the reopen retries with the draft/ready TOGGLE", async () => {
  const seed = prRow({
    fresh_head_run_head: "h1",
    fresh_head_run_attempts: 1,
    fresh_head_run_at: new Date(NOW - freshHeadRunBackoffMs(1)).toISOString(),
  });
  const { data, row } = memData(seed);
  let action: string | null = null;
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", nonDraft(), seed,
    async (_r, _n, a) => {
      action = a;
      return "ok";
    }, "", undefined, () => NOW);
  assertEquals(ret, "applied");
  assertEquals(action, "toggle"); // never a second destructive close
  assertEquals(row().fresh_head_run_attempts, 2);
  assertEquals(row().nwf_closed_at ?? null, null); // toggle is non-destructive: no close intent
});

test("maybeEnsureFreshHeadRun: within the backoff window no nudge fires", async () => {
  const seed = prRow({ fresh_head_run_head: "h1", fresh_head_run_attempts: 2, fresh_head_run_at: new Date(NOW - 1000).toISOString() });
  const { data } = memData(seed);
  let called = false;
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", nonDraft(), seed,
    async () => {
      called = true;
      return "ok";
    }, "", undefined, () => NOW);
  assertEquals(ret, "backoff");
  assertEquals(called, false);
});

test("maybeEnsureFreshHeadRun: escalates (exhausted) only after the bounded retry budget", async () => {
  const seed = prRow({ fresh_head_run_head: "h1", fresh_head_run_attempts: FRESH_HEAD_RUN_MAX_ATTEMPTS, fresh_head_run_at: "2026-01-01T00:00:00Z" });
  const { data } = memData(seed);
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", nonDraft(), seed,
    async () => "ok", "", undefined, () => NOW);
  assertEquals(ret, "exhausted");
});

test("maybeEnsureFreshHeadRun: once a required run exists for the head, no further nudge is attempted", async () => {
  const seed = prRow({ fresh_head_run_head: "h1", fresh_head_run_attempts: 1, fresh_head_run_at: "2026-01-01T00:00:00Z" });
  const { data } = memData(seed);
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting",
    draftState({ isDraft: false, totalChecks: 1 }), seed, async () => "ok", "", undefined, () => NOW);
  assertEquals(ret, "none");
});

test("freshHeadRunRetryGate: a new head resets the budget; backoff grows and is capped", () => {
  const exhausted = { fresh_head_run_head: "old", fresh_head_run_attempts: FRESH_HEAD_RUN_MAX_ATTEMPTS, fresh_head_run_at: null };
  assertEquals(freshHeadRunRetryGate(exhausted, "new", NOW), "fresh");
  assertEquals(freshHeadRunRetryGate(exhausted, "old", NOW), "exhausted");
  assert(freshHeadRunBackoffMs(2) > freshHeadRunBackoffMs(1));
  assertEquals(freshHeadRunBackoffMs(50), 4 * 60_000);
});

// PR #1307 review: exhaustion is deferred until the FINAL attempt's verification window elapses, so a
// concurrent merge-stall-probe can never escalate no-head-run while the last nudge is still in flight.
test("freshHeadRunRetryGate: the final attempt is not exhausted until its verification window elapses", () => {
  const max = FRESH_HEAD_RUN_MAX_ATTEMPTS;
  const justNow = { fresh_head_run_head: "h", fresh_head_run_attempts: max, fresh_head_run_at: new Date(NOW - 1000).toISOString() };
  assertEquals(freshHeadRunRetryGate(justNow, "h", NOW), "backoff");
  const at = NOW - freshHeadRunBackoffMs(max);
  const done = { ...justNow, fresh_head_run_at: new Date(at).toISOString(), fresh_head_run_done_at: new Date(at + 1000).toISOString() };
  assertEquals(freshHeadRunRetryGate(done, "h", NOW), "exhausted");
});

// PR #1307 review: exhaustion is gated on the DURABLY RECORDED completion of the final nudge, not a
// wall-clock estimate — a final toggle still running past the window (worst case > the 4m window)
// keeps the gate in backoff; only a claim whose process died falls back to the crash ceiling.
test("freshHeadRunRetryGate: the final attempt is never exhausted until its nudge has recorded completion", () => {
  const max = FRESH_HEAD_RUN_MAX_ATTEMPTS;
  const at = NOW - freshHeadRunBackoffMs(max) - 75_000; // past the window, the nudge still in flight
  const inFlight = { fresh_head_run_head: "h", fresh_head_run_attempts: max, fresh_head_run_at: new Date(at).toISOString(), fresh_head_run_done_at: null };
  assertEquals(freshHeadRunRetryGate(inFlight, "h", NOW), "backoff");
  // A completion recorded for an EARLIER claim does not count for this one.
  assertEquals(freshHeadRunRetryGate({ ...inFlight, fresh_head_run_done_at: new Date(at - 1).toISOString() }, "h", NOW), "backoff");
  assertEquals(freshHeadRunRetryGate({ ...inFlight, fresh_head_run_done_at: new Date(at + 5000).toISOString() }, "h", NOW), "exhausted");
  // Crash recovery: a claim that never recorded completion is bounded by the stale-claim ceiling.
  assertEquals(freshHeadRunRetryGate(inFlight, "h", at + FRESH_HEAD_RUN_STALE_CLAIM_MS), "exhausted");
});

test("maybeEnsureFreshHeadRun: a finished nudge durably records completion for its own claim (PR #1307 review)", async () => {
  const seed = prRow();
  const { data, row } = memData(seed);
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", nonDraft(), seed, async () => "ok", "", undefined, () => NOW);
  assertEquals(row().fresh_head_run_attempts, 1);
  assert(row().fresh_head_run_done_at != null, "completion recorded");
  // While the nudge is still running, no completion is visible.
  const seed2 = prRow();
  const m2 = memData(seed2);
  let seenDone: unknown = "unset";
  await maybeEnsureFreshHeadRun(m2.data, "o/r", 1, "o/r#1", REOPEN, "waiting", nonDraft(), seed2, async () => {
    seenDone = m2.row().fresh_head_run_done_at ?? null;
    return "ok";
  }, "", undefined, () => NOW);
  assertEquals(seenDone, null);
});

// PR #1307 review: a poll holding a STALE `waiting_merge` snapshot must not start a destructive nudge
// after the stall probe parked the row at `merging` (late head change interleaving).
test("maybeEnsureFreshHeadRun: a stale snapshot whose row was parked at merging performs NO nudge", async () => {
  const stale = prRow({ fresh_head_run_head: "old", fresh_head_run_attempts: FRESH_HEAD_RUN_MAX_ATTEMPTS, fresh_head_run_at: "2026-01-01T00:00:00Z" });
  const { data, row } = memData({ ...stale, status: "merging", fresh_head_run_head: null, fresh_head_run_attempts: 0, fresh_head_run_at: null });
  let called = false;
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", nonDraft(), stale,
    async () => {
      called = true;
      return "ok";
    }, "", undefined, () => NOW);
  assertEquals(called, false);
  assertEquals(ret, "backoff");
  assertEquals(row().nwf_closed_at ?? null, null);
  assertEquals(row().status, "merging");
});

test("maybeEnsureFreshHeadRun: two passes on the same snapshot claim the attempt once", async () => {
  const seed = prRow();
  const { data } = memData(seed);
  let calls = 0;
  const ensure = async () => {
    calls++;
    return "ok" as const;
  };
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", nonDraft(), seed, ensure, "", undefined, () => NOW);
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", nonDraft(), seed, ensure, "", undefined, () => NOW);
  assertEquals(calls, 1);
});

// PR #1307 review: exhaustion must be published while the merge-ready subscription is still live, so
// the whole retry schedule has to fit (with margin) inside the mergeable-wait timer.
test("freshHeadRunBackoffMs: the full retry schedule finishes well inside the mergeable-wait timeout", () => {
  let total = 0;
  // Includes the final attempt's verification window: exhaustion is only reported after it.
  for (let a = 1; a <= FRESH_HEAD_RUN_MAX_ATTEMPTS; a++) total += freshHeadRunBackoffMs(a);
  const window = isoDurationToMs(DEFAULT_MERGEABLE_WAIT_TIMEOUT, DEFAULT_MERGEABLE_WAIT_TIMEOUT);
  assert(total <= window / 2, `retry schedule ${total}ms must be <= half the ${window}ms mergeable wait`);
  // Crash recovery: the schedule up to the final claim plus the stale-claim ceiling also fits.
  const crash = total - freshHeadRunBackoffMs(FRESH_HEAD_RUN_MAX_ATTEMPTS) + FRESH_HEAD_RUN_STALE_CLAIM_MS;
  assert(crash < window, `crash-recovery schedule ${crash}ms must fit the ${window}ms mergeable wait`);
});

// PR #1307 closer-look: the stale-claim ceiling must strictly exceed a live reopen nudge's worst case
// (every bounded gh call timing out, every sleep taken, toggle fallback included), recomputed here
// independently, or a slow live nudge is treated as dead mid reopen-to-toggle.
test("FRESH_HEAD_RUN_STALE_CLAIM_MS exceeds the worst-case duration of a live reopen nudge", () => {
  const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
  const attempts = REOPEN_RETRY_DELAYS_MS.length + 1;
  // baseline count + close + state re-read; reopen+re-read per attempt; run-count polls;
  // toggle: count, --undo, count, body view, body edit; ready attempts.
  const calls = 3 + 2 * attempts + RUN_CHECK_DELAYS_MS.length + 5 + attempts;
  const worst = calls * NUDGE_GH_TIMEOUT_MS + 2 * sum(REOPEN_RETRY_DELAYS_MS) + sum(RUN_CHECK_DELAYS_MS);
  assertEquals(FRESH_HEAD_RUN_NUDGE_WORST_CASE_MS, worst);
  assert(FRESH_HEAD_RUN_STALE_CLAIM_MS > worst, `ceiling ${FRESH_HEAD_RUN_STALE_CLAIM_MS}ms must exceed worst case ${worst}ms`);
  assert(FRESH_HEAD_RUN_STALE_CLAIM_MS > 10 * 60_000, "regression: the old 10-minute ceiling was below the worst case");
});

// Test-state isolation guard: the first test leaks an in-flight nudge (never resolves) and a bumped
// generation; the second asserts it sees pristine state. It FAILS if beforeEach stops resetting.
// PR #1307 review: the claim can succeed while the run was cancelled during an earlier await (base row
// still `waiting_merge`, tracking VIEW `abandoned`); the nudge must revalidate and do nothing.
test("maybeEnsureFreshHeadRun: hands the nudge a stillWanted check that sees a cancel landed after the claim", async () => {
  const { data, row } = memData(prRow());
  let wanted: boolean | null = null;
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY, "draft", draftState(), prRow(),
    async (_r, _n, _a, deps) => {
      Object.assign(row(), { derived_status: "abandoned" }); // cancel lands mid-pass
      wanted = deps?.stillWanted ? await deps.stillWanted() : null;
      return "failed";
    }, "", undefined, undefined, async () => false);
  assertEquals(wanted, false);
});

test("maybeEnsureFreshHeadRun: a live run's stillWanted check passes", async () => {
  const { data } = memData(prRow());
  let wanted: boolean | null = null;
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY, "draft", draftState(), prRow(),
    async (_r, _n, _a, deps) => {
      wanted = deps?.stillWanted ? await deps.stillWanted() : null;
      return "ok";
    }, "", undefined, undefined, async () => false);
  assertEquals(wanted, true);
});

test("state isolation (1/2): leak an in-flight nudge on purpose", async () => {
  const { data } = memData(prRow());
  void maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", nonDraft(), prRow(), () => new Promise(() => {}));
  await Promise.resolve();
  await Promise.resolve();
  assert(nwfCloseNudgesInFlight.has("o/r#1"));
});

test("state isolation (2/2): no close-nudge state leaks between tests", () => {
  assertEquals(nwfCloseNudgesInFlight.size, 0);
  assertEquals(beginNwfCloseObservation("o/r#1"), 0); // generation reset, observation trusted
});

// PR #1307 review: the exhausted retry budget is reset only AFTER a successful escalation handoff.
function escalationData(seed: PullRequest, status: string) {
  const mem = memData(seed);
  let rowStatus = status;
  const db = {
    async exec(_sql: string, params: unknown[]) {
      const [next, , , prev] = params;
      if (rowStatus !== prev) return { changed: 0 };
      rowStatus = String(next);
      return { changed: 1 };
    },
  };
  const data = { table: mem.data.table, open: () => db } as unknown as DataLayer;
  return { data, row: mem.row, status: () => rowStatus };
}
const exhaustedSeed = () =>
  prRow({ fresh_head_run_head: "h1", fresh_head_run_attempts: FRESH_HEAD_RUN_MAX_ATTEMPTS, fresh_head_run_at: "2026-01-01T00:00:00Z" });
const MSG = { name: "merge-ready", correlationKey: "o/r#1", variables: { mergeState: "no-head-run" } };

test("escalateThenResetFreshHeadRun: a failed publish keeps the exhausted budget (next pass re-escalates)", async () => {
  const f = escalationData(exhaustedSeed(), "waiting_merge");
  const engine = { publishMessage: async () => { throw new Error("engine down"); } } as unknown as EngineClient;
  await escalateThenResetFreshHeadRun(f.data, engine, "o/r#1", true, MSG).catch(() => {});
  assertEquals(f.row().fresh_head_run_attempts, FRESH_HEAD_RUN_MAX_ATTEMPTS);
  assertEquals(f.status(), "waiting_merge");
});

test("escalateThenResetFreshHeadRun: a lost compare-and-set keeps the exhausted budget", async () => {
  const f = escalationData(exhaustedSeed(), "merged");
  let published = false;
  const engine = { publishMessage: async () => { published = true; } } as unknown as EngineClient;
  assertEquals(await escalateThenResetFreshHeadRun(f.data, engine, "o/r#1", true, MSG), false);
  assertEquals(published, false);
  assertEquals(f.row().fresh_head_run_attempts, FRESH_HEAD_RUN_MAX_ATTEMPTS);
});

test("escalateThenResetFreshHeadRun: a successful handoff resets the budget", async () => {
  const f = escalationData(exhaustedSeed(), "waiting_merge");
  const engine = { publishMessage: async () => {} } as unknown as EngineClient;
  assertEquals(await escalateThenResetFreshHeadRun(f.data, engine, "o/r#1", true, MSG), true);
  assertEquals(f.row().fresh_head_run_attempts, 0);
  assertEquals(f.status(), "merging");
});

// PR #1307 review: a publish after `wait-mergeable-timeout` fired is silently dropped (the token is in
// the stall-probe loop), stranding the row at unscanned `merging` with its budget cleared. The
// handoff must confirm the subscription first and otherwise defer to merge-stall-probe.
test("escalateThenResetFreshHeadRun: subscription NOT live → no flip, no publish, budget kept", async () => {
  const f = escalationData(exhaustedSeed(), "waiting_merge");
  let published = false;
  const engine = {
    publishMessage: async () => { published = true; },
    searchElementInstances: async () => [],
  } as unknown as EngineClient;
  assertEquals(await escalateThenResetFreshHeadRun(f.data, engine, "o/r#1", true, MSG, "42"), false);
  assertEquals(published, false);
  assertEquals(f.status(), "waiting_merge");
  assertEquals(f.row().fresh_head_run_attempts, FRESH_HEAD_RUN_MAX_ATTEMPTS);
});

// PR #1307 review: an UNKNOWN subscription (lookup failed → null) must defer too — only a positive
// confirmation hands off, since a publish into a withdrawn subscription is silently dropped.
test("escalateThenResetFreshHeadRun: subscription lookup FAILS → no flip, no publish, budget kept", async () => {
  const f = escalationData(exhaustedSeed(), "waiting_merge");
  let published = false;
  const engine = {
    publishMessage: async () => { published = true; },
    searchElementInstances: async () => { throw new Error("engine read failed"); },
  } as unknown as EngineClient;
  assertEquals(await escalateThenResetFreshHeadRun(f.data, engine, "o/r#1", true, MSG, "42"), false);
  assertEquals(published, false);
  assertEquals(f.status(), "waiting_merge");
  assertEquals(f.row().fresh_head_run_attempts, FRESH_HEAD_RUN_MAX_ATTEMPTS);
});

test("escalateThenResetFreshHeadRun: subscription live → publishes and resets", async () => {
  const f = escalationData(exhaustedSeed(), "waiting_merge");
  let filter: unknown = null;
  const engine = {
    publishMessage: async () => {},
    searchElementInstances: async (q: unknown) => { filter = q; return [{}]; },
  } as unknown as EngineClient;
  assertEquals(await escalateThenResetFreshHeadRun(f.data, engine, "o/r#1", true, MSG, "42"), true);
  assertEquals(filter, { processInstanceKey: "42", elementId: "gw-merge-wait", state: "ACTIVE" });
  assertEquals(f.row().fresh_head_run_attempts, 0);
  assertEquals(f.status(), "merging");
});

// PR #1307 review: on engine-wasm 0.22 the waiting token is ACTIVE on the `gw-merge-wait` event-based
// gateway, not the `wait-mergeable` catch — both must count as a live subscription.
for (const live of ["gw-merge-wait", "wait-mergeable"]) {
  test(`mergeReadySubscription: a token ACTIVE only on ${live} is a live subscription`, async () => {
    const engine = {
      searchElementInstances: async (q: { elementId: string }) => (q.elementId === live ? [{}] : []),
    };
    assertEquals(await mergeReadySubscription(engine as never, "42"), true);
  });
}

test("a cancelled run PR is never reopened (healNwfClosedPr, PR #1307 review)", async () => {
  for (const seed of [{ status: "abandoned" }, { derived_status: "abandoned" }, { status: "cancelled" }, { derived_status: "cancelled" }, { status: "failed" }, { status: "merged" }]) {
    const { data, row } = memData(prRow({ nwf_closed_at: "2026-12-14T09:37:52Z", ...seed }));
    let reopened = false;
    const r = await healNwfClosedPr(data, "o/r#1", "o/r", 1, async () => {
      reopened = true;
      return true;
    }, CLOSED_LIVE);
    assertEquals(r, "run-terminal");
    assertEquals(reopened, false);
    assertEquals(row().nwf_closed_at, null);
  }
});

test("healNwfClosedPr: the reopen gets an ownership check that flips once the run is cancelled (PR #1307 review)", async () => {
  const { data, row } = memData(prRow({ nwf_closed_at: "2026-12-14T09:37:52Z" }));
  let before: boolean | undefined;
  let after: boolean | undefined;
  const r = await healNwfClosedPr(data, "o/r#1", "o/r", 1, async (_r, _n, deps) => {
    before = await deps?.stillWanted?.();
    Object.assign(row(), { status: "cancelled" }); // cancel lands during the reopen's backoff
    after = await deps?.stillWanted?.();
    return false;
  }, CLOSED_LIVE);
  assertEquals([before, after, r], [true, false, "run-terminal"]);
  assertEquals(row().nwf_closed_at, null);
});

test("a merged PR is classified as merged (healNwfClosedPr, PR #1307 review)", async () => {
  const { data, row } = memData(prRow({ nwf_closed_at: "2026-12-14T09:37:52Z" }));
  let reopened = false;
  const r = await healNwfClosedPr(data, "o/r#1", "o/r", 1, async () => {
    reopened = true;
    return true;
  }, { readLiveness: async () => "merged" });
  assertEquals(r, "merged");
  assertEquals(reopened, false);
  assertEquals(row().nwf_closed_at, null);
});

test("healNwfClosedPr: a merge landing during a failed reopen wins over still-closed (PR #1307 review)", async () => {
  const { data } = memData(prRow({ nwf_closed_at: "2026-12-14T09:37:52Z" }));
  const reads: Array<"closed" | "merged"> = ["closed", "merged"];
  const r = await healNwfClosedPr(data, "o/r#1", "o/r", 1, async () => false, {
    readLiveness: async () => reads.shift() ?? "merged",
  });
  assertEquals(r, "merged");
});

test("healNwfClosedPr: a hung liveness probe is bounded and read as unknown (PR #1307 review)", async () => {
  const { data } = memData(prRow({ nwf_closed_at: "2026-12-14T09:37:52Z" }));
  let reopened = 0;
  const r = await healNwfClosedPr(data, "o/r#1", "o/r", 1, async () => {
    reopened++;
    return true;
  }, { readLiveness: () => new Promise(() => {}), probeTimeoutMs: 20 });
  assertEquals(r, "reopened");
  assertEquals(reopened, 1);
});

// Issue #1140 / PR #1314 review: the `"ready"` self-heal UN-DRAFTS the PR, so it must honour a human
// draft hold on its own — not rely on every caller having checked first. Fails closed on `null`.
for (const hold of [true, null] as const) {
  test(`maybeEnsureFreshHeadRun: a human draft hold (${hold}) refuses the un-drafting self-heal`, async () => {
    const { data, row } = memData(prRow());
    let attempted = false;
    const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY, "draft", draftState(), prRow(), async () => {
      attempted = true;
      return "ok";
    }, "", undefined, undefined, async () => hold);
    assertEquals(ret, "none");
    assertEquals(attempted, false, "the held draft is never marked ready");
    assertEquals(row().fresh_head_run_head, null);
  });
}

test("maybeEnsureFreshHeadRun: a draft with no human hold still self-heals", async () => {
  const { data } = memData(prRow());
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY, "draft", draftState(), prRow(), async () => "ok", "", undefined, undefined, async () => false);
  assertEquals(ret, "applied");
});

test("maybeEnsureFreshHeadRun: a non-draft reopen never consults the draft hold", async () => {
  const { data } = memData(prRow());
  let read = false;
  const REOPEN = parseMergeProtocol({ freshHeadRun: "reopen", land: { method: "gh-merge" } });
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }), prRow(), async () => "ok", "", async () => null, undefined, async () => {
    read = true;
    return true;
  });
  assertEquals(ret, "applied");
  assertEquals(read, false);
});

test("healNwfClosedPr: a cancel landing while the liveness probe is pending never reopens (PR #1307 review)", async () => {
  const { data, row } = memData(prRow({ nwf_closed_at: "2026-12-14T09:37:52Z" }));
  let reopened = false;
  const r = await healNwfClosedPr(data, "o/r#1", "o/r", 1, async () => {
    reopened = true;
    return true;
  }, {
    readLiveness: async () => {
      row().status = "abandoned"; // the operator cancels the owning run mid-probe
      return "closed" as const;
    },
  });
  assertEquals(r, "run-terminal");
  assertEquals(reopened, false);
  assertEquals(row().nwf_closed_at, null);
});

test("healNwfClosedPr: an unreadable tracking view propagates and never reopens (PR #1307 review)", async () => {
  const { data: base, row } = memData(prRow({ nwf_closed_at: "2026-12-14T09:37:52Z" }));
  const failing = { get: async () => { throw new Error("view unavailable"); }, update: async () => undefined };
  const data = {
    ...base,
    table: (name: string) => (name === "pull_requests" ? base.table("pull_requests") : failing),
  } as unknown as DataLayer;
  let reopened = false;
  await assertRejects(
    () =>
      healNwfClosedPr(data, "o/r#1", "o/r", 1, async () => {
        reopened = true;
        return true;
      }, CLOSED_LIVE),
    Error,
    "view unavailable",
  );
  assertEquals(reopened, false);
  assertEquals(row().nwf_closed_at, "2026-12-14T09:37:52Z"); // marker kept: the next pass retries
});

// PR #1307 review: a concurrent healer reopened the PR and cleared (or a newer nudge replaced) the
// marker during our backoff; a human then closed it. The delayed retry must NOT reopen it.
for (const [label, next, expected] of [
  ["cleared", null, "not-ours"],
  ["replaced", "2026-12-14T10:00:00Z", "superseded"],
] as const) {
  test(`healNwfClosedPr: a marker ${label} during reopen backoff stops the retry (ownership lost)`, async () => {
    const { data, row } = memData(prRow({ nwf_closed_at: "2026-12-14T09:37:52Z" }));
    let attempts = 0;
    const r = await healNwfClosedPr(data, "o/r#1", "o/r", 1, async (_repo, _n, deps) => {
      if (!(await deps?.stillWanted?.())) return false;
      attempts++;
      row().nwf_closed_at = next; // first attempt fails; meanwhile another healer takes over
      if (!(await deps?.stillWanted?.())) return false; // the retry after backoff
      attempts++;
      return true;
    }, CLOSED_LIVE);
    assertEquals(r, expected);
    assertEquals(attempts, 1);
    assertEquals(row().nwf_closed_at, next);
  });
}
