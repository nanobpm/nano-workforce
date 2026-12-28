// Issue #2051: an opted-in repo keeps the first-push draft until review converges, promotes it once, and
// merges only on the CI run that promotion started. Repos without the key are unchanged.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { promoteConvergedDraft, promoteUnlessKeptDraft } from "./firstPushPromotion.ts";
import { requiredChecksGate } from "../workers/converge-gate/worker.ts";
import { convergedDraftVerdict, isPreReadyRun, mergeGateState, tiedPostReadyChecks } from "./draftUntilConverged.ts";
import { classifyMergeability, outstandingRequiredChecks, type PrState, prStateFromSnapshot, withoutNonRequiredCancelled } from "./github.ts";
import { DEFAULT_MERGE_PROTOCOL, DRAFT_NEEDS_REQUIRED_CHECKS, freshHeadRunAction, headRunPresenceCount, type MergeProtocol, parseMergeProtocol } from "./mergeProtocol.ts";
import { routeConvergedDraft } from "./mergeStage.ts";
import { parseSnapshot } from "./prSnapshot.ts";
import { headCiGreen } from "./rebaseReviewCarry.ts";

const BUILD = { name: "build", acceptedConclusions: ["success", "skipped"] };
const OFF: MergeProtocol = { ...DEFAULT_MERGE_PROTOCOL, requiredChecks: [BUILD], freshHeadRun: "ready" };
const ON: MergeProtocol = { ...OFF, draftUntilConverged: true };
const READY_AT = "2026-01-01T12:00:00Z";
const BEFORE = "2026-01-01T11:00:00Z";
const AFTER = "2026-01-01T12:00:03Z";

interface Run {
  name?: string;
  conclusion?: string | null;
  createdAt?: string;
  event?: string | null;
  appId?: number;
  /** The workflow run's number (issue #2055) and whether it is still in progress. */
  run?: number;
  running?: boolean;
}

/** Drive the real snapshot parser and view, so the GraphQL shape is covered too. */
async function state(runs: Run[], over: { isDraft?: boolean; readyAt?: string | null; merge?: string; threads?: number; noTimeline?: boolean } = {}): Promise<PrState> {
  const node = {
    number: 1,
    state: "OPEN",
    mergedAt: null,
    isDraft: over.isDraft ?? false,
    mergeStateStatus: over.merge ?? "CLEAN",
    headRefOid: "h1",
    updatedAt: AFTER,
    ...(over.noTimeline ? {} : { lastReady: { nodes: over.readyAt === null ? [] : [{ createdAt: over.readyAt ?? READY_AT }] } }),
    commits: {
      nodes: [{ commit: { oid: "h1", statusCheckRollup: { contexts: {
        pageInfo: { hasNextPage: false },
        nodes: runs.map((r, i) => ({
          __typename: "CheckRun",
          databaseId: i + 1,
          name: r.name ?? "build",
          status: r.conclusion === null ? "IN_PROGRESS" : "COMPLETED",
          conclusion: r.conclusion === undefined ? "SUCCESS" : r.conclusion,
          startedAt: r.createdAt ?? AFTER,
          detailsUrl: `https://example.com/${i}`,
          checkSuite: {
            createdAt: r.createdAt ?? AFTER,
            status: r.running ? "IN_PROGRESS" : "COMPLETED",
            ...(r.appId === undefined ? {} : { app: { databaseId: r.appId } }),
            workflowRun: r.event === null ? null : {
              event: r.event ?? "pull_request",
              ...(r.run === undefined ? {} : { runNumber: r.run, runAttempt: 1 }),
              workflow: { name: "CI", ...(r.run === undefined ? {} : { databaseId: 9 }) },
            },
          },
        })),
      } } } }],
    },
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: Array.from({ length: over.threads ?? 0 }, () => ({ isResolved: false })) },
  };
  const snap = parseSnapshot("o/r", 1, node, Date.parse(AFTER));
  const st = await prStateFromSnapshot(snap, "", { withReviewThreads: true });
  assert(st !== null, "state reads");
  return st;
}

test("the key parses only from a literal true", () => {
  assertEquals(parseMergeProtocol({ draftUntilConverged: true, requiredChecks: ["build"] })?.draftUntilConverged, true);
  for (const v of [false, "true", 1]) assertEquals(parseMergeProtocol({ draftUntilConverged: v, requiredChecks: ["build"] })?.draftUntilConverged, undefined);
});

test("issue #2063: without declared requiredChecks the key is refused with a warning, so the repo keeps the default behaviour", () => {
  for (const requiredChecks of [undefined, [], [""]]) {
    const p = parseMergeProtocol({ draftUntilConverged: true, requiredChecks });
    assertEquals([p.draftUntilConverged, p.warnings], [undefined, [DRAFT_NEEDS_REQUIRED_CHECKS]]);
  }
  assertEquals(parseMergeProtocol({ draftUntilConverged: true, requiredChecks: ["build"] }).warnings, undefined);
  assertEquals(parseMergeProtocol({}).warnings, undefined);
});

test("the review park promotes by default, keeps the draft when opted in, and leaves it alone on an unreadable policy", async () => {
  const run = async (load: () => Promise<MergeProtocol | null>) => {
    let promoted = 0;
    const out = await promoteUnlessKeptDraft("o/r", 1, async () => true, load, async () => (promoted++, "promoted"));
    return [out, promoted];
  };
  assertEquals(await run(async () => OFF), ["promoted", 1]);
  assertEquals(await run(async () => ON), ["not-applicable", 0]);
  assertEquals(await run(() => Promise.reject(new Error("unreadable"))), ["not-applicable", 0]);
  assertEquals(await run(async () => null), ["not-applicable", 0]);
});

test("a review-only run promotes the kept draft on convergence and never throws", async () => {
  assertEquals(await promoteConvergedDraft("o/r", 1, "h1", async () => true, { promote: async () => "promoted", readHead: async () => "h1" }), "promoted");
  assertEquals(await promoteConvergedDraft("o/r", 1, "h1", async () => true, { promote: () => Promise.reject(new Error("down")) }), "failed");
});

test("a review-only run marks only the gate-approved head ready, re-reading hold, head and owner before the mutation", async () => {
  const run = async (o: { hold?: boolean | null; heads?: (string | null)[]; owns?: boolean }) => {
    const heads = [...(o.heads ?? ["h1"])];
    let mutated = 0;
    const out = await promoteConvergedDraft("o/r", 1, "h1", async () => o.owns ?? true, {
      readHold: async () => (o.hold === undefined ? false : o.hold),
      readHead: async () => (heads.length > 1 ? heads.shift() : heads[0]) ?? null,
      // Like the real one: checked before the ID lookup and again before the mutation.
      promote: async (_r, _n, _t, _ms, may) => {
        for (let i = 0; i < 2; i++) if (may && !(await may())) return "not-applicable";
        mutated++;
        return "promoted";
      },
    });
    return [out, mutated];
  };
  assertEquals(await run({}), ["promoted", 1]);
  assertEquals(await run({ heads: ["h2"] }), ["head-moved", 0]);
  assertEquals(await run({ heads: ["h1", "h2"] }), ["head-moved", 0], "a push during the ID lookup");
  assertEquals(await run({ heads: ["h1", "h1", "h2"] }), ["head-moved", 1], "issue #2063: a push during the mutation itself");
  assertEquals(await run({ heads: ["h1", "h1", null] }), ["head-moved", 1], "an unreadable head afterwards proves nothing");
  assertEquals(await run({ heads: [null] }), ["failed", 0]);
  assertEquals(await run({ hold: true }), ["not-applicable", 0]);
  assertEquals(await run({ hold: null }), ["failed", 0]);
  assertEquals(await run({ owns: false, heads: ["h2"] }), ["not-applicable", 0], "a superseded run decides nothing");
});

test("a draft-era skipped run does not satisfy the merge gate; the post-ready run does", async () => {
  const stale = await state([{ conclusion: "SKIPPED", createdAt: BEFORE }]);
  assertEquals(classifyMergeability(stale, OFF), "ready"); // the protocol accepts `skipped`
  assertEquals(classifyMergeability(stale, ON), "waiting");
  assertEquals(outstandingRequiredChecks(stale, ON), ["build"]);
  assertEquals(outstandingRequiredChecks(stale, OFF), []);

  const running = await state([{ conclusion: "SKIPPED", createdAt: BEFORE }, { conclusion: null }]);
  assertEquals(classifyMergeability(running, ON), "waiting");
  const green = await state([{ conclusion: "SKIPPED", createdAt: BEFORE }, {}]);
  assertEquals(classifyMergeability(green, ON), "ready");
  assertEquals(outstandingRequiredChecks(green, ON), []);
  const red = await state([{ createdAt: BEFORE }, { conclusion: "FAILURE" }]);
  assertEquals(classifyMergeability(red, ON), "blocked");
});

test("a run triggered in the same second as the ready transition is not proven to follow it", async () => {
  const tied: Run = { conclusion: "SKIPPED", createdAt: READY_AT };
  for (const protocol of [ON, { ...ON, requiredChecks: [] }]) {
    assertEquals(classifyMergeability(await state([tied]), protocol), "waiting");
    assertEquals(classifyMergeability(await state([tied, {}]), protocol), "ready");
  }
  assertEquals(classifyMergeability(await state([tied]), OFF), "ready");
});

test("a run with an unreadable event never proves post-ready CI, whatever its time", async () => {
  for (const appId of [15368, undefined]) {
    const unknown: Run = { conclusion: "SKIPPED", event: null, ...(appId === undefined ? {} : { appId }) };
    const known: Run = appId === undefined ? {} : { appId };
    for (const protocol of [ON, { ...ON, requiredChecks: [] }]) {
      for (const readyAt of [READY_AT, null]) {
        assertEquals(classifyMergeability(await state([unknown], { readyAt }), protocol), "waiting");
        assertEquals(classifyMergeability(await state([{ ...known, createdAt: BEFORE }, unknown]), protocol), "waiting");
        assertEquals(classifyMergeability(await state([unknown, known], { readyAt }), protocol), "ready");
      }
    }
    assertEquals(classifyMergeability(await state([unknown]), OFF), "ready");
  }
});

test("the newest-run rule (#2055) is applied to the post-ready runs only", async () => {
  // A cancelled post-ready run being replaced is pending, not red.
  const replaced = await state([{ conclusion: "SKIPPED", createdAt: BEFORE, run: 1 }, { conclusion: "CANCELLED", run: 2 }, { name: "lint", run: 3, running: true }]);
  assertEquals(classifyMergeability(replaced, ON), "waiting");
  assertEquals(replaced.postReadyChecks?.awaitingRerunCheckNames, ["build"]);
  // The newest post-ready run decides: a draft-era green run can't answer for its failure.
  const red = await state([{ createdAt: BEFORE, run: 1 }, { conclusion: "FAILURE", run: 2 }]);
  assertEquals(classifyMergeability(red, ON), "blocked");
  assertEquals(red.postReadyChecks?.decidedFailingCheckNames, []);
});

test("a red required check the newest run decided keeps the draft, although another workflow's run passes", async () => {
  const pinUnknown: MergeProtocol = { ...ON, requiredChecks: [], githubRequiredChecks: [{ name: "build", appUnknown: true }] };
  const s = await state([{ run: 1 }, { conclusion: "FAILURE", run: 2 }, { name: "build", event: null, appId: 7 }], { isDraft: true });
  assertEquals(s.decidedFailingCheckNames, ["build"]);
  assertEquals(convergedDraftVerdict(s, pinUnknown), "blocked");
});

test("without declared checks, every check that ran on the draft must run again", async () => {
  const open: MergeProtocol = { ...ON, requiredChecks: [] };
  assertEquals(classifyMergeability(await state([{ createdAt: BEFORE }]), open), "waiting");
  assertEquals(classifyMergeability(await state([{ createdAt: BEFORE }, {}]), open), "ready");
});

test("an unreadable ready transition waits; a PR never marked ready keeps all its runs", async () => {
  const unread = await state([{}], { noTimeline: true });
  assertEquals(classifyMergeability(unread, ON), "waiting");
  assertEquals(classifyMergeability(unread, OFF), "ready");
  assertEquals(classifyMergeability(await state([{ createdAt: BEFORE }], { readyAt: null }), ON), "ready");
});

test("only pull-request runs depend on the ready transition, and an undated one counts as before it", () => {
  assertEquals(isPreReadyRun({ event: "push", suiteCreatedAt: BEFORE }, READY_AT), false);
  assertEquals(isPreReadyRun({ event: "pull_request" }, READY_AT), true);
  assertEquals(isPreReadyRun({ event: "pull_request_target", suiteCreatedAt: AFTER }, READY_AT), false);
});

test("a check run of unknown origin counts as draft-era; a commit status or another app's run does not", async () => {
  assertEquals(isPreReadyRun({ name: "build", suiteCreatedAt: BEFORE }, READY_AT), true);
  assertEquals(isPreReadyRun({ name: "build", appId: 15368, suiteCreatedAt: BEFORE }, READY_AT), true);
  assertEquals(isPreReadyRun({ name: "build", appId: 7, suiteCreatedAt: BEFORE }, READY_AT), false);
  assertEquals(isPreReadyRun({ context: "ci/build" }, READY_AT), false);
  assertEquals(classifyMergeability(await state([{ conclusion: "SKIPPED", createdAt: BEFORE, event: null }]), ON), "waiting");
});

test("a same-named push check never stands in for the missing post-ready pull-request run", async () => {
  const push: Run = { createdAt: BEFORE, event: "push" };
  const pre: Run = { conclusion: "SKIPPED", createdAt: BEFORE };
  for (const protocol of [ON, { ...ON, requiredChecks: [] }]) {
    const st = await state([pre, push]);
    assertEquals(classifyMergeability(st, protocol), "waiting");
    assertEquals(classifyMergeability(await state([pre, push, {}]), protocol), "ready");
  }
  const st = await state([pre, push]);
  assertEquals(outstandingRequiredChecks(st, ON), ["build"]);
  assertEquals(requiredChecksGate(st, { ...ON, freshHeadRun: "none" })?.failingChecks, 1);
  assertEquals(requiredChecksGate(st, ON)?.failingChecks, 0, "the app starts the missing run (issue #2063)");
});

test("the draft verdict judges a GitHub-required check by its app", async () => {
  const pinned: MergeProtocol = { ...ON, requiredChecks: [], githubRequiredChecks: [{ name: "build", appId: 1 }] };
  const draft = (runs: Run[]) => state(runs, { isDraft: true, readyAt: null, merge: "BLOCKED" });
  assertEquals(convergedDraftVerdict(await draft([{ appId: 1 }, { appId: 2, conclusion: "FAILURE" }]), pinned), "promote");
  assertEquals(convergedDraftVerdict(await draft([{ appId: 1, conclusion: "FAILURE" }, { appId: 2 }]), pinned), "blocked");
  assertEquals(convergedDraftVerdict(await draft([{ conclusion: "FAILURE" }]), pinned), "blocked");
});

test("the draft verdict ignores skipped, absent and pending checks but routes real problems", async () => {
  const draft = (runs: Run[], over = {}) => state(runs, { isDraft: true, readyAt: null, merge: "BLOCKED", ...over });
  assertEquals(convergedDraftVerdict(await draft([{ conclusion: "SKIPPED" }]), ON), "promote");
  assertEquals(convergedDraftVerdict(await draft([]), ON), "promote");
  assertEquals(convergedDraftVerdict(await draft([{ conclusion: null }]), ON), "promote");
  assertEquals(convergedDraftVerdict(await draft([{ conclusion: "FAILURE" }]), ON), "blocked");
  assertEquals(convergedDraftVerdict(await draft([{ name: "optional", conclusion: "FAILURE" }]), ON), "promote");
  assertEquals(convergedDraftVerdict(await draft([], { merge: "DIRTY" }), ON), "conflict");
  assertEquals(convergedDraftVerdict(await draft([], { merge: "UNKNOWN" }), ON), "waiting");
  assertEquals(convergedDraftVerdict(await draft([], { threads: 1 }), ON), "review-threads");
  assertEquals(convergedDraftVerdict({ ...(await draft([])), unresolvedThreads: -2 }, ON), "waiting");
});

test("the merge stage promotes a converged draft once, and never past a hold or a stale review", async () => {
  const st = await state([], { isDraft: true, readyAt: null, merge: "BLOCKED" });
  const run = async (o: { hold?: boolean | null; holdAtMutation?: boolean | null; review?: "converged" | "findings" | "stale" | "unknown"; ok?: boolean; st?: PrState; current?: boolean[]; owned?: boolean }) => {
    const calls: string[] = [];
    const current = [...(o.current ?? [])];
    let holdReads = 0;
    const out = await routeConvergedDraft("o/r", 1, o.st ?? st, ON, {
      readDraftHold: async () => {
        const hold = holdReads++ > 0 && o.holdAtMutation !== undefined ? o.holdAtMutation : o.hold;
        return hold === undefined ? false : hold;
      },
      review: async () => o.review ?? "converged",
      askReview: async () => calls.push("ask"),
      stillCurrent: async () => current.shift() ?? true,
      markReady: async (_r, _n, beforeMutate) => (await beforeMutate()) && (calls.push("ready"), o.ok ?? true),
      recordPromotion: async () => (calls.push("record"), o.owned ?? true),
    });
    return [out, ...calls];
  };
  assertEquals(await run({}), ["repoll", "record", "ready"]);
  assertEquals(await run({ hold: true }), ["repoll"]);
  assertEquals(await run({ hold: null }), ["repoll"]);
  assertEquals(await run({ review: "stale" }), ["repoll", "ask"]);
  assertEquals(await run({ review: "unknown" }), ["repoll"]);
  assertEquals(await run({ review: "findings" }), ["review-findings"]);
  assertEquals(await run({ ok: false }), ["draft", "record", "ready"]);
  assertEquals(await run({ st: { ...st, unresolvedThreads: 2 } }), ["review-threads"]);
  // A superseded pass, or one whose head moved, re-polls without the mutation.
  assertEquals(await run({ current: [false] }), ["repoll"]);
  assertEquals(await run({ owned: false }), ["repoll", "record"]);
  assertEquals(await run({ current: [true, false] }), ["repoll", "record"]);
  // A person re-drafts the PR during the review reads: same head and owner, but now a hold.
  assertEquals(await run({ holdAtMutation: true }), ["repoll", "record"]);
  assertEquals(await run({ holdAtMutation: null }), ["repoll", "record"]);

  // The recorded head stops a second ready transition while the new CI run is still registering.
  const promoted = await state([]);
  assertEquals(headRunPresenceCount(ON, promoted), 0);
  assertEquals(freshHeadRunAction(ON, "waiting", 0, false, { headRefOid: "h1", lastActionHeadRefOid: "h1" }), null);
});

test("auto-accept leaves a kept draft's CI to the merge gate, and still refuses a red check", async () => {
  const strict = { requiredChecks: [{ name: "build", acceptedConclusions: ["success"] }] };
  const draft = await state([{ conclusion: "SKIPPED" }], { isDraft: true, readyAt: null });
  assertEquals(requiredChecksGate(draft, { ...ON, ...strict })?.failingChecks, 0);
  assertEquals(requiredChecksGate(draft, { ...OFF, ...strict })?.failingChecks, 1);
  const red = await state([{ conclusion: "FAILURE" }], { isDraft: true, readyAt: null });
  assertEquals(requiredChecksGate(red, ON)?.failingChecks, 1);
  // Only a draft-era run: the app starts the post-ready one, and the merge gate waits for it.
  const stale = await state([{ createdAt: BEFORE }]);
  assertEquals(requiredChecksGate(stale, ON)?.failingChecks, 0);
  assertEquals(requiredChecksGate(stale, { ...ON, freshHeadRun: "none" })?.failingChecks, 1, "nothing would start it");
});

test("a new head whose required check only ran for a push waits, and still gets its fresh pull-request run", async () => {
  const byGithub: MergeProtocol = { ...ON, requiredChecks: [], githubRequiredChecks: [{ name: "build", appId: null }] };
  for (const event of ["push", "workflow_dispatch"]) {
    const st = await state([{ event }]);
    for (const protocol of [ON, byGithub]) {
      assertEquals(classifyMergeability(st, protocol), "waiting", event);
      assertEquals(headRunPresenceCount(protocol, st), 0, event);
      assertEquals(freshHeadRunAction(protocol, "waiting", headRunPresenceCount(protocol, st), false, { headRefOid: "h2", lastActionHeadRefOid: "h1" }), "toggle", event);
      assertEquals(classifyMergeability(await state([{ event }, {}]), protocol), "ready", event);
    }
    assertEquals(classifyMergeability(st, OFF), "ready");
    assertEquals(headRunPresenceCount(OFF, st), 1);
  }
  // With no required list, a push-only check is not expected to run for the pull request.
  assertEquals(classifyMergeability(await state([{ name: "deploy", event: "push" }, {}]), { ...ON, requiredChecks: [] }), "ready");
});

test("without a required list, a new head with no pull-request run is untested: it waits and gets its run", async () => {
  const open: MergeProtocol = { ...ON, requiredChecks: [] };
  const status: Run = { name: "dco", event: null, appId: 7 };
  for (const runs of [[], [{ name: "deploy", event: "push" }], [status]] as Run[][]) {
    const st = await state(runs);
    assertEquals(classifyMergeability(st, open), "waiting");
    assertEquals(outstandingRequiredChecks(st, open), ["pull-request CI"]);
    assertEquals(classifyMergeability(st, { ...open, draftUntilConverged: undefined }), "ready", "unchanged without the key");
    assertEquals(classifyMergeability(await state([...runs, {}]), open), "ready");
  }
  const none = await state([]);
  assertEquals(freshHeadRunAction(open, "waiting", headRunPresenceCount(open, none), false, { headRefOid: "h2", lastActionHeadRefOid: "h1" }), "toggle");
});

test("an unexpanded matrix name from the draft is replaced by the expanded post-ready jobs", async () => {
  const open: MergeProtocol = { ...ON, requiredChecks: [] };
  const placeholder = (conclusion: string): Run => ({ name: "test (${{ matrix.os }}, ${{ matrix.node }})", conclusion, createdAt: BEFORE });
  for (const conclusion of ["CANCELLED", "SKIPPED"]) {
    assertEquals(classifyMergeability(await state([placeholder(conclusion), { name: "test (linux, 26)" }]), open), "ready", conclusion);
    assertEquals(classifyMergeability(await state([placeholder(conclusion), { name: "lint" }]), open), "waiting", conclusion);
    assertEquals(classifyMergeability(await state([placeholder(conclusion), { name: "test (linux, 26)", event: "push" }]), open), "waiting", conclusion);
  }
});

test("auto-accept leaves a ready head with no pull-request run to the merge gate only when the app starts that run", async () => {
  const strict: MergeProtocol = { ...ON, requiredChecks: [{ name: "build", acceptedConclusions: ["success"] }] };
  for (const runs of [[], [{ event: "push" }]] as Run[][]) {
    const st = await state(runs);
    assertEquals(requiredChecksGate(st, strict)?.failingChecks, 0);
    assertEquals(requiredChecksGate(st, { ...strict, freshHeadRun: "none" })?.failingChecks, 1);
  }
  assertEquals(requiredChecksGate(await state([]), { ...strict, draftUntilConverged: undefined })?.failingChecks, 1);
  assertEquals(requiredChecksGate(await state([{ conclusion: null }]), strict)?.failingChecks, 1);
  assertEquals(requiredChecksGate(await state([{ event: "push", conclusion: "FAILURE" }]), strict)?.failingChecks, 1);
});

test("without a required list, a post-ready pull-request run counts only once it has finished", async () => {
  const open: MergeProtocol = { ...ON, requiredChecks: [] };
  const byGithub: MergeProtocol = { ...open, githubRequiredChecks: [{ name: "build", appId: 1 }] };
  const skipped: Run = { conclusion: "SKIPPED", createdAt: BEFORE, appId: 1 };
  const running: Run = { conclusion: null, appId: 1 };
  for (const merge of ["UNSTABLE", "CLEAN"]) {
    for (const runs of [[skipped, running], [running]]) {
      for (const protocol of [open, byGithub]) {
        const st = await state(runs, { merge });
        assertEquals(classifyMergeability(st, protocol), "waiting", merge);
        assertEquals(outstandingRequiredChecks(st, protocol), ["build"]);
        assertEquals(headCiGreen(st, "h1", protocol), false, "nor at the landing re-check");
      }
      assertEquals(classifyMergeability(await state(runs, { merge }), { ...open, draftUntilConverged: undefined }), "ready", "unchanged without the key");
    }
  }
  // Between two dependent jobs, every reported job is complete but the workflow run is not.
  const between = await state([skipped, { appId: 1, running: true }]);
  assertEquals(classifyMergeability(between, open), "waiting");
  assertEquals(classifyMergeability(between, byGithub), "ready", "a named required check needs only its own job");
  assertEquals(classifyMergeability(between, ON), "ready");
  // Finished, or running for something other than the pull request.
  assertEquals(classifyMergeability(await state([skipped, { appId: 1 }]), open), "ready");
  assertEquals(classifyMergeability(await state([{}, { name: "deploy", event: "push", conclusion: null, running: true }], { merge: "UNSTABLE" }), open), "ready");
  assertEquals(classifyMergeability(await state([{ appId: 1 }, { name: "optional", conclusion: null }], { merge: "UNSTABLE" }), byGithub), "ready");
});

test("issue #2063: only proven post-ready pull-request CI is a head run, so the app starts the missing one", async () => {
  const dco: Run = { name: "dco", event: null, appId: 7 };
  const open: MergeProtocol = { ...ON, requiredChecks: [] };
  const nudge = (protocol: MergeProtocol, st: PrState) =>
    freshHeadRunAction(protocol, "waiting", headRunPresenceCount(protocol, st), false, { headRefOid: "h2", lastActionHeadRefOid: "h1" });
  for (const [name, runs] of [["another app's check", [dco]], ["an unreadable event", [{ event: null }]], ["a draft-era run", [{ createdAt: BEFORE }]]] as [string, Run[]][]) {
    const st = await state(runs);
    for (const protocol of [ON, open]) {
      assertEquals(headRunPresenceCount(protocol, st), 0, name);
      assertEquals(nudge(protocol, st), "toggle", name);
    }
    assertEquals(headRunPresenceCount(OFF, await state([{ event: null }])), 1, "unchanged without the key");
  }
  assertEquals(headRunPresenceCount(ON, await state([dco, {}])), 1);
  assertEquals(headRunPresenceCount(ON, await state([{ conclusion: null }])), 1, "a run in progress needs no second one");
  // Every required check comes from another app: no pull-request run is expected.
  const byApp: MergeProtocol = { ...ON, requiredChecks: [{ name: "dco", acceptedConclusions: ["success"] }] };
  assertEquals(nudge(byApp, await state([dco])), null);
  // Another app's check of the same name never hides the Actions run the merge gate still waits for.
  const twoApps: MergeProtocol = { ...ON, requiredChecks: [BUILD, { name: "dco", acceptedConclusions: ["success"] }] };
  const external: Run = { event: null, appId: 7 };
  for (const [name, own] of [["draft-era", { createdAt: BEFORE }], ["unreadable event", { event: null }], ["push", { event: "push" }]] as [string, Run][]) {
    const st = await state([{ ...own, appId: 15368 }, external, dco]);
    for (const protocol of [ON, twoApps]) {
      assertEquals(classifyMergeability(st, protocol), "waiting", name);
      assertEquals(nudge(protocol, st), "toggle", name);
      assertEquals(requiredChecksGate(st, protocol)?.failingChecks, 0, `${name}: the converge gate leaves the run to the merge stage`);
    }
  }
  assertEquals(nudge(ON, await state([external])), null, "only the external check exists: nothing is awaited");
  assertEquals(nudge(ON, await state([{ appId: 15368, createdAt: BEFORE }, { appId: 15368 }, external])), null, "the post-ready run exists");
});

test("issue #2063: a run tied with the ready transition gets one more run per head in every mode", async () => {
  const st = await state([{ createdAt: READY_AT }]);
  assertEquals(tiedPostReadyChecks(st, ON), ["build"]);
  const act = (freshHeadRun: MergeProtocol["freshHeadRun"], last: string) =>
    freshHeadRunAction({ ...ON, freshHeadRun }, "waiting", 0, false, { headRefOid: "h1", lastActionHeadRefOid: last, tiedRun: true });
  for (const mode of ["none", "ready"] as const) assertEquals([act(mode, "h0"), act(mode, "h1")], ["toggle", null], mode);
  // A reopen leaves the transition where it is, so its run can't tie again: preferred where the mode allows it.
  for (const mode of ["reopen", "ready-or-reopen"] as const) assertEquals([act(mode, "h0"), act(mode, "h1")], ["reopen", null], mode);
  // With no head to record, the run could not be bounded.
  assertEquals(freshHeadRunAction(ON, "waiting", 0, false, { headRefOid: null, tiedRun: true }), null);
  for (const runs of [[{}], [{ createdAt: BEFORE }], [{ createdAt: READY_AT }, {}], [{ createdAt: READY_AT, event: "push" }]] as Run[][]) assertEquals(tiedPostReadyChecks(await state(runs), ON), []);
  // The converge gate leaves a tie to the merge stage, although another required check already ran.
  const two: MergeProtocol = { ...ON, freshHeadRun: "none", requiredChecks: [BUILD, { name: "lint", acceptedConclusions: ["success"] }] };
  assertEquals(requiredChecksGate(await state([{ createdAt: READY_AT }, { name: "lint" }]), two)?.failingChecks, 0);
  assertEquals(requiredChecksGate(await state([{ createdAt: BEFORE }, { name: "lint" }]), two)?.failingChecks, 2);
});

test("issue #2063: a cancelled check that is not required stays ignored in an opted-in repo", async () => {
  const known: MergeProtocol = { ...ON, knownRequiredChecks: ["build"], knownRequiredChecksBranch: "main" };
  const base = { ...(await state([{}, { name: "optional", conclusion: "CANCELLED" }], { merge: "BLOCKED" })), baseRefName: "main" };
  assertEquals(base.postReadyChecks?.failingCheckNames, ["optional"]);
  const st = withoutNonRequiredCancelled(base, known);
  assertEquals([st.failingChecks, st.postReadyChecks?.failingChecks, mergeGateState(st, known)?.failingChecks], [0, 0, 0]);
  assertEquals(classifyMergeability(st, known) === "blocked", false);
  // A cancelled required check still fails.
  const red = { ...(await state([{ conclusion: "CANCELLED" }], { merge: "BLOCKED" })), baseRefName: "main" };
  assertEquals(mergeGateState(withoutNonRequiredCancelled(red, known), known)?.failingChecks, 1);
});
