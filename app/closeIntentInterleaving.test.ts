// Issue #1782 / PR #1791: a seeded property test over the WHOLE close-intent state machine. Instead of one
// hand-written test per supersession race, it drives close attempts (requestClose → gh close →
// confirmClosed → guarded gh reopen → completeNudge, or a failed close → settleCloseIntent), OPEN
// reconciliation (observeOpen), CLOSED recovery (reopenNwfClosed), terminal checks (closedPrIsGone) and
// head pushes in random orders against a simulated GitHub PR. The OPEN/CLOSED re-read callbacks run more
// random steps while they are awaited, so read-then-act races are exercised too. After every step it
// asserts the invariants:
//   1. a newer completed nudge's head is never overwritten by an older attempt's head;
//   2. a PR nwf closed always keeps its recovery evidence (an intent; once confirmed, closed-observed with
//      the close evidence);
//   3. at most one nudge is live: a close request never succeeds over an existing intent, and nwf never
//      closes an already-closed PR;
//   4. no false abandonment: every close here is nwf's own, so closedPrIsGone never says gone.
// Deterministic: a fixed set of seeds drives a seeded PRNG.
import { mock, test } from "node:test";
import { closeIntentDb } from "../test/closeIntentDb.ts";
import {
  CLOSE_REQUEST_LEASE_MS,
  closedPrIsGone,
  closeIntentGuard,
  completeNudge,
  confirmClosed,
  observeOpen,
  readCloseIntent,
  recordCompletedToggleNudge,
  reopenNwfClosed,
  requestClose,
  settleCloseIntent,
} from "./closeIntent.ts";

const KEY = "o/r#1";
const OWNER = "p1";
const LIVE = { trackingRelation: "pull_requests__tracking", terminalStatuses: ["abandoned", "merged"] };

function prng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
}

type Phase = "request" | "close" | "confirm" | "reopen" | "complete" | "done";
interface Attempt {
  n: number;
  id: string;
  head: string;
  phase: Phase;
  requestedAtMs: number;
  closedAtMs: number;
  eventId: number;
  /** Order of the successful close request (0 = none): "newer" means requested later. */
  reqSeq: number;
  /** Its close landed after the request lease. */
  late?: boolean;
}

async function runSeed(seed: number, steps: number): Promise<void> {
  const rnd = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const { data, pr } = closeIntentDb([{ pr_key: KEY, process_key: OWNER }]);
  // The DB timestamps (`now()`) and the lease checks read ONE mocked clock.
  const clock = () => Date.now();
  let headN = 1;
  let head = "h1";
  // The simulated GitHub PR: which attempt's close it is under (null = open), and whether it was confirmed.
  let closedBy: Attempt | null = null;
  let confirmed = false;
  let eventIds = 0;
  let reqSeqs = 0;
  // A late close (see "close") has no evidence until its confirmation lands: the lease is the design's
  // bound, so until then an evidence-less closed PR is outside invariants 2 and 4.
  let lateUnconfirmed = false;
  let abandoned = false;
  const attempts: Attempt[] = [];
  // The request order of the attempt whose head the row records, among attempts whose nudge really ran.
  let recordedN = 0;
  const reopenedOn = new Set<number>();
  const trace: string[] = [];
  const fail = (msg: string): never => {
    throw new Error(`seed ${seed}: ${msg}\ntrace:\n  ${trace.join("\n  ")}`);
  };

  const reopenGh = (by: Attempt): void => {
    reopenedOn.add(by.n);
    closedBy = null;
    confirmed = false;
    lateUnconfirmed = false;
  };

  async function check(): Promise<void> {
    const intent = await readCloseIntent(data, KEY);
    const closer = closedBy;
    if (closer !== null) {
      if (intent === null && !lateUnconfirmed) fail(`PR closed by attempt ${closer.n} but its intent is gone (recovery evidence lost)`);
      if (confirmed && (intent?.state !== "closed-observed" || intent.closed_since_ms === null)) fail(`confirmed close of attempt ${closer.n} lost its evidence: ${JSON.stringify(intent)}`);
    }
    const recorded = pr(KEY)?.fresh_head_run_head;
    if (typeof recorded === "string") {
      const candidates = attempts.filter((a) => a.head === recorded && reopenedOn.has(a.n)).map((a) => a.reqSeq);
      if (candidates.length === 0) fail(`recorded head ${recorded} belongs to no nudge that ran`);
      const best = Math.max(...candidates);
      if (best < recordedN) fail(`newer head (request #${recordedN}) overwritten by ${recorded} (request #${best}; nudged ${[...reopenedOn]})`);
      recordedN = best;
    }
  }

  // Invariant 1b: a nudge that COMPLETES and is the newest nudge that ran (by request order) must have its
  // head recorded — an older, superseded completion must never make it skip its own record (PR #1791).
  const assertRecordedIfNewest = (a: Attempt): void => {
    if (attempts.some((o) => o !== a && reopenedOn.has(o.n) && o.reqSeq > a.reqSeq)) return;
    const recorded = pr(KEY)?.fresh_head_run_head;
    if (recorded !== a.head) fail(`newest completed nudge ${a.id} (request #${a.reqSeq}) left its head ${a.head} unrecorded (row: ${String(recorded)})`);
  };

  async function stepAttempt(a: Attempt): Promise<void> {
    switch (a.phase) {
      case "request": {
        // The nudge reads the PR's CURRENT head when it decides to close.
        a.head = head;
        const before = await readCloseIntent(data, KEY);
        const ok = await requestClose(data, KEY, a.head, { owner: OWNER, requireLiveOwner: LIVE, requestId: a.id });
        if (ok && before !== null) fail(`attempt ${a.n} requested a close over a live intent`);
        a.requestedAtMs = clock();
        if (ok) a.reqSeq = ++reqSeqs;
        a.phase = ok ? "close" : "done";
        return;
      }
      case "close": {
        // A close normally lands inside the request lease. Past it, it either never lands, or (rarely)
        // lands LATE, after OPEN reconciliation may already have dropped the request as never-closed.
        const late = clock() - a.requestedAtMs >= CLOSE_REQUEST_LEASE_MS;
        if (rnd() < 0.15 || (late && rnd() < 0.5)) {
          await settleCloseIntent(data, KEY, a.head, ["close-requested"], a.id);
          a.phase = "done";
          return;
        }
        if (closedBy !== null && ((closedBy as Attempt).late || late)) {
          // A close on an already-closed PR is a GitHub no-op; the attempt drops its disproven request. Only
          // a late close (past the lease) can meet a closed PR — two in-lease closes are two live nudges.
          await settleCloseIntent(data, KEY, a.head, ["close-requested"], a.id);
          a.phase = "done";
          return;
        }
        if (closedBy !== null) fail(`attempt ${a.n} closes a PR already closed by attempt ${(closedBy as Attempt).n} (two live nudges)`);
        closedBy = a;
        confirmed = false;
        lateUnconfirmed = late;
        a.late = late;
        a.closedAtMs = clock();
        a.eventId = ++eventIds;
        a.phase = "confirm";
        return;
      }
      case "confirm": {
        await confirmClosed(data, KEY, a.head, { closedSinceMs: a.closedAtMs, closedEventId: a.eventId }, a.id);
        // The confirmation carries valid evidence of the close that holds the PR: from here it must be
        // kept, whatever the call returned.
        if (closedBy === a) {
          confirmed = true;
          lateUnconfirmed = false;
        }
        a.phase = "reopen";
        return;
      }
      case "reopen": {
        const guard = closeIntentGuard(data, KEY, a.head, ["closed-observed"], LIVE, a.id);
        if ((await guard()) && closedBy === a) {
          reopenGh(a);
          a.phase = "complete";
        } else a.phase = "done";
        return;
      }
      case "complete":
        if (await completeNudge(data, KEY, a.head, ["closed-observed"], a.id)) assertRecordedIfNewest(a);
        a.phase = "done";
        return;
      case "done":
        return;
    }
  }

  // One random step; `depth` > 0 runs inside an awaited GitHub re-read.
  async function step(depth: number): Promise<void> {
    const live = attempts.filter((a) => a.phase !== "done");
    const r = rnd();
    if (r < 0.15 && attempts.length < 8) {
      const n = attempts.length + 1;
      const a: Attempt = { n, id: `A${n}`, head, phase: "request", requestedAtMs: 0, closedAtMs: 0, eventId: 0, reqSeq: 0 };
      attempts.push(a);
      trace.push(`${"  ".repeat(depth)}spawn ${a.id} on ${head}`);
      return;
    }
    if (r < 0.55 && live.length > 0) {
      const a = pick(live);
      trace.push(`${"  ".repeat(depth)}${a.id}.${a.phase}`);
      await stepAttempt(a);
      return;
    }
    if (r < 0.62) {
      head = `h${++headN}`;
      trace.push(`${"  ".repeat(depth)}push ${head}`);
      return;
    }
    if (r < 0.66 && closedBy === null) {
      // A standalone toggle/ready nudge on the open PR completes now: it is the newest nudge.
      const n = attempts.length + 1;
      const t: Attempt = { n, id: `T${n}`, head, phase: "done", requestedAtMs: clock(), closedAtMs: 0, eventId: 0, reqSeq: ++reqSeqs };
      attempts.push(t);
      reopenedOn.add(n);
      trace.push(`${"  ".repeat(depth)}toggle ${t.id} on ${head}`);
      await recordCompletedToggleNudge(data, KEY, head);
      assertRecordedIfNewest(t);
      return;
    }
    if (r < 0.7) {
      const dt = Math.floor(rnd() * CLOSE_REQUEST_LEASE_MS * 0.6);
      mock.timers.tick(dt);
      trace.push(`${"  ".repeat(depth)}tick +${dt}`);
      return;
    }
    const nested = async (): Promise<void> => {
      if (depth === 0) for (let i = Math.floor(rnd() * 3); i > 0; i--) await step(depth + 1);
    };
    if (closedBy === null) {
      trace.push(`${"  ".repeat(depth)}observeOpen`);
      const late = rnd() < 0.5;
      await observeOpen(
        data,
        KEY,
        async () => {
          const early = closedBy === null;
          await nested();
          return late ? closedBy === null : early;
        },
        clock(),
      );
      return;
    }
    if (r < 0.85) {
      trace.push(`${"  ".repeat(depth)}recover`);
      const intent = await readCloseIntent(data, KEY);
      if (intent === null) return;
      const ok = await reopenNwfClosed(
        data,
        intent,
        async (_r, _n, _since, _ev, stillOwns) => {
          await nested();
          const closer = closedBy;
          if (closer === null || !(stillOwns ? await stillOwns() : true)) return false;
          reopenGh(closer);
          return true;
        },
        "o/r",
        1,
        LIVE,
      );
      const owner = attempts.find((x) => x.id === intent.request_id);
      if (ok && owner !== undefined && pr(KEY)?.fresh_head_run_head !== undefined) assertRecordedIfNewest(owner);
      return;
    }
    trace.push(`${"  ".repeat(depth)}gone?`);
    const gone = await closedPrIsGone(
      data,
      KEY,
      async () => {
        await nested();
        return closedBy !== null;
      },
      OWNER,
    );
    if (gone && !lateUnconfirmed) fail("closedPrIsGone abandoned a PR nwf itself closed");
    if (gone) abandoned = true; // the run ends here (only reachable inside a late close's evidence-less window)
  }

  for (let i = 0; i < steps; i++) {
    await step(0);
    if (abandoned) return;
    await check();
  }
  // Drain: finish every attempt and recover, so a stranded close is caught too.
  for (let i = 0; i < 40 && (attempts.some((a) => a.phase !== "done") || closedBy !== null); i++) {
    const live = attempts.filter((a) => a.phase !== "done");
    if (live.length > 0) {
      trace.push(`drain ${live[0].id}.${live[0].phase}`);
      await stepAttempt(live[0]);
    }
    else {
      const intent = await readCloseIntent(data, KEY);
      if (intent === null) fail("PR left closed by nwf with no intent");
      else if (!(await reopenNwfClosed(data, intent, async (_r, _n, _s, _e, g) => { const c = closedBy; if (c === null || !(g ? await g() : true)) return false; reopenGh(c); return true; }, "o/r", 1, LIVE))) fail(`PR left closed by nwf and unrecoverable: ${JSON.stringify(intent)}`);
    }
    await check();
  }
  if (closedBy !== null) fail("PR left closed by nwf");
}

test("closeIntent interleavings: invariants hold across random request/confirm/settle/nudge/head orders", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00.000Z") });
  try {
    for (let seed = 1; seed <= 3000; seed++) await runSeed(seed, 80);
  } finally {
    mock.timers.reset();
  }
});
