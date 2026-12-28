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
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import type { PrState } from "./github.ts";
import { execReopenMarkerSql } from "../test/reopenMarkerSql.ts";
import { parseMergeProtocol } from "./mergeProtocol.ts";
import { hasPendingToggle, maybeEnsureFreshHeadRun, PROMOTION_RUN_GRACE_MS, promotedMarker, readNudgeMarker, runWaitingRemedies, togglePendingMarker } from "./mergeStage.ts";
import { type PullRequest } from "./prSubmit.ts";

const READY = parseMergeProtocol({ freshHeadRun: "ready", land: { method: "gh-merge" } });

function memData(seed: PullRequest): { data: DataLayer; row: () => PullRequest; supersessions: () => number } {
  let supersessions = 0;
  const rows: PullRequest[] = [{ ...seed }];
  const table = {
    async update(id: string, patch: Partial<PullRequest>) {
      const r = rows.find((x) => x.pr_key === id);
      if (r) Object.assign(r, patch);
    },
  };
  const open = () => ({
    // No stale terminal claim (PR #1791 review): close-attempt reads find nothing.
    query: async () => [],
    exec: async (sql: string, params: unknown[]) => {
      // A completed nudge's supersession of older close attempts (PR #1791 review).
      if (sql.startsWith(`INSERT INTO "pr_close_attempts"`)) supersessions++;
      return execReopenMarkerSql(rows, sql, params) ?? { changed: 0 };
    },
  });
  // No close intent (issue #1782): `pr_close_intents` reads find nothing.
  const data = { table: (name: string) => (name === "pr_close_intents" ? { get: async () => null } : table), open } as unknown as DataLayer;
  return { data, row: () => rows[0], supersessions: () => supersessions };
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
    async () => true,
    async () => false, // no human draft hold
  );
  assertEquals(ret, true); // caller re-polls
  assertEquals(row().fresh_head_run_head, "h1"); // one-shot de-dupe recorded
});

test("maybeEnsureFreshHeadRun: FAILED self-heal returns false so the draft branch escalates", async () => {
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
    async () => false, // ensureFreshHeadRun could not perform the action (e.g. permission)
    async () => false, // no human draft hold
  );
  assertEquals(ret, false); // caller falls through to the actionable escalation
  assertEquals(row().fresh_head_run_head, null); // not recorded → not a wasted one-shot
});

test("maybeEnsureFreshHeadRun: a throwing self-heal is caught and returns false", async () => {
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
    async () => false, // no human draft hold
  );
  assertEquals(ret, false);
  assertEquals(row().fresh_head_run_head, null);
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
      return true;
    },
    async () => false, // no human draft hold
  );
  assertEquals(ret, false);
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
      return true;
    },
    async () => false, // no human draft hold
  );
  assertEquals(ret, true); // the close/reopen CI-start fired (not suppressed)
  assertEquals(action, "reopen");
  assertEquals(row().fresh_head_run_head, "h1"); // the self-heal's own one-shot de-dupe, recorded now
});

// Issue #1140 / PR #1314 review: the `"ready"` self-heal UN-DRAFTS the PR, so it must honour a human
// draft hold on its own — not rely on every caller having checked first. Fails closed on `null`.
for (const hold of [true, null] as const) {
  test(`maybeEnsureFreshHeadRun: a human draft hold (${hold}) refuses the un-drafting self-heal`, async () => {
    const { data, row } = memData(prRow());
    let attempted = false;
    const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY, "draft", draftState(), prRow(), async () => {
      attempted = true;
      return true;
    }, async () => hold);
    assertEquals(ret, false);
    assertEquals(attempted, false, "the held draft is never marked ready");
    assertEquals(row().fresh_head_run_head, null);
  });
}

test("maybeEnsureFreshHeadRun: a draft with no human hold still self-heals", async () => {
  const { data } = memData(prRow());
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY, "draft", draftState(), prRow(), async () => true, async () => false);
  assertEquals(ret, true);
});

test("maybeEnsureFreshHeadRun: a non-draft reopen never consults the draft hold", async () => {
  const { data } = memData(prRow());
  let read = false;
  const REOPEN = parseMergeProtocol({ freshHeadRun: "reopen", land: { method: "gh-merge" } });
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }), prRow(), async () => true, async () => {
    read = true;
    return true;
  });
  assertEquals(ret, true);
  assertEquals(read, false);
});

// Issue #1478: required checks ABSENT on the head of a NON-draft PR (a repo whose CI skips
// `synchronize`, so review pushes onto an already-ready PR never ran CI). The poller must produce a
// head run by toggling draft → ready, once per head, and fall back to close+reopen if it can't.
const READY_OR_REOPEN = parseMergeProtocol({
  freshHeadRun: "ready-or-reopen",
  land: { method: "mergify-queue" },
  requiredChecks: [{ name: "build", acceptedConclusions: ["success"] }],
});
/** Draft transitions on the timeline: 2 before the app's convert, 3 after it. */
const COUNT = async (): Promise<number> => 3;
const absentOnReadyHead = (): PrState =>
  draftState({ isDraft: false, mergeStateStatus: "BLOCKED", totalChecks: 2, presentCheckNames: ["CodeQL", "Mergify Merge Queue"] });

test("maybeEnsureFreshHeadRun: required checks absent on a non-draft head → draft toggle, once per head", async () => {
  const { data, row } = memData(prRow());
  const actions: string[] = [];
  const ensure = async (_r: string, _n: number | string, act: string) => {
    actions.push(act);
    return true;
  };
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), prRow(), ensure, async () => false, COUNT);
  assertEquals(ret, true);
  assertEquals(actions, ["toggle"]);
  assertEquals(row().fresh_head_run_head, "h1");
  // Next pass, same head: checks still absent, but the nudge already fired → wait (no repeat).
  const again = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), row(), ensure, async () => false, COUNT);
  assertEquals(again, false);
  assertEquals(actions, ["toggle"]);
});

test("maybeEnsureFreshHeadRun: a refused draft toggle falls back to close+reopen", async () => {
  const { data, row } = memData(prRow());
  const actions: string[] = [];
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), prRow(), async (_r, _n, act) => {
    actions.push(act);
    return act === "reopen";
  }, async () => false, COUNT);
  assertEquals(ret, true);
  assertEquals(actions, ["toggle", "reopen"]);
  assertEquals(row().fresh_head_run_head, "h1");
});

test("maybeEnsureFreshHeadRun: a ready-only protocol does not fall back to reopen", async () => {
  const { data, row } = memData(prRow());
  const actions: string[] = [];
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY, "waiting", draftState({ isDraft: false, totalChecks: 0 }), prRow(), async (_r, _n, act) => {
    actions.push(act);
    return false;
  }, async () => false, COUNT);
  assertEquals(ret, false);
  assertEquals(actions, ["toggle"]);
  assertEquals(row().fresh_head_run_head, null);
});

test("maybeEnsureFreshHeadRun: a ready-or-reopen toggle held after a gh failure never reopens and keeps the pending marker", async () => {
  const { data, row } = memData(prRow());
  const actions: string[] = [];
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), prRow(), async (_r, _n, act) => {
    actions.push(act);
    // What ensureFreshHeadRun now returns when `pr ready --undo` errors and the draft state is unknown.
    return act === "toggle" ? "held" : true;
  }, async () => false, COUNT);
  assertEquals(ret, false);
  assertEquals(actions, ["toggle"]);
  assert(row().fresh_head_run_head !== "h1", "a held toggle must not record the head as a success");
  assertEquals(row().fresh_head_run_head, togglePendingMarker("h1", 3));
});

// PR #1480 review: a toggle that converted the PR to draft but could not mark it ready again
// ("stranded") must NOT fall back to reopen (that would record success on a still-draft PR), and the
// app-owned restore intent must be persisted so a LATER pass (or a restarted poller) marks it ready
// again — bypassing the human-hold read, which would otherwise misread our own convert as a hold.
test("maybeEnsureFreshHeadRun: a stranded toggle persists restore intent and does not reopen", async () => {
  const { data, row } = memData(prRow());
  const actions: string[] = [];
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), prRow(), async (_r, _n, act, onConverted) => {
    actions.push(act);
    assertEquals(row().fresh_head_run_head, togglePendingMarker("h1", 3)); // intent persisted BEFORE converting
    await onConverted?.();
    return act === "toggle" ? "stranded" : true;
  }, async () => false, COUNT);
  assertEquals(ret, false);
  assertEquals(actions, ["toggle"]);
  assertEquals(row().fresh_head_run_head, togglePendingMarker("h1", 3, true));
});

test("maybeEnsureFreshHeadRun: a pending toggle on a now-draft PR is restored next pass despite the hold read", async () => {
  const pending = { ...prRow(), fresh_head_run_head: togglePendingMarker("h1", 2, true) };
  const { data, row } = memData(pending);
  const actions: string[] = [];
  let holdRead = false;
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "draft", draftState({ isDraft: true }), pending, async (_r, _n, act) => {
    actions.push(act);
    return true;
  }, async () => {
    holdRead = true;
    return true;
  }, COUNT);
  assertEquals(ret, true);
  assertEquals(actions, ["ready"]);
  assertEquals(holdRead, false);
  assertEquals(row().fresh_head_run_head, "h1");
});

test("maybeEnsureFreshHeadRun: a pending toggle whose restore fails again stays pending", async () => {
  const pending = { ...prRow(), fresh_head_run_head: togglePendingMarker("h1", 2, true) };
  const { data, row } = memData(pending);
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "draft", draftState({ isDraft: true }), pending, async () => false, async () => true, COUNT);
  assertEquals(ret, false);
  assertEquals(row().fresh_head_run_head, togglePendingMarker("h1", 2, true));
});

test("maybeEnsureFreshHeadRun: a pending toggle on a PR already ready is settled without acting", async () => {
  const pending = { ...prRow(), fresh_head_run_head: togglePendingMarker("h1", 2, true) };
  const { data, row } = memData(pending);
  const actions: string[] = [];
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), pending, async (_r, _n, act) => {
    actions.push(act);
    return true;
  }, async () => false, COUNT);
  assertEquals(ret, false);
  assertEquals(actions, []);
  assertEquals(row().fresh_head_run_head, "h1");
});

test("maybeEnsureFreshHeadRun: a pending toggle for an OLD head never un-drafts the new head", async () => {
  const pending = { ...prRow(), fresh_head_run_head: togglePendingMarker("h0", 2) };
  const { data } = memData(pending);
  const actions: string[] = [];
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "draft", draftState({ isDraft: true }), pending, async (_r, _n, act) => {
    actions.push(act);
    return true;
  }, async () => true, COUNT);
  assertEquals(actions, []);
});

// Issue #1594: a push between the app's convert and its mark-ready changes the head; a CONFIRMED convert
// for the old head still proves ownership when the (head-independent) count is exactly before+1.
test("maybeEnsureFreshHeadRun: a confirmed toggle for an old head is restored across a head change", async () => {
  const pending = { ...prRow(), fresh_head_run_head: togglePendingMarker("h0", 2, true) };
  const { data, row } = memData(pending);
  const actions: string[] = [];
  let holdRead = false;
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "draft", draftState({ isDraft: true, headRefOid: "h1" }), pending, async (_r, _n, act) => {
    actions.push(act);
    return true;
  }, async () => {
    holdRead = true;
    return true;
  }, COUNT);
  assertEquals(ret, true);
  assertEquals(actions, ["ready"]);
  assertEquals(holdRead, false);
  // The OLD head is recorded, so the fresh-head-run step re-evaluates for h1 on the next pass.
  assertEquals(row().fresh_head_run_head, "h0");
  const next = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), row(), async (_r, _n, act) => {
    actions.push(act);
    return true;
  }, async () => false, COUNT);
  assertEquals(next, true);
  assertEquals(actions, ["ready", "toggle"]);
  assertEquals(row().fresh_head_run_head, "h1");
});

test("maybeEnsureFreshHeadRun: a confirmed toggle for an old head with count > before+1 stays held", async () => {
  const marker = togglePendingMarker("h0", 2, true);
  const pending = { ...prRow(), fresh_head_run_head: marker };
  const { data, row } = memData(pending);
  const actions: string[] = [];
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "draft", draftState({ isDraft: true, headRefOid: "h1" }), pending, async (_r, _n, act) => {
    actions.push(act);
    return true;
  }, async () => true, async () => 4);
  assertEquals(ret, false);
  assertEquals(actions, []);
  assertEquals(row().fresh_head_run_head, marker);
});

// PR #1480 review: the pending-restore bypass is bound to the app's OWN convert. A person converting the
// same head back to draft after our toggle (count moved past before+1), a stale count, or a legacy marker
// with no snapshot must fall through to the hold-aware path and never mark the PR ready.
for (const [label, marker, count] of [
  ["an intervening human convert", togglePendingMarker("h1", 2, true), 5],
  ["an unreadable transition count", togglePendingMarker("h1", 2, true), null],
  // Interrupted after persisting the intent but before (or around) the convert: a person's convert of the
  // same head yields exactly before+1 too, so an unconfirmed intent can never prove ownership.
  ["an intent-only marker (interrupted before the convert)", togglePendingMarker("h1", 2), 3],
  ["a marker without a snapshot", "toggle-pending:h1", 3],
  ["a malformed snapshot", "toggle-pending:h1@x", 3],
] as const) {
  test(`maybeEnsureFreshHeadRun: a pending toggle with ${label} honours the human hold`, async () => {
    const pending = { ...prRow(), fresh_head_run_head: marker };
    const { data, row } = memData(pending);
    const actions: string[] = [];
    const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "draft", draftState({ isDraft: true }), pending, async (_r, _n, act) => {
      actions.push(act);
      return true;
    }, async () => true, async () => count);
    assertEquals(ret, false);
    assertEquals(actions, []);
    assertEquals(row().fresh_head_run_head, marker);
  });
}

test("maybeEnsureFreshHeadRun: an unreadable transition count skips the toggle (falls back to reopen)", async () => {
  const { data, row } = memData(prRow());
  const actions: string[] = [];
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), prRow(), async (_r, _n, act) => {
    actions.push(act);
    return true;
  }, async () => false, async () => null);
  assertEquals(ret, true);
  assertEquals(actions, ["reopen"]);
  assertEquals(row().fresh_head_run_head, "h1");
});

// PR #1480 review: a restart after the intent is persisted but BEFORE the convert leaves a ready PR whose
// nudge never happened. The untouched transition count proves it: the intent is dropped and the toggle
// retried, never settled as done.
test("maybeEnsureFreshHeadRun: an intent-only marker with an untouched count retries the toggle", async () => {
  const pending = { ...prRow(), fresh_head_run_head: togglePendingMarker("h1", 3) };
  const { data, row } = memData(pending);
  const actions: string[] = [];
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), pending, async (_r, _n, act) => {
    actions.push(act);
    return true;
  }, async () => false, COUNT);
  assertEquals(ret, true);
  assertEquals(actions, ["toggle"]);
  assertEquals(row().fresh_head_run_head, "h1");
});

test("maybeEnsureFreshHeadRun: an intent-only marker on a ready PR whose count moved is settled", async () => {
  const pending = { ...prRow(), fresh_head_run_head: togglePendingMarker("h1", 1) };
  const { data, row } = memData(pending);
  const actions: string[] = [];
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), pending, async (_r, _n, act) => {
    actions.push(act);
    return true;
  }, async () => false, COUNT);
  assertEquals(ret, false);
  assertEquals(actions, []);
  assertEquals(row().fresh_head_run_head, "h1");
});

test("maybeEnsureFreshHeadRun: an intent-only marker on a ready PR with an unreadable count stays pending", async () => {
  const pending = { ...prRow(), fresh_head_run_head: togglePendingMarker("h1", 3) };
  const { data, row } = memData(pending);
  const actions: string[] = [];
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), pending, async (_r, _n, act) => {
    actions.push(act);
    return true;
  }, async () => false, async () => null);
  assertEquals(ret, false);
  assertEquals(actions, []);
  assertEquals(row().fresh_head_run_head, togglePendingMarker("h1", 3));
});

// PR #1480 review: `gh pr ready --undo` exits 0 on an already-draft PR, so a person's convert landing
// between the poller's snapshot and the toggle must never be adopted: a "held" toggle neither records
// ownership, nor falls back to reopen, nor keeps the restore intent.
test("maybeEnsureFreshHeadRun: a toggle that finds a person's draft (held) leaves it alone", async () => {
  const { data, row } = memData(prRow());
  const actions: string[] = [];
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), prRow(), async (_r, _n, act) => {
    actions.push(act);
    return act === "toggle" ? "held" : true;
  }, async () => false, COUNT);
  assertEquals(ret, false);
  assertEquals(actions, ["toggle"]);
  assertEquals(row().fresh_head_run_head, togglePendingMarker("h1", 3)); // closer-look fix: intent kept, never success
});

test("maybeEnsureFreshHeadRun: the toggle's convert proof requires exactly one new transition", async () => {
  const counts = [3, 5]; // snapshot 3; after the "convert" an unrelated human convert+ready pushed it to 5
  const { data } = memData(prRow());
  let verified: boolean | undefined;
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), prRow(), async (_r, _n, act, _on, verify) => {
    if (act === "toggle") verified = await verify?.();
    return act === "toggle" ? (verified ? true : "held") : true;
  }, async () => false, async () => counts.shift() ?? null);
  assertEquals(verified, false);
});

// Issue #1478 / PR #1480 review: with required checks MISSING on the head, a failing head-current
// review request must not starve the CI nudge — the self-heal runs first, its de-dupe is persisted,
// and the review-ask failure is contained (in either order of failure).
test("runWaitingRemedies: a failing review request still runs and persists the CI nudge (required checks missing)", async () => {
  const REOPEN = parseMergeProtocol({ freshHeadRun: "reopen", land: { method: "gh-merge" } });
  const { data, row } = memData(prRow());
  const order: string[] = [];
  await runWaitingRemedies("o/r#1", {
    nudgeCi: () => {
      order.push("nudge");
      return maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", draftState({ isDraft: false, totalChecks: 0 }), prRow(), async () => true, async () => false);
    },
    askReview: async () => {
      order.push("review");
      throw new Error("requested_reviewers 422");
    },
  });
  assertEquals(order, ["nudge", "review"]);
  assertEquals(row().fresh_head_run_head, "h1");
});

test("runWaitingRemedies: a throwing CI nudge does not skip the review ask", async () => {
  const order: string[] = [];
  await runWaitingRemedies("o/r#1", {
    nudgeCi: async () => {
      order.push("nudge");
      throw new Error("gh down");
    },
    askReview: async () => {
      order.push("review");
      return "requested";
    },
  });
  assertEquals(order, ["nudge", "review"]);
});

// PR #1673 review: a refused toggle whose reopen fallback was VETOED (a resubmission replaced the owner
// before onClosing) must not let the toggle cleanup overwrite the replacement's recovery marker.
test("maybeEnsureFreshHeadRun: a vetoed reopen fallback never overwrites the replacement's marker", async () => {
  const seed = prRow({ process_key: "old" });
  const { data, row } = memData(seed);
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), seed, async (_r, _n, act, _c, _v, onClosing) => {
    if (act === "toggle") return false;
    Object.assign(row(), { process_key: "new", fresh_head_run_head: "theirs" });
    await onClosing?.();
    return true;
  }, async () => false, COUNT);
  assertEquals(ret, false);
  assertEquals([row().process_key, row().fresh_head_run_head], ["new", "theirs"]);
});

test("hasPendingToggle: the draft path reconciles an app toggle recorded on an older head (#1594)", () => {
  assertEquals(hasPendingToggle(READY_OR_REOPEN, togglePendingMarker("h0", 2, true)), true);
  assertEquals(hasPendingToggle(READY_OR_REOPEN, togglePendingMarker("h1", 2)), true);
  assertEquals(hasPendingToggle(READY_OR_REOPEN, "h1"), false);
  assertEquals(hasPendingToggle(READY_OR_REOPEN, null), false);
  assertEquals(hasPendingToggle(null, togglePendingMarker("h0", 2, true)), false);
});

// PR #1673 review: a run CANCELLED after the poller's terminal-owner check but before `onClosing` keeps
// its `process_key`, so the closing marker write must also require a LIVE owner — else a cancelled run
// closes a PR that no live job can reopen or escalate.
test("maybeEnsureFreshHeadRun: a run cancelled before onClosing never closes the PR", async () => {
  const seed = prRow({ process_key: "old" });
  const { data, row } = memData(seed);
  let closed = false;
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, "waiting", absentOnReadyHead(), seed, async (_r, _n, act, _c, _v, onClosing) => {
    if (act === "toggle") return false;
    Object.assign(row(), { derived_status: "abandoned" });
    await onClosing?.();
    closed = true;
    return true;
  }, async () => false, COUNT);
  assertEquals([ret, closed], [false, false]);
  assertEquals(row().fresh_head_run_head ?? null, null);
});

// PR #1673 review: with no head SHA there is no recovery marker to persist, so the reopen's close is
// vetoed (onClosing throws before `gh pr close`) — never an unmarked close a replacement could abandon.
test("maybeEnsureFreshHeadRun: a reopen with no head SHA vetoes the close", async () => {
  const REOPEN = parseMergeProtocol({ freshHeadRun: "reopen", land: { method: "gh-merge" } });
  const { data } = memData(prRow());
  let closed = false;
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", draftState({ isDraft: false, headRefOid: null }), prRow(), async (_r, _n, _a, _c, _v, onClosing) => {
    if (onClosing) await onClosing();
    closed = true;
    return "closed";
  }, async () => false);
  assertEquals(ret, false);
  assertEquals(closed, false, "the close never ran");
});

// PR #1791 review: every recovered toggle completion supersedes older close attempts before recording its
// head, so an expired attempt's delayed confirmation cannot recreate an intent that overwrites this head.
for (const [name, marker, state, draftOk] of [
  ["an intent-only marker whose count moved", togglePendingMarker("h1", 1), "ready", false],
  ["a converted marker on a ready PR", togglePendingMarker("h1", 2, true), "ready", false],
  ["a restored own convert", togglePendingMarker("h1", 2, true), "draft", true],
] as const) {
  test(`maybeEnsureFreshHeadRun: ${name} supersedes older close attempts`, async () => {
    const pending = { ...prRow(), fresh_head_run_head: marker };
    const { data, row, supersessions } = memData(pending);
    const st = state === "ready" ? absentOnReadyHead() : draftState({ isDraft: true });
    await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", READY_OR_REOPEN, state === "ready" ? "waiting" : "draft", st, pending, async () => true, async () => draftOk, COUNT);
    assertEquals(row().fresh_head_run_head, "h1");
    assertEquals(supersessions(), 1);
  });
}

test("issue #2051: a fenced toggle never starts CI on a head pushed after the review check", async () => {
  const st = draftState({ isDraft: false, mergeStateStatus: "BLOCKED" });
  const run = async (current: boolean[]) => {
    const { data, row } = memData(prRow({ fresh_head_run_head: "h0" }));
    const markers: unknown[] = [];
    let mutated = 0;
    const ok = await maybeEnsureFreshHeadRun(
      data, "o/r", 1, "o/r#1", READY, "waiting", st, prRow({ fresh_head_run_head: "h0" }),
      async (_r, _n, _a, _c, _v, _cl, _o, _cd, beforeMutate) => {
        markers.push(row().fresh_head_run_head);
        if (beforeMutate && !(await beforeMutate())) return false;
        mutated++;
        return true;
      },
      async () => false,
      async () => 0,
      async () => false,
      async () => true,
      async () => current.shift() ?? false,
    );
    return { ok, mutated, markers, marker: row().fresh_head_run_head };
  };
  assertEquals(await run([true, true]), { ok: true, mutated: 1, markers: [togglePendingMarker("h1", 0)], marker: "h1" });
  assertEquals(await run([false]), { ok: false, mutated: 0, markers: [], marker: "h0" }, "moved before the marker");
  assertEquals(await run([true, false]), { ok: false, mutated: 0, markers: [togglePendingMarker("h1", 0)], marker: "h0" }, "moved before the mutation");
});

// A resubmission, cancellation or withdrawal at any point must leave the row without this run's toggle intent.
for (const [name, change] of [
  ["resubmitted", { process_key: "new" }],
  ["cancelled", { status: "abandoned" }],
  ["merge intent withdrawn", { merge_requested: 0 }],
] as const) {
  for (const when of ["before the marker write", "after the marker write"] as const) {
    test(`issue #2051: a run ${name} ${when} leaves no toggle intent behind`, async () => {
      const seed = prRow({ process_key: "old", fresh_head_run_head: "h0" });
      const { data, row } = memData(seed);
      let checks = 0;
      let ensured = 0;
      const ok = await maybeEnsureFreshHeadRun(
        data, "o/r", 1, "o/r#1", READY, "waiting", draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }), seed,
        async (_r, _n, _a, _c, _v, _cl, _o, _cd, beforeMutate) => {
          ensured++;
          assertEquals(await beforeMutate?.(), false);
          return false;
        },
        async () => false,
        async () => 0,
        async () => false,
        async () => true,
        async () => {
          // Check 1 passes, then the row changes under it; check 2 runs right before the mutation.
          const first = ++checks === 1;
          if (first === (when === "before the marker write")) Object.assign(row(), change);
          return first;
        },
      );
      assertEquals([ok, ensured], [false, when === "before the marker write" ? 0 : 1]);
      assertEquals(row().fresh_head_run_head, "h0");
    });
  }
}

test("issue #2051: the proof of the app's own convert survives a resubmission, but never replaces the new run's marker", async () => {
  for (const [replacement, expected] of [
    [undefined, togglePendingMarker("h1", 0, true)],
    [togglePendingMarker("h2", 4), togglePendingMarker("h2", 4)],
  ] as const) {
    const seed = prRow({ process_key: "old" });
    const { data, row } = memData(seed);
    await maybeEnsureFreshHeadRun(
      data, "o/r", 1, "o/r#1", READY, "waiting", draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }), seed,
      async (_r, _n, _a, onConverted) => {
        Object.assign(row(), { process_key: "new", ...(replacement ? { fresh_head_run_head: replacement } : {}) });
        await onConverted?.();
        return "stranded";
      },
      async () => false,
      async () => 0,
    );
    assertEquals(row().fresh_head_run_head, expected);
  }
});

test("issue #2051: the toggle marker waits for another handler's open transaction, so its rollback can't lose it", async () => {
  const { serialTx } = await import("./serialTx.ts");
  const { data, row } = memData(prRow());
  let release = (): void => {};
  const gate = new Promise<void>((r) => (release = r));
  let open = false;
  const tx = serialTx({ tx: async <T>(fn: (h: null) => Promise<T>) => fn(null) }, async () => {
    open = true;
    await gate;
    open = false;
  });
  let ensuredWhileOpen: boolean | null = null;
  const nudge = maybeEnsureFreshHeadRun(
    data, "o/r", 1, "o/r#1", READY, "waiting", draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }), prRow(),
    async () => {
      ensuredWhileOpen = open;
      return true;
    },
    async () => false,
    async () => 0,
  );
  await new Promise((r) => setImmediate(r));
  assertEquals(row().fresh_head_run_head, null, "nothing written into the open transaction");
  release();
  await tx;
  assertEquals(await nudge, true);
  assertEquals(ensuredWhileOpen, false);
});

test("issue #2063: a recorded promotion holds the nudge off while its run registers, then allows exactly one", async () => {
  const st = draftState({ isDraft: false, mergeStateStatus: "BLOCKED" });
  for (const mode of ["ready", "reopen", "ready-or-reopen"]) {
    const run = async (marker: string) => {
      const seed = prRow({ fresh_head_run_head: marker });
      const { data } = memData(seed);
      const actions: string[] = [];
      await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", parseMergeProtocol({ freshHeadRun: mode }), "waiting", st, seed, async (_r, _n, a) => (actions.push(a), true), async () => false, async () => 0);
      return actions;
    };
    const nudge = mode === "reopen" ? "reopen" : "toggle";
    assertEquals(await run(promotedMarker("h1", Date.now())), [], mode);
    assertEquals(await run(promotedMarker("h1", Date.now() - PROMOTION_RUN_GRACE_MS - 1)), [nudge], mode);
    assertEquals(await run(promotedMarker("h0", Date.now())), [nudge], `${mode}: a promotion of an older head`);
    assertEquals(await run("h1"), [], `${mode}: the one nudge ran`);
  }
  // An unreadable or future time can't block a needed nudge.
  for (const bad of ["promoted:h1", "promoted:h1@x", promotedMarker("h1", 2_000)]) assertEquals(readNudgeMarker(bad, "h1", 1_000), { holdOff: false, nudgedHead: null });
});

test("issue #2063: a close and reopen checks head and owner before it closes anything", async () => {
  const REOPEN = parseMergeProtocol({ freshHeadRun: "reopen" });
  for (const current of [true, false]) {
    const { data } = memData(prRow());
    let checks = 0;
    let vetoed: unknown = null;
    let closing = false;
    const ok = await maybeEnsureFreshHeadRun(
      data, "o/r", 1, "o/r#1", REOPEN, "waiting", draftState({ isDraft: false, mergeStateStatus: "BLOCKED" }), prRow(),
      async (_r, _n, action, _c, _v, onClosing) => {
        assertEquals(action, "reopen");
        await onClosing?.().catch((e: unknown) => {
          vetoed = e;
          throw e;
        });
        closing = true;
        return true;
      },
      async () => false,
      async () => 0,
      async () => false,
      async () => true,
      async () => (checks++, current),
    );
    assertEquals([checks, ok, closing], [1, false, false]);
    // Past the head/owner check, the store's own fence decides (this fake row owns nothing).
    assertEquals(/head or owner/.test(String(vetoed)), !current);
  }
});

test("issue #2063: a replacement run that ties with its own ready event is not replaced again", async () => {
  const tiedState = draftState({
    isDraft: false,
    mergeStateStatus: "BLOCKED",
    postReadyChecks: { totalChecks: 0, failingChecks: 0, failingCheckNames: [], presentCheckNames: [], pendingCheckNames: [], checkGateConclusions: {}, awaitedGates: [{ name: "build", tied: true }], headRunNames: [] },
  });
  for (const mode of ["none", "ready"]) {
    const protocol = parseMergeProtocol({ draftUntilConverged: true, freshHeadRun: mode, requiredChecks: ["build"] });
    const { data, row } = memData(prRow({ fresh_head_run_head: promotedMarker("h1", Date.now() - PROMOTION_RUN_GRACE_MS - 1) }));
    const actions: string[] = [];
    const poll = () =>
      maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", protocol, "waiting", tiedState, prRow({ ...row() }), async (_r, _n, a) => (actions.push(a), true), async () => false, async () => 0);
    // Every poll sees a tie: the toggled run started in the same second as the new ready event.
    assertEquals([await poll(), await poll(), await poll()], [true, false, false], mode);
    assertEquals(actions, ["toggle"], mode);
  }
});
