// No-progress guard — unit tests for the canonical router (app/roundProgress.ts), the
// pr.progress-check worker, and a structural guard over the committed convergence-loop BPMN.
//
// The convergence loop used to trust the agent's self-reported `addressed` status to trigger the
// next Copilot review round. An agent could return `addressed` (or fall back to the safe default)
// WITHOUT pushing a commit, so Copilot re-reviewed byte-identical code and the loop burned rounds
// making no progress until the round cap escalated. The fix inserts a deterministic
// `pr.progress-check` step that compares the PR head SHA across rounds and routes an `addressed`
// round whose head did not advance to the human `wait-answer` escalation instead of another review.
import { readFileSync } from "node:fs";
import { rejects } from "node:assert/strict";
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import { convergedHeadRoute, decideProgress, MAX_HUSK_RETRIES, noProgressQuestion, type ReviewedHeadView, routeProgress, waitingOnReviewedHead, waitingRerunRoute } from "./roundProgress.ts";
import { applyWaitTransition } from "../test/waitTransition.ts";

// ── The canonical router ────────────────────────────────────────────────────

test("routeProgress: an addressed round whose head did not advance escalates", () => {
  assertEquals(routeProgress("addressed", "sha-1", "sha-1"), "escalate");
});

test("routeProgress: an addressed round whose head advanced continues", () => {
  assertEquals(routeProgress("addressed", "sha-1", "sha-2"), "continue");
});

test("routeProgress: an explicit non-addressed round always continues (no push is expected)", () => {
  // These are the statuses gw-status routes AWAY from the addressed/default arm — a legit no-push
  // round. They always continue regardless of the head. `review-stale` (#923 §4) joins them: the
  // round re-entered via the converge gate's stale/missing-review path, so no reviewer verdict was
  // obtained and no push was claimed — it must continue to the review wait, never escalate as
  // no-progress.
  for (const status of ["waiting", "converged", "needs_input", "blocked", "review-stale"]) {
    assertEquals(
      routeProgress(status, "sha-1", "sha-1"),
      "continue",
      `status ${JSON.stringify(status)} must continue even with an unchanged head`,
    );
  }
});

test("routeProgress: blank/unknown status behaves like addressed (the safe-default trap)", () => {
  // gw-status defaults blank/unknown/unrecognized status down the addressed arm and pr.persist-round
  // records a missing status as `addressed`, so the no-progress guard must apply to them too: an
  // unchanged head escalates, an advanced head continues.
  for (const status of [undefined, null, "", "x"]) {
    assertEquals(
      routeProgress(status, "sha-1", "sha-1"),
      "escalate",
      `blank/unknown status ${JSON.stringify(status)} with an unchanged head must escalate like addressed`,
    );
    assertEquals(
      routeProgress(status, "sha-1", "sha-2"),
      "continue",
      `blank/unknown status ${JSON.stringify(status)} with an advanced head must continue`,
    );
  }
});

test("routeProgress: fails OPEN when either head is unknown (no baseline / unreadable head)", () => {
  for (const [prev, cur] of [
    [null, "sha-1"],
    [undefined, "sha-1"],
    ["sha-1", null],
    ["sha-1", undefined],
    [null, null],
  ] as const) {
    assertEquals(
      routeProgress("addressed", prev, cur),
      "continue",
      `unknown head (${JSON.stringify(prev)} -> ${JSON.stringify(cur)}) must fail open`,
    );
  }
});

// ── Husk classification & bounded self-heal (issue #786) ─────────────────────

test("decideProgress: a progressing round continues and RESETS the husk counter", () => {
  // head advanced -> progressed, huskRetries reset to 0 regardless of the carried count.
  const d = decideProgress("addressed", "sha-1", "sha-2", 3, null, 2);
  assertEquals(d.progressed, true);
  assertEquals(d.huskRetries, 0);
  assertEquals(d.huskRetry, undefined);
  assertEquals(d.reason, undefined);
});

test("decideProgress: a husk (successful empty agent-work read) under the cap auto-retries the same round", () => {
  // no head advance + a SUCCESSFUL empty agent-instance read (false) => husk. Under the cap it
  // re-runs the same round on a healthy worker and bumps the counter.
  const d = decideProgress("addressed", "sha-1", "sha-1", 5, false, 0);
  assertEquals(d.progressed, false);
  assertEquals(d.huskRetry, true, "a corroborated-empty husk must auto-retry");
  assertEquals(d.huskRetries, 1, "the husk bumps the counter");
  assertEquals(d.reason, "husk");
  assertEquals(d.question, undefined, "an auto-retry opens no escalation question");
});

test("decideProgress: an UNKNOWN agent-work read (null/undefined) escalates as no-advance — never auto-retries", () => {
  // An engine read that was unavailable/threw (null) — or was never attempted (undefined) — is NOT a
  // corroborated husk. Auto-retrying it could duplicate agent work that actually ran, so it fails
  // safe to an immediate no-advance escalation, exactly as the pre-#786 loop did.
  for (const observed of [null, undefined] as const) {
    const d = decideProgress("addressed", "sha-1", "sha-1", 5, observed, 0);
    assertEquals(d.progressed, false, `observed=${observed}`);
    assertEquals(d.huskRetry, false, `observed=${observed} must NOT auto-retry an unknown read`);
    assertEquals(d.huskRetries, 0, `observed=${observed} does not bump the husk counter`);
    assertEquals(d.reason, "no-advance");
    assert(d.question, `observed=${observed} escalates with a question`);
    assertStringIncludes(d.question ?? "", "PR head did not advance");
  }
});

test("decideProgress: a husk at the retry cap escalates with a husk-specific question and resets", () => {
  const d = decideProgress("addressed", "sha-1", "sha-1", 5, false, MAX_HUSK_RETRIES);
  assertEquals(d.progressed, false);
  assertEquals(d.huskRetry, false, "the cap is reached — no more auto-retries");
  assertEquals(d.huskRetries, 0, "the counter resets so a human-answered resume gets fresh retries");
  assertEquals(d.reason, "husk");
  assert(d.question, "an escalating husk carries a question");
  assertStringIncludes(d.question ?? "", "no durable work");
  assertStringIncludes(d.question ?? "", "did not help");
});

test("decideProgress: a no-advance round (agent DID run) escalates immediately — never auto-retries", () => {
  // A terminal agent-instance exists (agentWorkObserved=true): the agent ran but pushed nothing.
  // Re-running would loop on identical reasoning, so escalate straight away even with 0 retries used.
  const d = decideProgress("addressed", "sha-1", "sha-1", 4, true, 0);
  assertEquals(d.progressed, false);
  assertEquals(d.huskRetry, false, "a no-advance round is never auto-retried");
  assertEquals(d.reason, "no-advance");
  assert(d.question, "a no-advance round carries a question");
  assertStringIncludes(d.question ?? "", "PR head did not advance");
});

test("decideProgress: a legitimately non-addressed / unreadable-head round continues without a husk verdict", () => {
  for (const args of [
    ["waiting", "sha-1", "sha-1", 1, null, 0],
    ["addressed", null, "sha-1", 1, null, 0],
    ["addressed", "sha-1", null, 1, null, 0],
  ] as const) {
    const d = decideProgress(...args);
    assertEquals(d.progressed, true, `${JSON.stringify(args)} must continue`);
    assertEquals(d.reason, undefined);
    assertEquals(d.huskRetries, 0);
  }
});

test("decideProgress: a NO-BASELINE addressed round ALWAYS fails open — the no-baseline husk special-case is gone (closed structurally by pr.capture-head)", () => {
  // The no-baseline case is now handled UPSTREAM: `pr.capture-head` records the round's entry head
  // into `roundEntryHead` before `review-round` runs, so within a round there is always a baseline
  // and a first-addressed-round husk leaves `currentHead === roundEntryHead` (→ the escalate/husk
  // split). Consequently `decideProgress` itself no longer special-cases a null baseline: with no
  // baseline the head-diff cannot see a no-advance, so it fails OPEN for EVERY agent-work verdict —
  // including a corroborated non-terminal read that the old code retried. This removes the opposing
  // risk of mis-escalating a straggler push the old special-case carried.
  for (const agentWork of [true, false, null, undefined] as const) {
    const d = decideProgress("addressed", null, "sha-1", 1, agentWork, 0);
    assertEquals(d.progressed, true, `no baseline + agentWork=${String(agentWork)} fails open`);
    assertEquals(d.huskRetry, undefined, "no baseline never auto-retries");
    assertEquals(d.reason, undefined, "a no-baseline round carries no husk verdict");
    assertEquals(d.huskRetries, 0, "the husk counter resets on a fail-open round");
  }
});

test("decideProgress: a garbage carried husk-retry counter is coerced to 0", () => {
  for (const bad of [Number.NaN, -3, undefined, null] as const) {
    const d = decideProgress("addressed", "sha-1", "sha-1", 5, false, bad);
    assertEquals(d.huskRetry, true, `counter ${String(bad)} coerces to 0 -> under the cap`);
    assertEquals(d.huskRetries, 1);
  }
});

test("noProgressQuestion: husk vs no-advance render distinct, human-actionable reasons", () => {
  assertStringIncludes(noProgressQuestion(5, "husk", false), "no durable work");
  assertStringIncludes(noProgressQuestion(5, "no-advance", false), "PR head did not advance");
});

// ── The worker (with an injected head reader — never touches git/network) ────

function fakeApp(
  row?: ({ last_round_head: string | null } & Record<string, unknown>) | undefined,
  searchAgentInstances: (arg: unknown) => Promise<unknown[]> = async () => [],
) {
  const updates: { key: string; patch: Record<string, unknown> }[] = [];
  const store = new Map<string, Record<string, unknown>>();
  if (row) store.set("o/r#1", { pr_key: "o/r#1", ...row });
  const app = {
    // The default agent-work reader consults app.engine.searchAgentInstances; the fake returns an
    // empty list (read-as-absence → availability probe → null → no-advance) by default so a test
    // exercises the AVAILABILITY-AWARE default reader unless it injects its own readAgentWork or a
    // non-empty instance list.
    // Engine liveness double (#846 review): the owning instance is ACTIVE unless a test overrides it.
    engine: {
      searchAgentInstances,
      searchProcessInstances: async (q: { processInstanceKeys: string[] }): Promise<unknown[]> =>
        q.processInstanceKeys.map((k) => ({ processInstanceKey: k, state: "ACTIVE" })),
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    data: {
      table(_name: string, _key: string) {
        return {
          async get(key: string) {
            return store.get(key);
          },
          async update(key: string, patch: Record<string, unknown>) {
            updates.push({ key, patch });
            // Apply the patch so a redelivery in the SAME test observes the committed baseline +
            // idempotency stamp — the faithful double for the at-least-once replay guard (#789).
            store.set(key, { ...(store.get(key) ?? { pr_key: key }), ...patch });
          },
        };
      },
      // `armReadinessWait` (#1407) upserts through one SQL statement; the readiness-wait key is
      // covered by app/readinessWait.test.ts, so this double just accepts it.
      // The park itself is one owner-fenced `UPDATE "pull_requests"` (#1593 review): mirror it onto
      // the store and record it as an update, like the table double above.
      open() {
        const h = {
          exec: async (sql: string, p: unknown[] = []) =>
            applyWaitTransition(sql, p, (k) => store.get(k), (key, patch) => {
              updates.push({ key, patch });
              store.set(key, { ...(store.get(key) ?? { pr_key: key }), ...patch });
            }) ?? { changed: 1 },
          tx: <T>(fn: (q: typeof h) => Promise<T>) => fn(h),
        };
        return h;
      },
    },
  };
  return { app, updates };
}

// biome-ignore lint/suspicious/noExplicitAny: test-only PR-state double (#988).
let readPrStateForTest: ((repo: string, n: number) => Promise<any>) | undefined;

let readReviewedHeadForTest: ((repo: string, n: number) => Promise<ReviewedHeadView | null>) | undefined;

let promoteDraftForTest: ((repo: string, n: number, stillOwns: () => Promise<boolean>) => Promise<"promoted" | "not-applicable" | "failed">) | undefined;

async function makeUnderTest(
  readHead: (repo: string, n: number) => Promise<string | null>,
  readAgentWork?: (
    pik: string | null | undefined,
    round: number,
    priorWatermark?: string | null,
  ) => Promise<boolean | null | { work: boolean | null; consumedKey?: string | null }>,
  selfHeal?: (
    app: unknown,
    repo: string,
    prNumber: number,
    prKey: string,
    currentHead: string,
    roundNo: number,
    processKey: string | null,
    stillOwns: () => Promise<boolean>,
  ) => Promise<{ healed: boolean; sha?: string; reason?: string }>,
  readFindings?: (repo: string, prNumber: number) => Promise<unknown>,
  readRounds?: (
    prKey: string,
    processInstanceKey: string | null | undefined,
  ) => Promise<{ roundNo: number; at: string | null; priorRun?: boolean }[]>,
  readEscalations?: (prKey: string) => Promise<{ askedAt: string | null; answeredAt: string | null; question?: string | null }[]>,
) {
  const { makeHandler } = await import("../workers/progress-check/worker.ts");
  // Default the self-heal OFF (always `{ healed: false }`) so the existing escalation tests keep
  // escalating without touching the real WorldStore/GitHub deps; the #818 tests inject a healing stub.
  const heal = selfHeal ?? (async () => ({ healed: false }));
  // Default the round-history reader to an EMPTY history so the existing tests never trip the churn
  // guard (#870); the churn tests inject a stub history. An injected reader also avoids the fakeApp
  // table double (which implements only get/update, not find).
  const rounds = readRounds ?? (async () => []);
  // biome-ignore lint/suspicious/noExplicitAny: test double for the injectable worker deps.
  // Default the live PR-state read (#988) to UNREADABLE (null → fail open) so no test hits GitHub;
  // the #988 tests pass their own via makeUnderTestWithState.
  return makeHandler({
    readHead,
    ...(readAgentWork ? { readAgentWork } : {}),
    // biome-ignore lint/suspicious/noExplicitAny: test double for the injectable worker deps.
    selfHeal: heal as any,
    // biome-ignore lint/suspicious/noExplicitAny: test double for the injectable worker deps.
    readRounds: rounds as any,
    // biome-ignore lint/suspicious/noExplicitAny: test double for the injectable worker deps.
    readFindings: (readFindings ?? (async () => null)) as any,
    readEscalations: readEscalations ?? (async () => []),
    readPrState: readPrStateForTest ?? (async () => null),
    promoteDraft: promoteDraftForTest ?? (async () => "not-applicable"),
    // Default the #1880 reviewed-head read to UNREADABLE (null → fail open) so no test hits GitHub.
    readReviewedHead: readReviewedHeadForTest ?? (async () => null),
  });
}

test("progress-check: a non-addressed round records the baseline and consumes the attempt watermark but never escalates", async () => {
  // Post-#786 the head read + baseline write happen for EVERY round (so the first `addressed` round
  // has a baseline to compare against). Post-#789 (worker.ts:329) a non-addressed `waiting` round
  // ALSO consults the agent-work channel — its own review runs BEFORE this progress-check, so it must
  // CONSUME that review-round instance into the attempt watermark, else a following addressed
  // pre-registration husk would see the stale terminal instance as "newer than the watermark" and
  // bypass the bounded husk retry. It still short-circuits to progressed:true and never escalates.
  let called = false;
  let agentReads = 0;
  const handler = await makeUnderTest(
    async () => {
      called = true;
      return "sha-2";
    },
    async () => {
      agentReads++;
      // The waiting round's own review-round left a terminal instance keyed "9"; the reader reports
      // it consumed (its verdict is irrelevant on the non-addressed path).
      return { work: true, consumedKey: "9" };
    },
  );
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "waiting", repo: "o/r", prNumber: 1 } } as any, app as any);
  assertEquals(out, { progressed: true, huskRetries: 0, ciRed: false, convergedHead: false, prGone: "" });
  assertEquals(called, true, "a waiting round reads the head to seed the baseline");
  assertEquals(agentReads, 1, "and consults the agent-work channel to consume its own review instance");
  // ONE atomic write now (Copilot #789): the baseline head advance, the review-wait PARK, and the
  // attempt-watermark advance are folded into a single row update so a redelivery can't observe a
  // half-state. persist-round no longer parks — pr.progress-check is the single writer of
  // `waiting_review` (#786).
  assertEquals(updates.length, 1, "records the baseline and parks for review in one atomic write");
  assertEquals(updates[0]!.patch.last_round_head, "sha-2", "the observed head is the new baseline");
  assertEquals(updates[0]!.patch.status, "waiting_review", "the round parks for review");
  assertEquals(typeof updates[0]!.patch.waiting_since, "string", "and stamps the review-wait start");
  assertEquals(
    updates[0]!.patch.last_progress_agent_watermark,
    "9",
    "the waiting round consumes its own review instance into the watermark (Copilot #789 worker.ts:329)",
  );
});

test("progress-check: a review-stale re-entry parks with waiting_since at the gate's reviewWaitCutoff, not the park time", async () => {
  // Issue #923 review ("previously missed"): the converge-gate decides stale/missing from ITS review
  // read, but the loop parks several tasks later — and the old park stamped `waiting_since` at the
  // (later) park time. A head-current review landing in that read→park window was then REJECTED by
  // `pollReviews` (`submitted_at >= waiting_since`), so the loop re-solicited and could time out
  // despite a valid verdict already sitting unconsumed on the PR. The gate emits `reviewWaitCutoff`
  // (its read time); the park must stamp `waiting_since` at THAT cutoff so the in-window review
  // satisfies the wait.
  const CUTOFF = "2026-11-08T01:00:00.000Z"; // the gate's review-read time (earlier than "now")
  const handler = await makeUnderTest(
    async () => "sha-2",
    async () => ({ work: true, consumedKey: "9" }),
  );
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler(
    {
      processInstanceKey: "pik",
      variables: {
        prKey: "o/r#1",
        status: "waiting",
        repo: "o/r",
        prNumber: 1,
        reviewWaitCutoff: CUTOFF,
      },
    } as any,
    app as any,
  );
  assertEquals(out, { progressed: true, huskRetries: 0, ciRed: false, convergedHead: false, prGone: "" });
  assertEquals(updates.length, 1, "one atomic park write");
  assertEquals(updates[0]!.patch.status, "waiting_review", "the round parks for review");
  assertEquals(
    updates[0]!.patch.waiting_since,
    CUTOFF,
    "waiting_since is stamped at the gate's review-read cutoff, so a review landing in the read→park window satisfies the wait",
  );
});

test("progress-check: a normal round (no reviewWaitCutoff) still stamps waiting_since at the park time", async () => {
  // The cutoff is only emitted on a review-stale re-entry. A normal round carries no
  // `reviewWaitCutoff`, so the park falls back to "now" — the pre-fix behaviour every existing test
  // relies on.
  const handler = await makeUnderTest(
    async () => "sha-2",
    async () => ({ work: true, consumedKey: "9" }),
  );
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "waiting", repo: "o/r", prNumber: 1 } } as any,
    app as any,
  );
  assertEquals(updates[0]!.patch.status, "waiting_review");
  const stamped = updates[0]!.patch.waiting_since;
  assertEquals(typeof stamped, "string", "a park time is stamped");
  // Not the (absent) cutoff — a fresh "now" timestamp, i.e. close to the wall clock.
  const driftMs = Math.abs(Date.now() - Date.parse(stamped as string));
  assertEquals(driftMs < 60_000, true, "waiting_since falls back to the park time when no cutoff is carried");
});

test("progress-check: a blank/unknown status is treated as addressed — reads the head and can report no progress", async () => {
  let called = false;
  const handler = await makeUnderTest(async () => {
    called = true;
    return "sha-1";
  });
  const { app } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "", repo: "o/r", prNumber: 1, round: 5, huskRetries: MAX_HUSK_RETRIES } } as any, app as any);
  assertEquals(out.progressed, false, "a blank-status no-progress round is caught, not waved through");
  assertEquals(called, true, "a blank status (the safe-default addressed trap) still reads the head");
});

test("progress-check: an addressed round whose head is unchanged with no agent work AUTO-RETRIES (husk) under the cap", async () => {
  // No terminal review-round agent-instance (injected false) => husk. Under the cap the worker
  // re-runs the same round instead of parking a human.
  const handler = await makeUnderTest(async () => "sha-1", async () => false);
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 5, huskRetries: 0 } } as any, app as any);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, true, "the husk is auto-retried");
  assertEquals(out.huskRetries, 1);
  assertEquals(out.noProgressReason, "husk");
  // Poller non-interference (#786): the retry keeps the PR on a running `converging` status (never a
  // transient `waiting_review`) so pollReviews can't solicit a spurious review while the retried
  // round re-enters review-round. persist-round no longer parks, so this is the ONLY status write.
  const parked = updates.find((u) => u.patch.status === "waiting_review");
  assertEquals(parked, undefined, "a husk-retry round NEVER transits waiting_review");
  const statusUpdate = updates.find((u) => u.patch.status !== undefined);
  assert(statusUpdate, "a husk retry must update the PR status");
  assertEquals(statusUpdate!.patch.status, "converging", "the retry flips the PR to a running status");
});

test("progress-check: an unchanged head with an UNKNOWN agent-work read (null) escalates as no-advance, never auto-retries", async () => {
  // A transient/unavailable AgentInstance read (injected null) must not be treated as a husk — it
  // fails safe to an immediate no-advance escalation so a read outage can never auto-retry (and
  // possibly duplicate) genuinely-completed agent work.
  const handler = await makeUnderTest(async () => "sha-1", async () => null);
  const { app } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 5, huskRetries: 0 } } as any, app as any);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, false, "an unknown read is never auto-retried");
  assertEquals(out.noProgressReason, "no-advance");
  assertStringIncludes(String(out.noProgressQuestion), "PR head did not advance");
});

test("progress-check: an unchanged head with a terminal agent-instance escalates as no-advance (never auto-retry)", async () => {
  const handler = await makeUnderTest(async () => "sha-1", async () => true);
  const { app } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0 } } as any, app as any);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, false, "a corroborated no-advance round is never auto-retried");
  assertEquals(out.noProgressReason, "no-advance");
  assertStringIncludes(String(out.noProgressQuestion), "PR head did not advance");
});

test("progress-check: a no-advance round self-heals to a reachable push-checkpoint and continues instead of escalating (#818)", async () => {
  // The head did NOT advance and the agent-instance corroborates a real no-advance (terminal
  // instance) — normally an immediate escalation. But a recorded push-checkpoint fast-forward-
  // descends the head (a producer harness pushed the fix to a fallback branch, off the PR head), so
  // the self-heal advances the head onto it and the loop continues as real progress.
  let healArgs: unknown[] = [];
  let healStillOwns: (() => Promise<boolean>) | null = null;
  const handler = await makeUnderTest(
    async () => "sha-1",
    async () => true,
    async (_app, repo, prNumber, prKey, currentHead, roundNo, processKey, stillOwns) => {
      healArgs = [repo, prNumber, prKey, currentHead, roundNo, processKey];
      healStillOwns = stillOwns;
      return { healed: true, sha: "healed-sha" };
    },
  );
  const { app, updates } = fakeApp({ last_round_head: "sha-1", process_key: "pik" });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(out, { progressed: true, huskRetries: 0, ciRed: false, convergedHead: false, prGone: "" }, "a healed round continues as real progress");
  assertEquals(
    healArgs,
    ["o/r", 1, "o/r#1", "sha-1", 3, "pik"],
    "self-heal is called with the repo/number/prKey, the current head as compare base, the round, and THIS run's process key (#819)",
  );
  assertEquals(typeof healStillOwns, "function", "a late ownership guard is threaded into the heal (#819)");
  assertEquals(await (healStillOwns as unknown as () => Promise<boolean>)(), true, "the owning run's guard reports ownership");
  // The healed head becomes the new baseline and the round parks at wait-review (one atomic write).
  assertEquals(updates.length, 1, "the healed head is rebaselined and parked in one atomic write");
  assertEquals(updates[0]!.patch.last_round_head, "healed-sha", "the baseline advances to the healed head");
  assertEquals(updates[0]!.patch.status, "waiting_review", "a healed round parks for the next review");
});

test("progress-check: self-heal is NOT attempted on a progressed round (only before an escalation)", async () => {
  let healCalls = 0;
  const handler = await makeUnderTest(
    async () => "sha-2", // head advanced → progressed, no escalation
    undefined,
    async () => (healCalls++, { healed: true, sha: "x" }),
  );
  const { app } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 2 } } as any,
    app as any,
  );
  assertEquals(out.progressed, true);
  assertEquals(healCalls, 0, "a genuinely-progressing round never consults the self-heal");
});

// ── Non-converging churn guard (#870) ────────────────────────────────────────

/** A trailing run of `count` `addressed` rounds whose summaries all name `file`. */
/** A review-finding history (#1869) whose `count` reviewed heads each drew a finding on `file`, or on a
 * different file per head when `file` is an array. Findings land in January 2026. */
function churnHistory(count: number, file: string | string[]) {
  return {
    prAuthor: "pr-author",
    comments: Array.from({ length: count }, (_, i) => ({
      path: Array.isArray(file) ? file[i] : file,
      commit: `head-${i + 1}`,
      createdAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
      author: "Copilot",
      isReply: false,
    })),
  };
}

test("progress-check: a head-advancing round whose findings keep hitting the same file ESCALATES for a scope decision (#870 repro)", async () => {
  // The repro: the head ADVANCED (sha-1 → sha-2), so the no-progress guard continues — but the
  // durable round history shows the findings keep landing in the same analyzer file round after
  // round. Instead of parking for yet another review, the worker escalates with a scope question.
  const file = "hooks/post/720-pure-zod-schemas.ts";
  const handler = await makeUnderTest(
    async () => "sha-2", // head advanced → decideProgress says "progressed"
    async () => true,
    undefined,
    async () => churnHistory(4, file),
  );
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 22, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(out.progressed, false, "a churning loop is routed to escalation, not another review");
  assertEquals(out.huskRetry, false, "churn escapes the husk auto-retry straight to the human");
  assertEquals(out.noProgressReason, "churn");
  assertStringIncludes(String(out.noProgressQuestion), file);
  assertStringIncludes(String(out.noProgressQuestion), "SCOPE");
  // It does NOT park at waiting_review — the escalation worker owns the status (like no-advance).
  const parked = updates.find((u) => u.patch.status === "waiting_review");
  assertEquals(parked, undefined, "a churn escalation never parks the PR at waiting_review");
  // The baseline still advances so a redelivery replays rather than recomputing.
  assertEquals(updates.at(-1)!.patch.last_round_head, "sha-2");
});

test("progress-check: the churn history read is SCOPED to the current run (#870)", async () => {
  // Regression for cross-run history mixing: `rounds` is retained across resubmissions (migration
  // 102), so the reader must filter by the job's processInstanceKey. The worker must pass its own
  // `processInstanceKey` through to the reader — not a bare prKey — so a prior run's rows never leak
  // into THIS run's churn window.
  let seenKey: string | null | undefined = "unset";
  const handler = await makeUnderTest(
    async () => "sha-2",
    async () => true,
    undefined,
    async () => churnHistory(4, "src/a.ts"),
    async (_prKey, pik) => {
      seenKey = pik;
      return []; // this run has no round to time the reset watermark by → fail open
    },
  );
  // A churn-reset watermark makes the worker read the run's rounds to time the reset.
  const { app, updates } = fakeApp({ last_round_head: "sha-1", churn_escalated_round: 3 });
  const out = await handler(
    { processInstanceKey: "run-B", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 7, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(seenKey, "run-B", "the reader is scoped to the calling job's process instance");
  assertEquals(out.progressed, true, "with no in-run churn history the loop parks for review");
  assertEquals(updates.at(-1)!.patch.status, "waiting_review");
});

test("projectRunScopedRounds: only CURRENT-run rows can contribute to churn (#870 review)", async () => {
  // The SCOPED-reader test above injects a reader returning [], so it exercises only the key forwarding
  // — the actual row-filtering would still pass if removed or inverted. This covers the pure projection
  // directly: `rounds` is retained across resubmissions (migration 102), so the default reader MUST
  // drop any row not stamped with the calling job's processInstanceKey, including a legacy NULL-key row.
  const { projectRunScopedRounds } = await import("../workers/progress-check/worker.ts");
  const rows = [
    { round_no: 1, started_at: "2026-01-01T00:00:00Z", ended_at: "2026-01-01T01:00:00Z", process_instance_key: "run-B" },
    { round_no: 2, started_at: "2026-01-02T00:00:00Z", ended_at: null, process_instance_key: "run-B" },
    { round_no: 9, started_at: "2025-01-01T00:00:00Z", process_instance_key: "run-A" },
    { round_no: 3, started_at: "2025-06-01T00:00:00Z", process_instance_key: null },
  ];
  // Known key: ONLY the two run-B rows survive — the prior run's terminal `converged` row (which would
  // break the trailing addressed run) and the legacy NULL-key row are both dropped.
  const scoped = projectRunScopedRounds(rows, "run-B").filter((r) => !r.priorRun);
  assertEquals(
    scoped.map((r) => r.roundNo).sort((a, b) => a - b),
    [1, 2],
    "a prior run's rows and a legacy NULL-key row never leak into this run's window",
  );
  assertEquals(scoped.map((r) => r.at), ["2026-01-01T01:00:00Z", "2026-01-02T00:00:00Z"], "ended_at, else started_at");
  // Absent key (testkit/synthetic job that persisted no key): fall back to the WHOLE history, matching
  // persist-round's own null-key fallback.
  assertEquals(projectRunScopedRounds(rows, "run-B").filter((r) => r.priorRun).map((r) => r.roundNo), [9, 3], "other-run rows are flagged priorRun");
  assertEquals(projectRunScopedRounds(rows, null).filter((r) => !r.priorRun).length, rows.length, "absent key falls back to full history");
  assertEquals(projectRunScopedRounds(rows, undefined).filter((r) => !r.priorRun).length, rows.length, "undefined key falls back to full history");
  // A numeric processInstanceKey is coerced to string before comparison.
  const numeric = [{ round_no: 1, started_at: "2026-01-01T00:00:00Z", process_instance_key: "42" }];
  assertEquals(projectRunScopedRounds(numeric, 42 as unknown as string).filter((r) => !r.priorRun).length, 1, "numeric key is coerced to string");
});

test("progress-check: a churn escalation STAMPS the run-scoped churn-reset watermark (#870)", async () => {
  // When churn fires, the worker must persist `churn_escalated_round = roundNo` so the human-answer
  // resume (which re-enters the same numeric round and writes no `blocked` row) restarts the clock.
  const file = "hooks/post/720-pure-zod-schemas.ts";
  const handler = await makeUnderTest(
    async () => "sha-2",
    async () => true,
    undefined,
    async () => churnHistory(4, file),
  );
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 22, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(out.noProgressReason, "churn");
  assertEquals(updates.at(-1)!.patch.churn_escalated_round, 22, "the escalating round is stamped as the churn-reset watermark");
});

test("progress-check: the churn-reset watermark SUPPRESSES re-escalation on the human-answer resume (#870)", async () => {
  // The resumed round re-enters the SAME numeric round the escalation fired on (the counter only
  // advances at review-wait), so the history is the identical churning window. With the row's
  // `churn_escalated_round` already set to that round, `detectChurn` drops the answered window and the
  // loop continues instead of re-raising the identical question.
  const file = "hooks/post/720-pure-zod-schemas.ts";
  const handler = await makeUnderTest(
    async () => "sha-3",
    async () => true,
    undefined,
    async () => churnHistory(4, file), // heads 1..4, same file, all before the escalation
    async () => [{ roundNo: 4, at: "2026-02-01T00:00:00Z" }], // the escalating round ended after them
  );
  // The PR row already carries the watermark stamped when the escalation was raised at round 4.
  const { app, updates } = fakeApp({ last_round_head: "sha-2", churn_escalated_round: 4 });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 4, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(out.progressed, true, "the answered churn window never re-escalates — the loop continues");
  assertEquals(out.noProgressReason, undefined);
  assertEquals(updates.at(-1)!.patch.status, "waiting_review");
});

test("progress-check: a resubmission (null watermark) never counts findings from an EARLIER run (#1869 review)", async () => {
  // submitPr clears churn_escalated_round on resubmission; four same-file heads reviewed during the
  // PREVIOUS run must not escalate the first addressed round of the new run.
  const file = "src/hot.ts";
  const handler = await makeUnderTest(
    async () => "sha-2",
    async () => true,
    undefined,
    async () => churnHistory(4, file), // Jan 1..4
    async () => [{ roundNo: 3, at: "2026-02-01T00:00:00Z", priorRun: true }], // the earlier run ended after them
  );
  const { app, updates } = fakeApp({ last_round_head: "sha-1", churn_escalated_round: null });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 1, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(out.progressed, true, "prior-run findings are outside the window");
  assertEquals(out.noProgressReason, undefined);
  assertEquals(updates.at(-1)!.patch.status, "waiting_review");
});

test("progress-check: an answered needs_input/blocked escalation in this run restarts the churn window (#1869 review)", async () => {
  // Three same-file heads before an answered human hold plus one after it must not churn.
  const file = "src/hot.ts";
  const history = churnHistory(4, file); // Jan 1..4
  const handler = await makeUnderTest(
    async () => "sha-2",
    async () => true,
    undefined,
    async () => history,
    async () => [{ roundNo: 1, at: "2025-12-01T00:00:00Z", priorRun: true }],
    async () => [{ askedAt: "2026-01-03T06:00:00Z", answeredAt: "2026-01-03T12:00:00Z" }],
  );
  const { app } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 5, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(out.progressed, true, "the answered hold restarts the window");
  assertEquals(out.noProgressReason, undefined);

  // An escalation answered in an EARLIER run (asked before this run started) does not move the cutoff.
  const { churnCutoffMs } = await import("../workers/progress-check/worker.ts");
  const runStart = Date.parse("2026-01-02T00:00:00Z");
  assertEquals(
    churnCutoffMs(
      [{ roundNo: 1, at: "2026-01-02T00:00:00Z", priorRun: true }],
      0,
      [{ askedAt: "2026-01-01T00:00:00Z", answeredAt: "2026-01-05T00:00:00Z" }],
    ),
    runStart,
  );
});

test("progress-check: normal convergence (findings trending down across different files) does NOT escalate early (#870)", async () => {
  // The counter-case the acceptance calls out: head advances AND the findings move between areas, so
  // no single file spans the window → the loop continues to the next review as before.
  const handler = await makeUnderTest(
    async () => "sha-2",
    async () => true,
    undefined,
    async () => churnHistory(4, ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]),
  );
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 5, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(out.progressed, true, "a converging loop continues to the next review");
  assertEquals(out.noProgressReason, undefined);
  assertEquals(updates.at(-1)!.patch.status, "waiting_review", "it parks for the next review as normal");
});

test("progress-check: a NO-ADVANCE round is still caught by the no-progress guard even without churn history (#870 is additive)", async () => {
  // Churn is additive to — never a replacement for — the no-advance guard: an unchanged head with a
  // terminal agent-instance still escalates as no-advance, regardless of the (empty) churn history.
  const handler = await makeUnderTest(async () => "sha-1", async () => true, undefined, async () => []);
  const { app } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(out.progressed, false);
  assertEquals(out.noProgressReason, "no-advance", "the no-advance path is unchanged by the churn guard");
});

test("progress-check: the churn guard fails OPEN when the GitHub review-finding read throws", async () => {
  // A GitHub hiccup must never fabricate a churn escalation — the read rejects, the worker
  // `.catch`es to an unreadable history, and the progressing round parks for review as normal.
  const handler = await makeUnderTest(
    async () => "sha-2",
    async () => true,
    undefined,
    async () => {
      throw new Error("github down");
    },
  );
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 10, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(out.progressed, true, "an unreadable review history fails open to continue");
  assertEquals(updates.at(-1)!.patch.status, "waiting_review");
});

test("progress-check: a non-addressed `waiting` round never consults the churn guard", async () => {
  // A `waiting` round short-circuits before the progressed branch, so even a churning history is
  // irrelevant — it parks for review.
  let readFindingsCalled = false;
  const handler = await makeUnderTest(
    async () => "sha-2",
    async () => ({ work: true, consumedKey: "9" }),
    undefined,
    async () => {
      readFindingsCalled = true;
      return churnHistory(4, "dir/file.ts");
    },
  );
  const { app } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "waiting", repo: "o/r", prNumber: 1, round: 8 } } as any,
    app as any,
  );
  assertEquals(out.progressed, true);
  assertEquals(readFindingsCalled, false, "a non-addressed round never reaches the churn check");
});

test("progress-check: a no-advance round with no recoverable checkpoint still escalates (#818)", async () => {
  // The self-heal declines (no reachable fast-forward checkpoint) → the round escalates exactly as
  // before the self-heal existed.
  const handler = await makeUnderTest(
    async () => "sha-1",
    async () => true,
    async () => ({ healed: false, reason: "no-checkpoint" }),
  );
  const { app } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(out.progressed, false, "an unrecoverable no-advance still escalates");
  assertEquals(out.noProgressReason, "no-advance");
  assertStringIncludes(String(out.noProgressQuestion), "PR head did not advance");
});

test("progress-check: a SUPERSEDED straggler never invokes the self-heal — no stale ref mutation on a reopened PR (#818 fence)", async () => {
  // A delayed progress-check from an OLD convergence instance can reach the no-advance branch after
  // `submitPr` reopened the PR under a NEW `process_key`. The commit fence already drops its DB write,
  // but the self-heal PATCHes the GitHub head — an irreversible side effect. So the worker must
  // re-check ownership BEFORE the ref mutation and skip the heal entirely when superseded, else a
  // straggler's stale checkpoint resurrects old work on the reopened PR.
  let healCalls = 0;
  const handler = await makeUnderTest(
    async () => "sha-1",
    async () => true,
    async () => (healCalls++, { healed: true, sha: "stale-sha" }),
  );
  // The row is owned by a DIFFERENT (newer) instance than this straggler job's processInstanceKey.
  const { app, updates } = fakeApp({ last_round_head: "sha-1", process_key: "new-pik" });
  const out = await handler(
    { processInstanceKey: "old-pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(healCalls, 0, "a superseded straggler must NOT mutate the GitHub head via self-heal");
  assertEquals(updates.length, 0, "and the commit fence drops its DB write too (ack without persisting)");
  assertEquals(out.progressed, false, "the straggler still returns its escalation verdict to ack the job");
});

test("progress-check: an addressed round whose head advanced reports progressed:true and rebaselines", async () => {
  const handler = await makeUnderTest(async () => "sha-2");
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 2 } } as any, app as any);
  assertEquals(out.progressed, true);
  assertEquals(out.huskRetries, 0, "a progressing round resets the husk counter");
  // ONE atomic write (Copilot #789): the rebaseline and the review-wait PARK are a single row
  // update so a redelivery can't see the advanced baseline without the park. progress-check owns
  // `waiting_review` now (#786).
  assertEquals(updates.length, 1, "the observed head is rebaselined and parked in one atomic write");
  assertEquals(updates[0]!.patch.last_round_head, "sha-2");
  assertEquals(updates[0]!.patch.status, "waiting_review", "a progressed round parks for review");
  assertEquals(typeof updates[0]!.patch.waiting_since, "string", "and stamps the review-wait start");
});

test("progress-check: a lost completion-ack REDELIVERS the same job — the recorded outcome is replayed, not recomputed against the advanced baseline (idempotent)", async () => {
  // Copilot #789 (engine at-least-once delivery): a progressed round advances `last_round_head` to
  // the new head. If its completion-ack is LOST the engine redelivers the SAME job key. Without the
  // idempotency guard the redelivery reads the just-advanced baseline as `previousHead`, sees the
  // (still-unchanged) head as "no advance", and mis-ESCALATES an already-progressed round. The guard
  // must recognize its own job key and REPLAY the recorded progressed outcome, making no new write
  // and never consulting the agent-work channel.
  let agentReads = 0;
  const readAgentWork = async () => {
    agentReads++;
    return null; // would drive a no-advance ESCALATION if the guard let it recompute
  };
  // Head reader returns the SAME advanced head on both deliveries (no new push between them).
  const handler = await makeUnderTest(async () => "sha-2", readAgentWork);
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });

  // First delivery: an addressed round whose head advanced → progressed:true, stamps the baseline +
  // idempotency record atomically.
  const first = await handler(
    { jobKey: "job-1", processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 2, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(first.progressed, true, "the first delivery sees the advance and progresses");
  const writesAfterFirst = updates.length;
  assertEquals(agentReads, 1, "a progressing round reads agent-work once to maintain the attempt watermark (#789)");

  // Second delivery: the SAME job key redelivered after a lost ack. The baseline is now "sha-2" and
  // the head is unchanged, so a RECOMPUTE would read "no advance" and escalate. The guard must
  // replay the recorded progressed outcome instead.
  const replay = await handler(
    { jobKey: "job-1", processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 2, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(replay.progressed, true, "the redelivery REPLAYS progressed:true, never mis-escalates");
  assertEquals(replay.huskRetry, undefined, "the replay is not a no-advance/husk escalation");
  assertEquals(agentReads, 1, "the replay short-circuits before recomputing, so it adds no further read");
  assertEquals(updates.length, writesAfterFirst, "the replay makes no new write (pure replay)");
});

test("progress-check: the first observed round (no baseline) continues and records the baseline", async () => {
  const handler = await makeUnderTest(async () => "sha-1");
  // The tracked row exists (submitPr creates it) but has no baseline yet -> previousHead null.
  const { app, updates } = fakeApp({ last_round_head: null });
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 1 } } as any, app as any);
  assertEquals(out.progressed, true, "no baseline yet fails open");
  assertEquals(updates[0]!.patch.last_round_head, "sha-1");
});

test("progress-check: capture-head's roundEntryHead is the within-round baseline — a first-round husk that pushed nothing (head == roundEntryHead, non-terminal instance) is now CAUGHT and retried (#786/#789 categorical fix)", async () => {
  // Copilot #789 "close both sides": `pr.capture-head` records the round-entry head into
  // `roundEntryHead` BEFORE `review-round` runs, so even the FIRST addressed round has a baseline. A
  // husk that pushed nothing leaves `currentHead === roundEntryHead`, so the head-diff now sees a
  // no-advance, and the non-terminal completing instance (agentWork=false) splits it into a husk that
  // auto-retries — no longer waved through as progress for want of a baseline.
  const handler = await makeUnderTest(async () => "sha-1", async () => false);
  const { app } = fakeApp(); // no persisted last_round_head — the baseline comes from roundEntryHead
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 1, huskRetries: 0, roundEntryHead: "sha-1" } } as any, app as any);
  assertEquals(out.progressed, false, "a first-round husk is NOT waved through as progress");
  assertEquals(out.huskRetry, true, "the first-round husk auto-retries the same round");
  assertEquals(out.noProgressReason, "husk");
});

test("progress-check: with a roundEntryHead baseline, a first-round terminal no-advance (head == roundEntryHead, terminal instance) now escalates as no-advance — the other side closed", async () => {
  // The mirror of the categorical fix: a real terminal attempt that pushed nothing on the FIRST round
  // is a genuine no-advance and now escalates immediately — previously it failed open for want of a
  // baseline. The within-round baseline makes both husk and no-advance classifiable from round one.
  const handler = await makeUnderTest(async () => "sha-1", async () => true);
  const { app } = fakeApp();
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 1, huskRetries: 0, roundEntryHead: "sha-1" } } as any, app as any);
  assertEquals(out.progressed, false, "a first-round terminal no-advance escalates");
  assertEquals(out.huskRetry, false, "a no-advance never auto-retries");
  assertEquals(out.noProgressReason, "no-advance");
});

test("progress-check: a real push within the round (currentHead != roundEntryHead) is progress, never a false husk", async () => {
  // The complement: capture-head recorded the entry head, the agent pushed a commit, so currentHead
  // advances past roundEntryHead → progress, regardless of the (non-terminal) instance state. This is
  // the false-husk direction the within-round baseline closes.
  const handler = await makeUnderTest(async () => "sha-2", async () => false);
  const { app } = fakeApp();
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 1, huskRetries: 0, roundEntryHead: "sha-1" } } as any, app as any);
  assertEquals(out.progressed, true, "a head advance within the round is progress");
  assertEquals(out.huskRetry, undefined);
});

test("progress-check: roundEntryHead takes PRECEDENCE over the persisted last_round_head; an empty-string roundEntryHead (capture read failed) falls back to last_round_head", async () => {
  // Precedence: capture-head's within-round entry head is the primary baseline.
  const h1 = await makeUnderTest(async () => "sha-9", async () => false);
  const a1 = fakeApp({ last_round_head: "stale-old" });
  const o1 = await h1({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0, roundEntryHead: "sha-9" } } as any, a1.app as any);
  assertEquals(o1.progressed, false, "head==roundEntryHead is a no-advance even though it != last_round_head");
  assertEquals(o1.noProgressReason, "husk");
  // Fallback: an empty-string roundEntryHead (capture-head could not read the entry head) is treated
  // as no round-entry baseline, so the persisted last_round_head is used instead.
  const h2 = await makeUnderTest(async () => "sha-1", async () => false);
  const a2 = fakeApp({ last_round_head: "sha-1" });
  const o2 = await h2({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0, roundEntryHead: "" } } as any, a2.app as any);
  assertEquals(o2.progressed, false, "empty roundEntryHead falls back to last_round_head baseline");
  assertEquals(o2.noProgressReason, "husk");
});

test("progress-check: an unreadable head fails open and does not clobber the baseline", async () => {
  const handler = await makeUnderTest(async () => null);
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 2 } } as any, app as any);
  assertEquals(out.progressed, true, "a null head fails open");
  // A null head is never written as a baseline (it must not clobber the good `last_round_head`), but
  // the round still fails OPEN to the review wait, so progress-check parks it (persist-round no
  // longer does). The single write is therefore the PARK, carrying no `last_round_head`.
  assertEquals(updates.length, 1, "only the review-wait park is written");
  assertEquals(updates[0]!.patch.last_round_head, undefined, "a null head never overwrites the baseline");
  assertEquals(updates[0]!.patch.status, "waiting_review", "a fail-open round still parks for review");
});

test("progress-check: resolves repo/prNumber from the prKey when the vars are absent", async () => {
  let seen: [string, number] | null = null;
  const handler = await makeUnderTest(async (repo, n) => {
    seen = [repo, n];
    return "sha-2";
  });
  const { app } = fakeApp({ last_round_head: "sha-1" });
  await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", round: 2 } } as any, app as any);
  assertEquals(seen, ["o/r", 1], "falls back to parsing owner/repo#N from the prKey");
});

test("progress-check: reads agent-instances on EVERY addressed round (incl. a progressing one) to maintain the attempt watermark (#789)", async () => {
  // Copilot #789: the husk verdict is only consulted on the no-advance path, but the read must ALSO
  // run on a progressing round so its fresh `review-round` instance is CONSUMED into the watermark —
  // otherwise the next round's pre-registration husk would see that stale terminal instance as
  // "newer than the watermark" and mis-escalate. The advancing head still fails open to progress.
  let agentReads = 0;
  const handler = await makeUnderTest(async () => "sha-2", async () => {
    agentReads++;
    return true;
  });
  const { app } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 2 } } as any, app as any);
  assertEquals(agentReads, 1, "a progressing round still reads once to advance the attempt watermark");
  assertEquals(out.progressed, true, "an advancing head is still progress regardless of the read");
});

test("progress-check: an unreadable head STILL reads the agent channel to advance the watermark (Copilot #789 worker.ts:372)", async () => {
  // A GitHub outage that blanks the current head must not also skip consuming this round's own
  // `review-round` instance into the attempt watermark: if it did, a later pre-registration husk
  // would see that unconsumed terminal instance as newer than the stale watermark and mis-classify
  // itself as no-advance. So the agent read runs even with a null head; the head-diff still fails
  // open to progress, but the watermark advances.
  let agentReads = 0;
  const handler = await makeUnderTest(async () => null, async () => {
    agentReads++;
    return { work: true, consumedKey: "77" };
  });
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 2 } } as any, app as any);
  assertEquals(agentReads, 1, "an unreadable head still reads the channel to advance the watermark");
  assertEquals(out.progressed, true, "an unreadable head fails open to progress");
  assertEquals(
    updates[0]!.patch.last_progress_agent_watermark,
    "77",
    "the round consumes its review instance into the watermark despite the head-read outage",
  );
});

// ── The DEFAULT (availability-aware) agent-work reader over app.engine.searchAgentInstances ──────
// These exercise agentWorkFromEngine directly (no injected readAgentWork), via fakeApp's injectable
// engine, to lock the Option 1 (#786) semantics: BOTH-empty→unknown→no-advance; scoped-empty-but-
// channel-present→husk; non-terminal→husk; all-terminal→no-advance; correlation is by the COMPLETING
// element-instance, not a round count.

test("progress-check default reader: a WHOLLY-empty process instance (absent channel) fails safe to no-advance, never a husk", async () => {
  // Two-tier availability probe: on a channel-absent engine (the testkit double returns [] for EVERY
  // search — both the scoped review-round query AND the process-wide probe) the channel is UNKNOWN,
  // so empty ⇒ no-advance — NOT a husk auto-retry that could loop forever on a non-agentic engine.
  const handler = await makeUnderTest(async () => "sha-1"); // no injected readAgentWork -> default
  const { app } = fakeApp({ last_round_head: "sha-1" }, async () => []);
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 5, huskRetries: 0 } } as any, app as any);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, false, "an absent channel must never auto-retry");
  assertEquals(out.noProgressReason, "no-advance");
});

test("progress-check default reader: an empty review-round search but a CHANNEL-PRESENT process (another agent instance exists) ⇒ husk — the round husked before registering (#789)", async () => {
  // Copilot #789: review-round is an external-agent serviceTask, so a job that husks BEFORE the
  // worker registers its AgentInstance mints NOTHING — the scoped search is empty even on a
  // channel-present engine. The process-wide probe disambiguates: another agent instance (e.g.
  // classify-scope, or an earlier round) proves the channel is PRESENT, so the empty review-round is
  // a genuine husk (auto-retry), not an absent channel.
  const handler = await makeUnderTest(async () => "sha-1");
  const { app } = fakeApp({ last_round_head: "sha-1" }, async (arg) => {
    // Filter-aware double: the scoped review-round query is EMPTY (the round husked pre-registration),
    // but the process-wide probe returns a classify-scope instance (channel present).
    const f = (arg ?? {}) as { elementId?: string };
    if (f.elementId === "review-round") return [];
    return [{ status: "completed", completionDate: "2024-01-01T00:00:00Z", elementInstanceKeys: ["50"] }];
  });
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 5, huskRetries: 0 } } as any, app as any);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, true, "a channel-present empty review-round is a husk, so it auto-retries");
  assertEquals(out.noProgressReason, "husk");
});

test("progress-check default reader: a non-terminal review-round instance ⇒ husk (auto-retry under cap)", async () => {
  // Channel present, the completing attempt (newest element-instance) is stuck non-terminal
  // (husked) => false => husk. The stale terminal instance is an EARLIER attempt (lower key).
  const handler = await makeUnderTest(async () => "sha-1");
  const { app } = fakeApp({ last_round_head: "sha-1" }, async () => [
    { status: "completed", completionDate: "2024-01-01T00:00:00Z", elementInstanceKeys: ["100"] },
    { status: "THINKING", completionDate: null, elementInstanceKeys: ["200"] },
  ]);
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 5, huskRetries: 0 } } as any, app as any);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, true, "a non-terminal completing attempt is a husk");
  assertEquals(out.noProgressReason, "husk");
});

test("progress-check default reader: ALL-terminal review-round instances ⇒ no-advance (never auto-retry)", async () => {
  // Channel present, every instance (including the completing attempt) is terminal => true =>
  // genuine no-advance — the agent ran to completion but produced no head change, a human question.
  const handler = await makeUnderTest(async () => "sha-1");
  const { app } = fakeApp({ last_round_head: "sha-1" }, async () => [
    { status: "completed", completionDate: "2024-01-01T00:00:00Z", elementInstanceKeys: ["100"] },
    { status: "failed", completionDate: "2024-01-02T00:00:00Z", elementInstanceKeys: ["200"] },
  ]);
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 5, huskRetries: 0 } } as any, app as any);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, false, "an all-terminal round is a genuine no-advance, not a husk");
  assertEquals(out.noProgressReason, "no-advance");
});

test("progress-check default reader: a STALE non-terminal prior attempt does NOT mask a terminal completing attempt (no false husk)", async () => {
  // #786 correlation defect: `.every(isTerminalInstance)` over ALL historical instances mis-flags a
  // genuine no-advance as a husk whenever an EARLIER attempt is still stuck non-terminal. The newest
  // element-instance (greatest engine key) is the COMPLETING attempt and it is terminal => no-advance,
  // regardless of the stale husked prior instance.
  const handler = await makeUnderTest(async () => "sha-1");
  const { app } = fakeApp({ last_round_head: "sha-1" }, async () => [
    { status: "THINKING", completionDate: null, elementInstanceKeys: ["100"] }, // stale prior husk
    { status: "completed", completionDate: "2024-01-02T00:00:00Z", elementInstanceKeys: ["200"] }, // newest, terminal
  ]);
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 5, huskRetries: 0 } } as any, app as any);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, false, "a stale non-terminal prior attempt must not fabricate a husk");
  assertEquals(out.noProgressReason, "no-advance");
});

test("progress-check default reader: a same-round husk AFTER an earlier terminal attempt is a husk (newest instance wins)", async () => {
  // The mirror case: an earlier attempt in this round ran to a terminal instance, then a resume
  // husked. The newest element-instance (greatest engine key) is the non-terminal resume => husk,
  // not masked by the earlier terminal instance.
  const handler = await makeUnderTest(async () => "sha-1");
  const { app } = fakeApp({ last_round_head: "sha-1" }, async () => [
    { status: "completed", completionDate: "2024-01-01T00:00:00Z", elementInstanceKeys: ["300"] }, // earlier terminal
    { status: "THINKING", completionDate: null, elementInstanceKeys: ["400"] }, // newest, husked
  ]);
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 5, huskRetries: 0 } } as any, app as any);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, true, "the newest attempt husked, so the round is a husk");
  assertEquals(out.noProgressReason, "husk");
});

test("progress-check default reader: an engine read that THROWS degrades to no-advance (unknown), never a husk", async () => {
  const handler = await makeUnderTest(async () => "sha-1");
  const { app } = fakeApp({ last_round_head: "sha-1" }, async () => {
    throw new Error("engine unreachable");
  });
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 5, huskRetries: 0 } } as any, app as any);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, false, "a read outage must never auto-retry");
  assertEquals(out.noProgressReason, "no-advance");
});

test("progress-check default reader: a prior round's TERMINAL instance does NOT mask a current pre-registration husk (#789)", async () => {
  // Copilot #789 suppressed comment (worker.ts:184): if an earlier round's `review-round` instance
  // is terminal and the CURRENT attempt husks BEFORE registering any AgentInstance, the scoped
  // search still returns that earlier terminal row as `newest` — which, read naively, returns `true`
  // and routes to a no-advance escalation, BYPASSING the bounded husk retry. The attempt watermark
  // fixes it: the persisted watermark (100) already ACCOUNTED FOR that terminal instance, so a scoped
  // search whose greatest key is still 100 (no NEWER instance) means the current attempt registered
  // nothing new — a genuine husk (auto-retry), not a no-advance.
  const handler = await makeUnderTest(async () => "sha-1");
  const { app, updates } = fakeApp(
    { last_round_head: "sha-1", last_progress_agent_watermark: "100" },
    async () => [
      { status: "completed", completionDate: "2024-01-01T00:00:00Z", elementInstanceKeys: ["100"] }, // prior terminal, already consumed
    ],
  );
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 6, huskRetries: 0 } } as any, app as any);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, true, "no instance newer than the watermark ⇒ the current attempt husked pre-registration");
  assertEquals(out.noProgressReason, "husk");
  // The watermark stays where it was — nothing new was consumed.
  const wm = updates.at(-1)?.patch.last_progress_agent_watermark;
  assertEquals(wm, "100", "a pre-registration husk leaves the watermark unchanged");
});

test("progress-check default reader: a NEW terminal attempt past the watermark ⇒ no-advance and ADVANCES the watermark (#789)", async () => {
  // The complement: the current attempt DID register (a `review-round` instance keyed 200, newer than
  // the watermark 100), and it is terminal — a genuine no-advance. The watermark advances to 200 so
  // the NEXT round can tell the attempt after it from this one.
  const handler = await makeUnderTest(async () => "sha-1");
  const { app, updates } = fakeApp(
    { last_round_head: "sha-1", last_progress_agent_watermark: "100" },
    async () => [
      { status: "completed", completionDate: "2024-01-01T00:00:00Z", elementInstanceKeys: ["100"] }, // prior, consumed
      { status: "completed", completionDate: "2024-01-02T00:00:00Z", elementInstanceKeys: ["200"] }, // fresh terminal attempt
    ],
  );
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 6, huskRetries: 0 } } as any, app as any);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, false, "a fresh terminal attempt is a genuine no-advance");
  assertEquals(out.noProgressReason, "no-advance");
  const wm = updates.at(-1)?.patch.last_progress_agent_watermark;
  assertEquals(wm, "200", "consuming a fresh attempt advances the watermark");
});

test("progress-check: a straggler from a SUPERSEDED process instance does NOT write into the re-opened row (process-instance fence #789)", async () => {
  // Copilot #789 (worker.ts:290): after `submitPr` re-opens a PR it clears the per-run fields
  // (including the idempotency stamp) and starts a NEW convergence instance, setting the row's
  // `process_key` to that new instance. An OLD progress-check job from the SUPERSEDED instance can
  // slip past the (now-cleared) replay guard and reach `commit`; writing its stale baseline / status
  // / watermark would clobber the fresh run. The commit re-reads the row's current `process_key` and
  // drops the write when the job's own `processInstanceKey` no longer owns the row.
  const handler = await makeUnderTest(async () => "sha-stale", async () => true);
  const { app, updates } = fakeApp({ last_round_head: "sha-new", process_key: "PI-NEW" });
  const out = await handler(
    // The straggler job belongs to the OLD instance PI-OLD, but the row is now owned by PI-NEW.
    { jobKey: "job-old", processInstanceKey: "PI-OLD", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0 } } as any,
    app as any,
  );
  // The job still ACKs with a computed outcome (its token lives in a terminated instance), but it
  // must persist NOTHING — the fresh run's row is untouched.
  assertEquals(updates.length, 0, "the superseded straggler writes nothing into the re-opened row");
  assertEquals(typeof out.progressed, "boolean", "the straggler still returns an outcome to ACK");
});

test("progress-check: a job whose processInstanceKey OWNS the row still writes normally (fence fails open on match)", async () => {
  // The complement of the fence: when the job's `processInstanceKey` matches the row's current
  // `process_key`, the write proceeds exactly as before — the fence only drops a SUPERSEDED straggler.
  const handler = await makeUnderTest(async () => "sha-2");
  const { app, updates } = fakeApp({ last_round_head: "sha-1", process_key: "PI-CURRENT" });
  const out = await handler(
    { processInstanceKey: "PI-CURRENT", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 2 } } as any,
    app as any,
  );
  assertEquals(out.progressed, true, "the owning job progresses");
  assertEquals(updates.length, 1, "the owning job writes its baseline/park normally");
  assertEquals(updates[0]!.patch.last_round_head, "sha-2");
});

// ── Structural guard over the committed BPMN (no engine) ─────────────────────

const bpmn = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");
const flat = bpmn.replace(/\s+/g, " ");

function flowElement(id: string): string | null {
  const re = new RegExp(
    `<bpmn:sequenceFlow\\b[^>]*?\\bid="${id}"[^>]*?(?:/>|>(?:(?!<bpmn:sequenceFlow\\b).)*?</bpmn:sequenceFlow>)`,
  );
  const m = flat.match(re);
  return m ? m[0] : null;
}

test("persist-round routes through check-progress before the review wait", () => {
  const f = flowElement("f_roundWait");
  assert(f, "f_roundWait flow missing");
  assertStringIncludes(f, 'sourceRef="persist-round"');
  assertStringIncludes(f, 'targetRef="check-progress"');
});

test("check-progress feeds the gw-progress gateway", () => {
  const f = flowElement("f_checkGate");
  assert(f, "f_checkGate flow missing");
  assertStringIncludes(f, 'sourceRef="check-progress"');
  assertStringIncludes(f, 'targetRef="gw-progress"');
  // The task runs the deterministic no-progress guard job.
  assertStringIncludes(flat, 'type="pr.progress-check"');
});

test("gw-progress routes a no-progress round into the husk gate on an explicit progressed = false condition", () => {
  const f = flowElement("f_noProgress");
  assert(f, "f_noProgress flow missing");
  assertStringIncludes(f, 'targetRef="gw-husk"');
  assertStringIncludes(f, "progressed = false");
});

test("gw-husk auto-retries a husk back into review-round, and defaults to the human escalation", () => {
  // #786: a husked round (no commit AND no terminal review-round agent-instance) is re-run onto a
  // healthy worker — bounded by the worker's huskRetries cap — before parking a human. The bound
  // lives in the pr.progress-check worker (app/roundProgress.ts decideProgress), so the gateway only
  // routes on the worker's `huskRetry` output.
  const gw = flat.match(/<bpmn:exclusiveGateway\b[^>]*\bid="gw-husk"[^>]*>/);
  assert(gw, "gw-husk gateway missing");
  assertStringIncludes(gw[0], 'default="f_huskEscalate"');
  const retry = flowElement("f_huskRetry");
  assert(retry, "f_huskRetry flow missing");
  assertStringIncludes(retry, 'sourceRef="gw-husk"');
  assertStringIncludes(retry, 'targetRef="capture-head"');
  assertStringIncludes(retry, "huskRetry = true");
  const esc = flowElement("f_huskEscalate");
  assert(esc, "f_huskEscalate flow missing");
  assertStringIncludes(esc, 'sourceRef="gw-husk"');
  assertStringIncludes(esc, 'targetRef="persist-escalation-noprogress"');
  assert(!/conditionExpression/.test(esc), "the escalate arm is the unconditioned default");
  // The husk-retry re-enters review-round (via capture-head, which re-captures the round-entry head)
  // WITHOUT going through the round-incrementing review wait, so it re-runs the SAME round rather than
  // advancing the counter. capture-head owns f_huskRetry; review-round is entered from f_capture.
  const captureHead = flat.match(/<bpmn:serviceTask\b[^>]*\bid="capture-head"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(captureHead, "capture-head task missing");
  assertStringIncludes(captureHead[0], "<bpmn:incoming>f_huskRetry</bpmn:incoming>");
  const reviewRound = flat.match(/<bpmn:serviceTask\b[^>]*\bid="review-round"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(reviewRound, "review-round task missing");
  // #1023: capture-head → liveness-round → gw-round-live → (f_roundLive) review-round.
  assertStringIncludes(reviewRound[0], "<bpmn:incoming>f_roundLive</bpmn:incoming>");
});

test("capture-head runs BEFORE review-round on EVERY round entry (round-entry head baseline, #786/#789)", () => {
  // The categorical fix for the no-baseline husk: `pr.capture-head` records the head into
  // `roundEntryHead` immediately before `review-round` on ALL four entry paths (Start, review-loop
  // re-enter, human-answer resume, husk auto-retry), so progress-check always has a within-round
  // baseline. This guards the structural invariant that no path reaches review-round without first
  // passing through capture-head.
  const capture = flat.match(/<bpmn:serviceTask\b[^>]*\bid="capture-head"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(capture, "capture-head task missing");
  assertStringIncludes(capture[0], 'type="pr.capture-head"');
  // All four round-entry flows target capture-head, not review-round.
  for (const [id, src] of [
    // Start → lock-wait (acquire → granted; drain-bounded, issue #1318) → capture-head (issue #1316).
    ["f_start", "lock-wait"],
    // wait-review / the timeout reconcile → gw-cap-route → (default) capture-head; the review of the
    // head at the round cap goes to the converge gate instead and dispatches no round (#1876).
    ["f_capRouteLoop", "gw-cap-route"],
    // record-answer → gw-answer-route → (default) capture-head; the assessment-accept arm (#1037)
    // re-checks the gate instead and dispatches no round, so it never reaches capture-head.
    ["f_answerLoop", "gw-answer-route"],
    ["f_huskRetry", "gw-husk"],
  ] as const) {
    const f = flowElement(id);
    assert(f, `${id} flow missing`);
    assertStringIncludes(f, `sourceRef="${src}"`);
    assertStringIncludes(f, 'targetRef="capture-head"');
    assertStringIncludes(capture[0], `<bpmn:incoming>${id}</bpmn:incoming>`);
  }
  // capture-head's single outgoing is the ONLY way into review-round.
  const cap = flowElement("f_capture");
  assert(cap, "f_capture flow missing");
  // #1252: capture-head's single outgoing enters the `gw-capture` transient-retry gate, whose default
  // (resolved) arm is f_capture; its other arms only wait-and-re-enter capture-head or escalate.
  const toGate = flowElement("f_toCaptureGate");
  assert(toGate, "f_toCaptureGate flow missing");
  assertStringIncludes(toGate, 'sourceRef="capture-head"');
  assertStringIncludes(toGate, 'targetRef="gw-capture"');
  assertStringIncludes(capture[0], "<bpmn:outgoing>f_toCaptureGate</bpmn:outgoing>");
  assertStringIncludes(cap, 'sourceRef="gw-capture"');
  // #1023: the round-entry PR-liveness gate sits between capture-head and review-round.
  assertStringIncludes(cap, 'targetRef="liveness-round"');
  const live = flowElement("f_roundLive");
  assert(live, "f_roundLive flow missing");
  assertStringIncludes(live, 'sourceRef="gw-round-live"');
  assertStringIncludes(live, 'targetRef="review-round"');
  const reviewRound = flat.match(/<bpmn:serviceTask\b[^>]*\bid="review-round"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(reviewRound, "review-round task missing");
  assertStringIncludes(reviewRound[0], "<bpmn:incoming>f_roundLive</bpmn:incoming>");
  // review-round is entered ONLY via f_capture — no direct round-entry flow survives.
  for (const id of ["f_start", "f_reviewLoop", "f_answerLoop", "f_huskRetry"]) {
    assert(!reviewRound[0].includes(`<bpmn:incoming>${id}</bpmn:incoming>`), `review-round must not still take ${id} directly`);
  }
});

test("record-answer resets huskRetries on every human resume (Copilot #789)", () => {
  // #789 worker.ts:172: `huskRetries` is a process variable bounding the husk auto-retry chain. Every
  // escalation resume funnels through the SINGLE chokepoint gw-escalated → wait-answer → record-answer
  // → review-round, so record-answer must reset the counter to 0 — otherwise a fresh review attempt
  // after a human intervention inherits a `huskRetries` a prior escalation left at MAX and the next
  // husk escalates immediately with no self-heal. Scoping the reset here bounds the counter to one
  // uninterrupted husk-retry chain.
  const task = flat.match(/<bpmn:serviceTask\b[^>]*\bid="record-answer"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(task, "record-answer task missing");
  assertStringIncludes(task[0], 'source="=0"');
  assertStringIncludes(task[0], 'target="huskRetries"');
  // record-answer is the loop-back into review-round via capture-head (the human-resume chokepoint
  // the reset guards); capture-head re-captures the round-entry head before the re-run.
  assertStringIncludes(task[0], "<bpmn:outgoing>f_toAnswerRoute</bpmn:outgoing>");
  const route = flowElement("f_toAnswerRoute");
  assert(route, "f_toAnswerRoute flow missing");
  assertStringIncludes(route, 'targetRef="gw-answer-route"');
  const loop = flowElement("f_answerLoop");
  assert(loop, "f_answerLoop flow missing");
  assertStringIncludes(loop, 'sourceRef="gw-answer-route"');
  assertStringIncludes(loop, 'targetRef="capture-head"');
});

test("gw-progress default (progress) arm routes to the round-cap guard, then the review wait", () => {
  // After #786/#789 the round-cap guard (gw-guard) moved DOWNSTREAM of progress classification: a
  // progressing round routes gw-progress → gw-guard → (round<max) gw-review-wait, so the round cap
  // gates the NEXT review round only. A husk auto-retry (gw-husk → capture-head) therefore bypasses
  // the cap entirely — a dead-worker husk is re-tried onto a healthy worker even on the final round.
  const gw = flat.match(/<bpmn:exclusiveGateway\b[^>]*\bid="gw-progress"[^>]*>/);
  assert(gw, "gw-progress gateway missing");
  assertStringIncludes(gw[0], 'default="f_progressOk"');
  const ok = flowElement("f_progressOk");
  assert(ok, "f_progressOk flow missing");
  assertStringIncludes(ok, 'targetRef="gw-guard"');
  assert(!/conditionExpression/.test(ok), "the default arm must carry no conditionExpression");
  // The guard's continue arm (not the max-rounds arm) is what re-enters the review wait.
  const guardOk = flowElement("f_guardOk");
  assert(guardOk, "f_guardOk flow missing");
  assertStringIncludes(guardOk, 'sourceRef="gw-guard"');
  assertStringIncludes(guardOk, 'targetRef="gw-review-wait"');
  assert(!/conditionExpression/.test(guardOk), "the guard continue arm is the default (no condition)");
});

test("the round-cap guard is downstream of progress classification, so a husk auto-retry bypasses it (#786/#789)", () => {
  // gw-guard is fed ONLY by the progress arm (f_progressOk), NOT by the addressed/waiting status
  // arms — those now go straight to persist-round. This is the structural guarantee that a husk on
  // the final configured round still reaches gw-husk and gets its bounded retries, instead of being
  // escalated as "max rounds" before it is ever classified.
  const guard = flat.match(/<bpmn:exclusiveGateway\b[^>]*\bid="gw-guard"[^>]*>[\s\S]*?<\/bpmn:exclusiveGateway>/);
  assert(guard, "gw-guard gateway missing");
  assertStringIncludes(guard[0], "<bpmn:incoming>f_progressOk</bpmn:incoming>");
  for (const id of ["f_addressed", "f_waiting", "f_escReenter"]) {
    assert(!guard[0].includes(`<bpmn:incoming>${id}</bpmn:incoming>`), `gw-guard must not sit before progress classification (still takes ${id})`);
  }
  // The max-rounds arm still fires on the round cap, but only AFTER a progressing round.
  const max = flowElement("f_guardMax");
  assert(max, "f_guardMax flow missing");
  assertStringIncludes(max, 'sourceRef="gw-guard"');
  assertStringIncludes(max, 'targetRef="persist-escalation-maxrounds"');
  assertStringIncludes(max, "round &gt;= maxRounds");
  // The husk retry re-enters via capture-head, never touching gw-guard.
  const retry = flowElement("f_huskRetry");
  assert(retry, "f_huskRetry flow missing");
  assertStringIncludes(retry, 'targetRef="capture-head"');
  // (#844: the addressed AND waiting arms detour through the bounded adversarial gate, whose arms all
  // land on persist-round or loop to review-round — never gw-guard.)
  for (const id of ["f_addressed", "f_waiting"]) {
    const f = flowElement(id);
    assert(f, `${id} flow missing`);
    assertStringIncludes(f, 'targetRef="gw-adv-due"');
  }
  for (const id of ["f_advSkip", "f_advClean"]) {
    const f = flowElement(id);
    assert(f, `${id} flow missing`);
    assertStringIncludes(f, 'targetRef="persist-round"');
  }
});

test("the no-progress escalation routes through gw-escalated toward the human wait-answer task", () => {
  // #333: the arm no longer flows UNCONDITIONALLY into wait-answer — it routes through the
  // gw-escalated guard, which parks wait-answer only when the worker opened a real escalation
  // (escalated=true) and otherwise re-enters the loop (never a dead wait with a null question).
  const f = flowElement("f_noprogressGate");
  assert(f, "f_noprogressGate flow missing");
  assertStringIncludes(f, 'sourceRef="persist-escalation-noprogress"');
  assertStringIncludes(f, 'targetRef="gw-escalated"');
  // It opens a real, answerable escalation (blocked status + a concrete question) so it is never a
  // blank-question non-escalation that would wedge the token on the wait.
  const task = flat.match(
    /<bpmn:serviceTask\b[^>]*\bid="persist-escalation-noprogress"[^>]*>.*?<\/bpmn:serviceTask>/,
  );
  assert(task, "persist-escalation-noprogress task missing");
  assertStringIncludes(task[0], 'type="pr.persist-escalation"');
  assertStringIncludes(task[0], 'target="status"');
  assertStringIncludes(task[0], 'target="question"');
  // It must NOT double-record the round persist-round already recorded.
  assertStringIncludes(task[0], 'target="recordRound"');
});

// ── makeDefaultReadHead: the real head reader's branch-ref-over-stale-head.sha preference ─────────
// #786 regression guard: the handler tests inject `readHead`, and app/github.test.ts exercises
// fetchBranchHead in isolation, so nothing pinned the DEFAULT reader's wiring — a change that stopped
// reading the branch ref, or fell back to the PR object's denormalized head.sha, would leave the
// suite green. These drive makeDefaultReadHead with injected fetchers to lock that contract.
async function makeReader(deps: {
  fetchPrHead: (repo: string, n: number | string, token: string) => Promise<{ headRef: string | null; headSha: string | null; baseRef: string | null; headRepo: string | null } | null>;
  fetchBranchHead: (repo: string, branch: string, token: string) => Promise<string | null>;
}) {
  const { makeDefaultReadHead } = await import("../workers/progress-check/worker.ts");
  return makeDefaultReadHead(deps as any);
}

test("makeDefaultReadHead: prefers the atomic branch ref over a stale PR head.sha", async () => {
  let branchReads = 0;
  const read = await makeReader({
    fetchPrHead: async () => ({ headRef: "feat/x", headSha: "stale-denormalized-sha", baseRef: "main", headRepo: "o/r" }),
    fetchBranchHead: async (_r, branch) => {
      branchReads++;
      assertEquals(branch, "feat/x", "the branch ref read targets the PR's head ref");
      return "fresh-atomic-sha";
    },
  });
  assertEquals(await read("o/r", 1), "fresh-atomic-sha", "the branch ref SHA wins over the stale head.sha");
  assertEquals(branchReads, 1, "the branch ref was actually consulted");
});

test("makeDefaultReadHead: a failed branch-ref read fails OPEN to null, never falling back to head.sha", async () => {
  const read = await makeReader({
    fetchPrHead: async () => ({ headRef: "feat/x", headSha: "stale-sha", baseRef: "main", headRepo: "o/r" }),
    fetchBranchHead: async () => {
      throw new Error("ref 404 / transport hiccup");
    },
  });
  assertEquals(await read("o/r", 1), null, "a ref-read failure must not fall back to the denormalized head.sha");
});

test("makeDefaultReadHead: with NO head ref (e.g. detached) falls back to the PR head.sha", async () => {
  let branchReads = 0;
  const read = await makeReader({
    fetchPrHead: async () => ({ headRef: null, headSha: "only-head-sha", baseRef: "main", headRepo: "o/r" }),
    fetchBranchHead: async () => {
      branchReads++;
      return "unused";
    },
  });
  assertEquals(await read("o/r", 1), "only-head-sha", "with no head ref the PR head.sha is the only signal");
  assertEquals(branchReads, 0, "the branch ref is not read when there is no head ref");
});

test("makeDefaultReadHead: an unreadable PR (null) fails OPEN to null", async () => {
  const read = await makeReader({
    fetchPrHead: async () => null,
    fetchBranchHead: async () => "never",
  });
  assertEquals(await read("o/r", 1), null, "a null PR read fails open (the guard treats null as continue)");
});

test("makeDefaultReadHead: a fork PR reads the FORK repo's ref, not the (colliding) base-repo ref (#786)", async () => {
  // A cross-repo PR whose head branch shares a name with a base-repo branch: querying the base repo
  // would read the unrelated base-branch SHA. The reader must target the head branch's OWNING repo.
  const queried: Array<{ repo: string; branch: string }> = [];
  const read = await makeReader({
    fetchPrHead: async () => ({ headRef: "feat/x", headSha: "sha", baseRef: "main", headRepo: "fork-owner/r" }),
    fetchBranchHead: async (repo, branch) => {
      queried.push({ repo, branch });
      return repo === "fork-owner/r" ? "fork-head-sha" : "unrelated-base-sha";
    },
  });
  assertEquals(await read("base-owner/r", 1), "fork-head-sha", "the head ref is resolved in the fork, not the base repo");
  assertEquals(queried, [{ repo: "fork-owner/r", branch: "feat/x" }], "the branch ref read targets the fork repository");
});

test("makeDefaultReadHead: an unresolvable head repository (deleted fork) fails OPEN to null (#786)", async () => {
  let branchReads = 0;
  const read = await makeReader({
    fetchPrHead: async () => ({ headRef: "feat/x", headSha: "sha", baseRef: "main", headRepo: null }),
    fetchBranchHead: async () => {
      branchReads++;
      return "never";
    },
  });
  assertEquals(await read("o/r", 1), null, "a null head repo fails open rather than falling back to the base repo");
  assertEquals(branchReads, 0, "no base-repo branch read is attempted when the head repo is unresolvable");
});

// ── #988: the plugin's IDLE agent-instance status (c8ctl-plugin-nano#318) means "the agent ran" ──
test("progress-check default reader: an IDLE completing attempt (plugin #318 lifecycle) ⇒ no-advance, NOT a false husk (#988)", async () => {
  // Since c8ctl-plugin-nano#318 a finished job leaves its AgentInstance IDLE (no COMPLETED, no
  // completionDate). Reading only terminal statuses mis-classified every no-commit round as a husk,
  // burning MAX_HUSK_RETRIES fresh workers and then escalating "the worker likely died".
  const handler = await makeUnderTest(async () => "sha-1");
  const { app } = fakeApp({ last_round_head: "sha-1" }, async () => [
    {
      status: "IDLE",
      completionDate: null,
      elementInstanceKeys: ["200"],
      metrics: { inputTokens: 10, outputTokens: 10, modelCalls: 3, toolCalls: 2 },
    },
  ]);
  const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 2, huskRetries: 0 } } as any, app as any);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, false, "an IDLE (finished) agent instance is not a husk");
  assertEquals(out.noProgressReason, "no-advance");
});

// ── #988: merged/closed mid-round ends the loop; clean review + red CI routes to fix-ci ─────────
function prStateFixture(over: Record<string, unknown>) {
  return {
    merged: false,
    state: "open",
    mergeStateStatus: "BLOCKED",
    failingChecks: 0,
    failingCheckNames: [],
    totalChecks: 3,
    presentCheckNames: [],
    pendingCheckNames: [],
    checkGateConclusions: {},
    isDraft: false,
    headRefOid: "sha-1",
    mergeQueueEntry: null,
    unresolvedThreads: 0,
    ...over,
  };
}

async function withPrState<T>(state: unknown, fn: () => Promise<T>): Promise<T> {
  readPrStateForTest = async () => state;
  try {
    return await fn();
  } finally {
    readPrStateForTest = undefined;
  }
}

test("progress-check: a PR MERGED mid-round ends the loop (prGone=merged) instead of escalating (#988)", async () => {
  await withPrState(prStateFixture({ merged: true, state: "merged" }), async () => {
    const handler = await makeUnderTest(async () => "sha-1", async () => true);
    const { app, updates } = fakeApp({ last_round_head: "sha-1" });
    const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0 } } as any, app as any);
    assertEquals(out.prGone, "merged");
    assertEquals(out.progressed, true, "never routes to the no-progress escalation");
    assertEquals(out.noProgressQuestion, undefined);
    assertEquals(updates.at(-1)?.patch.status, "merged");
  });
});

// PR #1791 review: a CLOSED read mid-round is terminal only through the close-intent gate — nwf's own
// nudge (an intent present) or a PR reopened since the read must not end the run.
test("progress-check: a CLOSED PR with an nwf close intent, or reopened since the read, is not gone (#1791)", async () => {
  for (const [row, reader] of [
    [{ last_round_head: "sha-1", state: "closed-observed", head: "sha-1", requested_at: "t", updated_at: "t" }, async () => prStateFixture({ state: "closed" })],
    [{ last_round_head: "sha-1" }, (() => { let n = 0; return async () => prStateFixture({ state: n++ === 0 ? "closed" : "open" }); })()],
  ] as const) {
    readPrStateForTest = reader;
    try {
      const handler = await makeUnderTest(async () => "sha-2");
      const { app, updates } = fakeApp(row);
      const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, roundEntryHead: "sha-1" } } as any, app as any);
      assertEquals(out.prGone, "");
      assertEquals(updates.some((u) => u.patch.status === "abandoned"), false);
    } finally {
      readPrStateForTest = undefined;
    }
  }
});

// PR #1864 review: a CLOSED snapshot whose confirming re-read is MERGED ends as merged, not as open.
test("progress-check: a CLOSED read refreshed to MERGED takes the merged exit (#1864)", async () => {
  let n = 0;
  readPrStateForTest = async () => prStateFixture(n++ === 0 ? { state: "closed" } : { state: "closed", merged: true });
  try {
    const handler = await makeUnderTest(async () => "sha-2");
    const { app, updates } = fakeApp({ last_round_head: "sha-1" });
    const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, roundEntryHead: "sha-1" } } as any, app as any);
    assertEquals(out.prGone, "merged");
    assertEquals(updates.some((u) => u.patch.status === "abandoned"), false);
  } finally {
    readPrStateForTest = undefined;
  }
});

// PR #2101 review: a confirming re-read that throws fails open like the first read; it never fails the job.
test("progress-check: a CLOSED read whose confirming re-read throws fails open (#2101)", async () => {
  let n = 0;
  readPrStateForTest = async () => {
    if (n++ > 0) throw new Error("down");
    return prStateFixture({ state: "closed" });
  };
  try {
    const handler = await makeUnderTest(async () => "sha-2");
    const { app, updates } = fakeApp({ last_round_head: "sha-1" });
    const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, roundEntryHead: "sha-1" } } as any, app as any);
    assertEquals(n, 2);
    assertEquals(out.prGone, "");
    assertEquals(updates.some((u) => u.patch.status === "abandoned"), false);
  } finally {
    readPrStateForTest = undefined;
  }
});

test("progress-check: an OPEN PR always emits cleared route flags (no stale ciRed/prGone) (#988)", async () => {
  await withPrState(prStateFixture({}), async () => {
    const handler = await makeUnderTest(async () => "sha-2");
    const { app } = fakeApp({ last_round_head: "sha-1" });
    const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, roundEntryHead: "sha-1" } } as any, app as any);
    assertEquals(out.progressed, true);
    assertEquals(out.ciRed, false);
    assertEquals(out.prGone, "");
  });
});

test("progress-check: a no-advance round with a clean review but red CI routes to fix-ci, not a human (#988)", async () => {
  await withPrState(prStateFixture({ failingChecks: 1, failingCheckNames: ["generation-drift"] }), async () => {
    const handler = await makeUnderTest(async () => "sha-1", async () => true);
    const { app } = fakeApp({ last_round_head: "sha-1" });
    const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0, ciFixRound: 0 } } as any, app as any);
    assertEquals(out.progressed, false);
    assertEquals(out.huskRetry, false);
    assertEquals(out.ciRed, true);
    assertEquals(out.failingChecksList, "generation-drift");
    assertEquals(out.noProgressQuestion, undefined, "no human escalation question");
  });
});

test("progress-check: red CI with the fix budget spent, or unresolved threads, still escalates (#988)", async () => {
  for (const [state, ciFixRound] of [
    [prStateFixture({ failingChecks: 1, failingCheckNames: ["x"] }), 2],
    [prStateFixture({ failingChecks: 1, failingCheckNames: ["x"], unresolvedThreads: 1 }), 0],
  ] as const) {
    await withPrState(state, async () => {
      const handler = await makeUnderTest(async () => "sha-1", async () => true);
      const { app } = fakeApp({ last_round_head: "sha-1" });
      const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0, ciFixRound } } as any, app as any);
      assertEquals(out.ciRed, false);
      assertEquals(out.noProgressReason, "no-advance");
    });
  }
});

test("convergence-loop BPMN: gw-progress ends on prGone and gw-husk routes ciRed to senior:fix-ci (#988)", () => {
  const xml = readFileSync(new URL("../resources/processes/convergence-loop.bpmn", import.meta.url), "utf8");
  assertStringIncludes(xml, 'sourceRef="gw-progress" targetRef="lock-release-gone"');
  assertStringIncludes(xml, '=prGone = "merged" or prGone = "closed"');
  assertStringIncludes(xml, 'sourceRef="gw-husk" targetRef="liveness-fixci"');
  assertStringIncludes(xml, 'sourceRef="gw-fixci-live" targetRef="converge-fix-ci"');
  assertStringIncludes(xml, "=ciRed = true");
  assertStringIncludes(xml, 'sourceRef="converge-fix-ci-settle" targetRef="gw-fixci-result"');
  assertStringIncludes(xml, 'sourceRef="gw-fixci-result" targetRef="gw-guard"'); // #2096: a merged-PR no-op leaves first
  assert(/id="converge-fix-ci"[\s\S]*?type="senior:fix-ci"/.test(xml), "converge-fix-ci is a senior:fix-ci agent task");
});

test("progress-check: an addressed no-advance round on a converged head (0 threads, green) routes to merge, not a human (#1018)", async () => {
  await withPrState(prStateFixture({ unresolvedThreads: 0, failingChecks: 0 }), async () => {
    const handler = await makeUnderTest(async () => "sha-1", async () => true);
    const { app } = fakeApp({ last_round_head: "sha-1" });
    const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0, roundEntryHead: "sha-1" } } as any, app as any);
    assertEquals(out.progressed, false);
    assertEquals(out.huskRetry, false);
    assertEquals(out.convergedHead, true);
    assertEquals(out.ciRed, false);
    assertEquals(out.noProgressQuestion, undefined, "no human escalation question");
  });
});

test("progress-check: logs its routing decision with the PR-state read outcome (#1032)", async () => {
  for (const [state, read] of [[prStateFixture({ unresolvedThreads: 0, failingChecks: 0 }), "ok"], [null, "failed"]] as const) {
    await withPrState(state, async () => {
      const handler = await makeUnderTest(async () => "sha-1", async () => true);
      const { app } = fakeApp({ last_round_head: "sha-1" });
      const logs: { msg: string; meta: Record<string, unknown> }[] = [];
      app.log.info = ((msg: string, meta: Record<string, unknown>) => logs.push({ msg, meta })) as never;
      const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0, roundEntryHead: "sha-1" } } as any, app as any);
      const entry = logs.find((l) => l.msg === "progress-check decision");
      assert(entry, `decision must be logged: ${JSON.stringify(logs)}`);
      assertEquals(entry!.meta.prStateRead, read);
      assertEquals(entry!.meta.convergedHead, out.convergedHead);
      assertEquals(entry!.meta.progressed, false);
      assertEquals(entry!.meta.huskRetry, false);
      // The converged-head route omits `noProgressReason`; the log must still carry the reason.
      if (out.convergedHead) assertEquals(entry!.meta.reason, "no-advance");
    });
  }
});

test("progress-check: the same no-advance round with an open thread still escalates (#1018)", async () => {
  await withPrState(prStateFixture({ unresolvedThreads: 1, failingChecks: 0 }), async () => {
    const handler = await makeUnderTest(async () => "sha-1", async () => true);
    const { app } = fakeApp({ last_round_head: "sha-1" });
    const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 3, huskRetries: 0, roundEntryHead: "sha-1" } } as any, app as any);
    assertEquals(out.convergedHead, false);
    assertEquals(out.noProgressReason, "no-advance");
    assertStringIncludes(String(out.noProgressQuestion), "PR head did not advance");
  });
});

test("convergedHeadRoute: only 0 open threads and no red check route to merge (#1018)", () => {
  const base = { failingChecks: 0, failingCheckNames: [], unresolvedThreads: 0 };
  assertEquals(convergedHeadRoute(base), true);
  assertEquals(convergedHeadRoute({ ...base, unresolvedThreads: 1 }), false);
  assertEquals(convergedHeadRoute({ ...base, unresolvedThreads: -1 }), false);
  assertEquals(convergedHeadRoute({ ...base, failingChecks: 1 }), false);
  assertEquals(convergedHeadRoute(null), false);
});

test("convergence-loop BPMN: gw-husk routes convergedHead to the converge gate (#1018)", () => {
  const xml = readFileSync(new URL("../resources/processes/convergence-loop.bpmn", import.meta.url), "utf8");
  assertStringIncludes(xml, 'sourceRef="gw-husk" targetRef="check-converge"');
  assertStringIncludes(xml, "=convergedHead = true");
});

test("convergence-loop BPMN: persist-round promotes the review-stale status to process scope (#1018)", () => {
  // A stale/missing review on the converge gate re-enters persist-round → check-progress. The
  // `review-stale` status must reach PROCESS scope, or check-progress reads the prior `addressed`
  // status and mis-classifies the re-entry as a no-advance/husk round instead of parking.
  const xml = readFileSync(new URL("../resources/processes/convergence-loop.bpmn", import.meta.url), "utf8");
  const persist = /<bpmn:serviceTask id="persist-round"[\s\S]*?<\/bpmn:serviceTask>/.exec(xml)?.[0] ?? "";
  assertStringIncludes(persist, '<zeebe:output source="=status" target="status" />');
});

test("progress-check: parking on waiting_review promotes the first-push draft AFTER the park write (#846)", async () => {
  const calls: { repo: string; n: number; updatesBefore: number }[] = [];
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  promoteDraftForTest = async (repo, n) => {
    calls.push({ repo, n, updatesBefore: updates.length });
    return "promoted";
  };
  try {
    const handler = await makeUnderTest(
      async () => "sha-2",
      async () => ({ work: true, consumedKey: "9" }),
    );
    await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "waiting", repo: "o/r", prNumber: 1 } } as any, app as any);
    assertEquals(updates[0]!.patch.status, "waiting_review");
    assertEquals(calls, [{ repo: "o/r", n: 1, updatesBefore: 1 }], "promoted once, after the park was written");
  } finally {
    promoteDraftForTest = undefined;
  }
});

test("progress-check: a failing draft promotion never blocks the park (#846)", async () => {
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  promoteDraftForTest = async () => {
    throw new Error("boom");
  };
  try {
    const handler = await makeUnderTest(
      async () => "sha-2",
      async () => ({ work: true, consumedKey: "9" }),
    );
    const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "waiting", repo: "o/r", prNumber: 1 } } as any, app as any);
    assertEquals(out.progressed, true);
    assertEquals(updates[0]!.patch.status, "waiting_review");
  } finally {
    promoteDraftForTest = undefined;
  }
});

test("progress-check: a round that escalates (no park) never promotes the draft (#846)", async () => {
  let called = 0;
  promoteDraftForTest = async () => {
    called++;
    return "promoted";
  };
  try {
    const handler = await makeUnderTest(async () => "sha-1", async () => null);
    const { app } = fakeApp({ last_round_head: "sha-1" });
    const out = await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, roundEntryHead: "sha-1" } } as any, app as any);
    assertEquals(out.progressed, false);
    assertEquals(called, 0);
  } finally {
    promoteDraftForTest = undefined;
  }
});

test("progress-check: the promoter's stillOwns re-checks run ownership (#846 review)", async () => {
  const owns: boolean[] = [];
  const { app } = fakeApp({ last_round_head: "sha-1", process_key: "pik" });
  promoteDraftForTest = async (_repo, _n, stillOwns) => {
    owns.push(await stillOwns());
    return "not-applicable";
  };
  try {
    const handler = await makeUnderTest(
      async () => "sha-2",
      async () => ({ work: true, consumedKey: "9" }),
    );
    await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "waiting", repo: "o/r", prNumber: 1 } } as any, app as any);
    await handler({ processInstanceKey: "other", variables: { prKey: "o/r#1", status: "waiting", repo: "o/r", prNumber: 1 } } as any, app as any);
    assertEquals(owns, [true]);
  } finally {
    promoteDraftForTest = undefined;
  }
});

test("progress-check: a cancelled run (unchanged process key, instance TERMINATED) never promotes the draft (#846 review)", async () => {
  const owns: boolean[] = [];
  promoteDraftForTest = async (_repo, _n, stillOwns) => {
    owns.push(await stillOwns());
    return "not-applicable";
  };
  try {
    const handler = await makeUnderTest(
      async () => "sha-2",
      async () => ({ work: true, consumedKey: "9" }),
    );
    for (const state of ["TERMINATED", "THROW"]) {
      const { app } = fakeApp({ last_round_head: "sha-1", process_key: "pik" });
      app.engine.searchProcessInstances = async (q: { processInstanceKeys: string[] }) => {
        if (state === "THROW") throw new Error("engine unreachable");
        return q.processInstanceKeys.map((k) => ({ processInstanceKey: k, state }));
      };
      await handler({ processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "waiting", repo: "o/r", prNumber: 1 } } as any, app as any);
    }
    assertEquals(owns, [false, false]);
  } finally {
    promoteDraftForTest = undefined;
  }
});

test("makeDefaultReadHead: throwOnError surfaces PR and branch-ref read errors instead of a silent null (#1505)", async () => {
  const boom = () => Promise.reject(new Error("gh: HTTP 502"));
  const prErr = await makeReader({ fetchPrHead: boom, fetchBranchHead: async () => "x" });
  await rejects(prErr("o/r", 1, undefined, { throwOnError: true }), /HTTP 502/);
  assertEquals(await prErr("o/r", 1), null);
  const refErr = await makeReader({ fetchPrHead: async () => ({ headRef: "b", headRepo: "o/r", headSha: "s" }), fetchBranchHead: boom });
  await rejects(refErr("o/r", 1, undefined, { throwOnError: true }), /HTTP 502/);
  assertEquals(await refErr("o/r", 1), null);
});

test("progress-check: findings reviewed before this run's first round was persisted still count (#1869 review)", async () => {
  // `rounds.started_at` is stamped after the agent finishes, so it is no run boundary. With no earlier
  // run, every finding on the PR belongs to this run and a four-head same-file streak escalates.
  const file = "src/hot.ts";
  const handler = await makeUnderTest(
    async () => "sha-2",
    async () => true,
    undefined,
    async () => churnHistory(4, file), // Jan 1..4
    async () => [{ roundNo: 1, at: "2026-01-03T12:00:00Z" }], // this run's first round persisted mid-streak
  );
  const { app } = fakeApp({ last_round_head: "sha-1", churn_escalated_round: null });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 2, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(out.noProgressReason, "churn");
});

for (const failing of ["rounds", "escalations"] as const) {
  test(`progress-check: a failed ${failing} read skips churn detection instead of dropping its boundary (#1869 review)`, async () => {
    const file = "src/hot.ts";
    let findingsRead = false;
    const handler = await makeUnderTest(
      async () => "sha-2",
      async () => true,
      undefined,
      async () => {
        findingsRead = true;
        return churnHistory(4, file);
      },
      failing === "rounds" ? async () => { throw new Error("db down"); } : async () => [],
      failing === "escalations" ? async () => { throw new Error("db down"); } : async () => [],
    );
    const { app } = fakeApp({ last_round_head: "sha-1", churn_escalated_round: null });
    const out = await handler(
      { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 5, huskRetries: 0 } } as any,
      app as any,
    );
    assertEquals(out.progressed, true);
    assertEquals(out.noProgressReason, undefined);
    assertEquals(findingsRead, false, "no findings read once a boundary read failed");
  });
}

test("progress-check: findings are read from the target resolved from prKey when repo/prNumber are absent (#1869 review)", async () => {
  const file = "src/hot.ts";
  let target = "";
  const handler = await makeUnderTest(
    async () => "sha-2",
    async () => true,
    undefined,
    async (repo: string, n: number) => {
      target = `${repo}#${n}`;
      return churnHistory(4, file);
    },
  );
  const { app } = fakeApp({ last_round_head: "sha-1", churn_escalated_round: null });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", round: 5, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(target, "o/r#1");
  assertEquals(out.noProgressReason, "churn");
});

// ── `waiting` on an already-reviewed head (issue #1880) ──────────────────────────────────────────

const REVIEWED: ReviewedHeadView = {
  reviewCommit: "sha-2",
  openThreads: [{ path: "src/a.ts", body: "Bound this wait." }, { path: null, body: "Add a test." }],
};

async function runWaiting(view: ReviewedHeadView | null, vars: Record<string, unknown> = {}) {
  readReviewedHeadForTest = async () => view;
  try {
    const handler = await makeUnderTest(async () => "sha-2", async () => ({ work: true, consumedKey: "9" }));
    const { app, updates } = fakeApp({ last_round_head: "sha-1" });
    const out = await handler(
      // biome-ignore lint/suspicious/noExplicitAny: test-only job double.
      { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "waiting", repo: "o/r", prNumber: 1, roundEntryHead: "sha-2", waitingRerunCapable: true, ...vars } } as any,
      // biome-ignore lint/suspicious/noExplicitAny: test-only app double.
      app as any,
    );
    return { out, updates };
  } finally {
    readReviewedHeadForTest = undefined;
  }
}

test("progress-check #1880: a waiting round on a reviewed head with open threads re-runs once with the threads, without a review request", async () => {
  const { out, updates } = await runWaiting(REVIEWED);
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, false);
  assertEquals(out.waitingRerun, true);
  assertEquals(out.waitingRerunHead, "sha-2");
  assertStringIncludes(String(out.waitingRerunBrief), "`src/a.ts`: Bound this wait.");
  assertStringIncludes(String(out.waitingRerunBrief), "2. Add a test.");
  assertEquals(updates.at(-1)!.patch.status, "converging", "a re-run must not park on waiting_review (no review request)");
});

test("progress-check #1880: the second waiting round on the same reviewed head escalates", async () => {
  const { out, updates } = await runWaiting(REVIEWED, { waitingRerunHead: "sha-2" });
  assertEquals(out.progressed, false);
  assertEquals(out.huskRetry, false);
  assertEquals(out.waitingRerun, undefined);
  assertEquals(out.noProgressReason, "waiting-reviewed-head");
  assertStringIncludes(String(out.noProgressQuestion), "2 review thread(s) still open");
  assert(updates.every((u) => u.patch.status !== "waiting_review"), "an escalation must not park for another review");
});

test("progress-check #1880: waiting stays a plain review wait when the head is unreviewed, threads are closed, or the read fails", async () => {
  for (const view of [
    { ...REVIEWED, reviewCommit: "sha-1" },
    { ...REVIEWED, openThreads: [] },
    { ...REVIEWED, reviewCommit: null },
    null,
  ]) {
    const { out, updates } = await runWaiting(view);
    assertEquals(out.progressed, true, JSON.stringify(view));
    assertEquals(updates.at(-1)!.patch.status, "waiting_review");
  }
  // A round that pushed (head moved past the round-entry head) is not waiting on the reviewed head.
  const { out } = await runWaiting(REVIEWED, { roundEntryHead: "sha-0" });
  assertEquals(out.progressed, true);
});

test("progress-check #1880: a legacy definition without waitingRerunCapable keeps the plain review wait", async () => {
  const { out, updates } = await runWaiting(REVIEWED, { waitingRerunCapable: undefined });
  assertEquals(out.progressed, true);
  assertEquals(out.waitingRerun, undefined);
  assertEquals(updates.at(-1)!.patch.status, "waiting_review");
});

test("waitingOnReviewedHead / waitingRerunRoute (#1880)", () => {
  assertEquals(waitingOnReviewedHead("waiting", "h", "h", { reviewCommit: "h", openThreads: [{ path: null, body: "x" }] }), true);
  assertEquals(waitingOnReviewedHead("addressed", "h", "h", { reviewCommit: "h", openThreads: [{ path: null, body: "x" }] }), false);
  assertEquals(waitingOnReviewedHead("waiting", "", "h", { reviewCommit: "h", openThreads: [{ path: null, body: "x" }] }), false);
  assertEquals(waitingRerunRoute(null, "h"), "rerun");
  assertEquals(waitingRerunRoute("g", "h"), "rerun");
  assertEquals(waitingRerunRoute("h", "h"), "escalate");
});

// ── After churn (issue #1871) ────────────────────────────────────────────────

test("progress-check: a SECOND churn on the same file asks simplify / stated limit / split — no plain retry (#1871)", async () => {
  const file = "src/core/redact.ts";
  const { churnQuestion } = await import("./roundChurn.ts");
  // The earlier churn escalation on this file was answered before the new window (Jan 1..4).
  const earlier = { askedAt: "2025-12-20T00:00:00Z", answeredAt: "2025-12-21T00:00:00Z", question: churnQuestion(file, 4, 9) };
  const handler = await makeUnderTest(async () => "sha-2", async () => true, undefined, async () => churnHistory(4, file), undefined, async () => [earlier]);
  const { app } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 9, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(out.noProgressReason, "churn");
  const q = String(out.noProgressQuestion);
  assertStringIncludes(q, "ALREADY churned");
  assertStringIncludes(q, "SIMPLIFY");
  assertStringIncludes(q, "ACCEPT A STATED LIMIT");
  assertStringIncludes(q, "SPLIT the rest into a follow-up issue");
  // An earlier churn on ANOTHER file keeps the first-churn question.
  const other = await makeUnderTest(async () => "sha-2", async () => true, undefined, async () => churnHistory(4, file), undefined, async () => [
    { ...earlier, question: churnQuestion("src/other.ts", 4, 9) },
  ]);
  const out2 = await other(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 9, huskRetries: 0 } } as any,
    fakeApp({ last_round_head: "sha-1" }).app as any,
  );
  assert(!String(out2.noProgressQuestion).includes("ALREADY churned"), "first churn on this file");
});

test("progress-check: a finding answered as outside a stated limit does not start a churn escalation (#1871)", async () => {
  const file = "src/core/redact.ts";
  const h = churnHistory(4, file);
  const comments = [
    ...h.comments.map((c, i) => ({ ...c, id: i + 1 })),
    { path: file, commit: "head-4", createdAt: "2026-01-04T01:00:00Z", author: "pr-author", isReply: true, id: 99, inReplyTo: 4, scopeLimit: true },
  ];
  const handler = await makeUnderTest(async () => "sha-2", async () => true, undefined, async () => ({ prAuthor: "pr-author", comments }));
  const { app, updates } = fakeApp({ last_round_head: "sha-1" });
  const out = await handler(
    { processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "addressed", repo: "o/r", prNumber: 1, round: 6, huskRetries: 0 } } as any,
    app as any,
  );
  assertEquals(out.progressed, true);
  assertEquals(out.noProgressReason, undefined);
  assertEquals(updates.at(-1)!.patch.status, "waiting_review");
});

test("decideProgress: a no-result round whose completing instance is terminal or absent escalates immediately at ANY retry count (issue #824 policy)", () => {
  // SPEC.md "Convergence: no-result rounds": permanent policy, no retry for terminal/absent reads.
  for (const observed of [true, null, undefined] as const) {
    for (const retries of [0, 1, MAX_HUSK_RETRIES - 1, MAX_HUSK_RETRIES]) {
      const d = decideProgress("addressed", "sha-1", "sha-1", 2, observed, retries);
      assertEquals(d.progressed, false);
      assertEquals(d.huskRetry, false, `observed=${observed} retries=${retries} must not retry`);
      assertEquals(d.huskRetries, 0);
      assertEquals(d.reason, "no-advance");
      assert(d.question, "the escalation carries a question");
    }
  }
});
