// Issue #1782 / PR #1791 review: a property (interleaving) test of the close-intent state machine.
// Instead of point-testing each supersession race, it drives close nudges (request → GitHub close →
// confirm → reopen), toggle nudges (supersede → record), head changes, crashes, lease expiry and the
// poller's OPEN/CLOSED reconciliation in seeded random orders, and asserts the invariants after every step:
//   1. a newer head is never overwritten by an older one;
//   2. while nwf's close holds the PR closed, its recovery evidence (an intent) is never lost;
//   3. at most one live (non-crashed) close nudge is in flight;
//   4. a PR nwf closed never reads as gone (no false abandonment);
//   5. no permanent veto: once the PR is open again under a live owner with no intent, a terminal claim
//      whose abandonment never finished is revoked past its lease, so a later close request succeeds.
import { mock, test } from "node:test";
import { assertEquals } from "#test-assert";
import { closeIntentDb } from "../test/closeIntentDb.ts";
import {
  CLOSE_REQUEST_LEASE_MS,
  closedPrIsGone,
  completeNudge,
  confirmClosed,
  newCloseRequestId,
  observeOpen,
  readCloseIntent,
  recordCompletedToggleNudge,
  reopenNwfClosed,
  requestClose,
  settleCloseIntent,
} from "./closeIntent.ts";

const KEY = "o/r#1";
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

type Step = "request" | "close" | "confirm" | "reopen" | "done";
interface Close {
  kind: "close";
  head: string;
  id: string;
  step: Step;
  crashed: boolean;
  closedAt?: number;
}
interface Toggle {
  kind: "toggle";
  head: string;
  step: "supersede" | "record" | "done";
}
type Actor = Close | Toggle;

async function runSeed(seed: number): Promise<void> {
  const rand = prng(seed);
  const { data, db, pr } = closeIntentDb([{ pr_key: KEY, process_key: "p1" }]);
  const gh = { closed: false, closedByNwf: false, closedAt: -1 };
  let clock = 1_000;
  let headSeq = 0;
  /** The issue order of each head: a head issued later is "newer". */
  const order = new Map<string, number>();
  let lastRecorded = -1;
  const actors: Actor[] = [];
  const fail = (msg: string) => {
    throw new Error(`seed ${seed}: ${msg}`);
  };
  const newHead = (): string => {
    const h = `h${++headSeq}`;
    order.set(h, headSeq);
    return h;
  };
  const reopen = async (_r: string, _n: number, since: number, _id?: number, stillOwns?: () => Promise<boolean>): Promise<boolean> => {
    // The real reopen re-reads the PR's last close and refuses one this evidence did not make.
    if (!gh.closed || !gh.closedByNwf || since !== gh.closedAt) return false;
    if (stillOwns && !(await stillOwns())) return false;
    gh.closed = false;
    gh.closedByNwf = false;
    return true;
  };
  const confirmOpen = async () => !gh.closed;

  async function check(where: string): Promise<void> {
    const recorded = pr(KEY)?.fresh_head_run_head;
    if (typeof recorded === "string" && !recorded.startsWith("toggle-")) {
      const o = order.get(recorded) ?? -1;
      if (o < lastRecorded) fail(`${where}: older head ${recorded} overwrote a newer recorded head`);
      lastRecorded = o;
    }
    const intent = await readCloseIntent(data, KEY);
    if (gh.closed && gh.closedByNwf && intent === null) fail(`${where}: nwf's close holds the PR closed but its intent was lost`);
    // A nudge whose intent was already completed by the poller is a no-op; what must be unique is the
    // nudge still able to land a close on GitHub (its request won, its close has not been issued yet).
    const live = actors.filter((a) => a.kind === "close" && !a.crashed && a.step === "close");
    if (live.length > 1) fail(`${where}: ${live.length} live close nudges in flight`);
  }

  async function advance(a: Actor): Promise<void> {
    if (a.kind === "toggle") {
      // A toggle/ready nudge only runs while the PR is open and no close is in flight (it is the OPEN path).
      if (a.step === "supersede") {
        if (gh.closed || (await readCloseIntent(data, KEY)) !== null) {
          a.step = "done";
          return;
        }
        // The head is read when the nudge starts acting: a nudge that starts later is for a newer head.
        a.head = newHead();
        // The toggle persists its restore marker BEFORE converting (mergeStage's `toggle-pending:<head>@n`).
        db.prepare(`UPDATE pull_requests SET fresh_head_run_head = ? WHERE pr_key = ?`).run(`toggle-pending:${a.head}@0`, KEY);
        a.step = "record";
      } else if (a.step === "record") {
        await recordCompletedToggleNudge(data, KEY, a.head);
        a.step = "done";
      }
      return;
    }
    if (a.crashed) return;
    if (a.step === "request") {
      // The nudge only starts on an OPEN PR, for the head current when it starts.
      if (!gh.closed) a.head = newHead();
      a.step = !gh.closed && (await requestClose(data, KEY, a.head, { owner: "p1", requireLiveOwner: LIVE, requestId: a.id })) ? "close" : "done";
    } else if (a.step === "close") {
      // A DISPROVEN close (refused, no-op, provably not landed): mergeStage settles its own request.
      if (rand() < 0.2) {
        await settleCloseIntent(data, KEY, a.head, ["close-requested"], a.id);
        a.step = "done";
        return;
      }
      gh.closed = true;
      gh.closedByNwf = true;
      gh.closedAt = clock;
      a.closedAt = clock;
      a.step = "confirm";
    } else if (a.step === "confirm") {
      await confirmClosed(data, KEY, a.head, { closedSinceMs: a.closedAt ?? clock }, a.id);
      a.step = "reopen";
    } else if (a.step === "reopen") {
      const intent = await readCloseIntent(data, KEY);
      if (intent !== null && intent.request_id === a.id) {
        if (await reopenNwfClosed(data, intent, reopen, "o/r", 1, LIVE)) await completeNudge(data, KEY, a.head, ["closed-observed"], a.id);
      }
      a.step = "done";
    }
  }

  for (let i = 0; i < 60; i++) {
    const r = rand();
    clock += 1_000;
    const pending = actors.filter((a) => a.step !== "done" && !(a.kind === "close" && a.crashed));
    if (r < 0.15) {
      actors.push({ kind: "close", head: "", id: newCloseRequestId(), step: "request", crashed: false });
    } else if (r < 0.22) {
      // Toggle nudges run inside the self-scheduling poller pass, so they never overlap each other.
      if (!actors.some((a) => a.kind === "toggle" && a.step !== "done")) actors.push({ kind: "toggle", head: "", step: "supersede" });
    } else if (r < 0.27) {
      // A crash: the attempt stops wherever it is (its close may or may not have landed).
      const c = pending.filter((a): a is Close => a.kind === "close");
      if (c.length > 0) c[Math.floor(rand() * c.length)].crashed = true;
    } else if (r < 0.37) {
      // The poller: reconcile against the PR's current state.
      if (gh.closed) {
        const intent = await readCloseIntent(data, KEY);
        if (intent !== null) await reopenNwfClosed(data, intent, reopen, "o/r", 1, LIVE);
        if (await closedPrIsGone(data, KEY, async () => gh.closed, "p1")) {
          if (gh.closedByNwf) fail("closedPrIsGone reported nwf's own close as gone");
        }
      } else {
        // Lease expiry is only modelled once no live attempt could still land its close.
        const canExpire = !actors.some((a) => a.kind === "close" && !a.crashed && a.step === "close");
        const nowMs = canExpire && rand() < 0.5 ? Date.now() + CLOSE_REQUEST_LEASE_MS + 1 : Date.now();
        await observeOpen(data, KEY, confirmOpen, nowMs);
      }
    } else if (r < 0.42) {
      // A person closes or reopens the PR. A gone verdict's abandonment may fail, leaving the owner live
      // with its terminal claim; reopening it then must not veto nudges forever (invariant 5).
      if (!gh.closed) {
        gh.closed = true;
        gh.closedByNwf = false;
      } else if (!gh.closedByNwf) gh.closed = false;
    } else if (pending.length > 0) {
      // Interleave: sometimes advance two actors concurrently, so their awaits race inside the queue.
      const a = pending[Math.floor(rand() * pending.length)];
      const b = pending[Math.floor(rand() * pending.length)];
      if (a !== b && rand() < 0.3) await Promise.all([advance(a), advance(b)]);
      else await advance(a);
    }
    await check(`step ${i}`);
  }
  // Invariant 5 (liveness): quiesce, reopen, and reconcile past every lease; a fresh request must succeed.
  for (const a of actors) if (a.kind === "close") a.crashed = true;
  if (gh.closed) {
    const intent = await readCloseIntent(data, KEY);
    if (intent !== null) await reopenNwfClosed(data, intent, reopen, "o/r", 1, LIVE);
    gh.closed = false;
    gh.closedByNwf = false;
  }
  const late = Date.now() + 2 * CLOSE_REQUEST_LEASE_MS;
  await observeOpen(data, KEY, confirmOpen, late);
  await observeOpen(data, KEY, confirmOpen, late);
  if ((await readCloseIntent(data, KEY)) !== null) fail("an open PR past every lease still holds an intent");
  if (!(await requestClose(data, KEY, newHead(), { owner: "p1", requireLiveOwner: LIVE, requestId: newCloseRequestId() }))) {
    fail("permanent veto: a live owner's close request is refused on an open, settled PR");
  }
}

test("closeIntent property: random interleavings of nudges, confirmations, settles and head changes keep every invariant", async () => {
  let ran = 0;
  for (let seed = 1; seed <= 600; seed++) {
    await runSeed(seed);
    ran++;
  }
  assertEquals(ran, 600);
});

// The CONCURRENT variant (PR #1791): the actors above run one step at a time. Here every actor is a real
// async task that parks at each GitHub await (inside observeOpen's confirmOpen, closedPrIsGone's re-read,
// the evidence-bound reopen) and a seeded scheduler releases them in random order, so the transitions
// race exactly as they do between the poller and the workers. The GitHub close is bounded by the request
// lease (an HTTP call cannot outlive it). Seed with CLOSE_INTENT_SEED / CLOSE_INTENT_RUNS to explore more.
interface Gh {
  open: boolean;
  /** Who closed it last: an nwf attempt (its request id) or a person. */
  closedBy: string | null;
  closeEventId: number;
  closedAtMs: number;
}

async function runConcurrentScenario(seed: number): Promise<void> {
  const rand = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const { data, pr } = closeIntentDb([{ pr_key: KEY, process_key: "p1" }]);
  const gh: Gh = { open: true, closedBy: null, closeEventId: 0, closedAtMs: 0 };
  let clock = 0; // GitHub close-event timestamps (monotonic)
  let headSeq = 0;
  let head = "h0";
  /** Start order of each nudged head: a head is "newer" than another when its nudge started later. */
  const order = new Map<string, number>();
  let started = 0;
  let recordedOrder = -1;
  let humanClosed = false;
  const log: string[] = [];
  const fail = (msg: string): never => {
    throw new Error(`seed ${seed}: ${msg}\n${log.slice(-40).join("\n")}`);
  };

  // A cooperative scheduler: every actor parks at `yieldPoint()`; the driver releases one at random.
  const parked: Array<() => void> = [];
  const yieldPoint = () => new Promise<void>((r) => parked.push(r));
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };

  const ghClose = (by: string) => {
    gh.open = false;
    gh.closedBy = by;
    gh.closeEventId++;
    clock += 1;
    gh.closedAtMs = clock;
  };

  const checkRecorded = () => {
    const rec = pr(KEY)?.fresh_head_run_head;
    if (typeof rec !== "string" || !order.has(rec)) return;
    const o = order.get(rec) ?? -1;
    if (o < recordedOrder) fail(`newer head overwritten: recorded ${rec} (order ${o}) after order ${recordedOrder}`);
    recordedOrder = o;
  };

  const reopen = async (_r: string, _n: number, since: number, eventId: number | undefined, stillOwns?: () => Promise<boolean>) => {
    await yieldPoint();
    // The real reopen re-reads the PR's last close event and refuses one it did not make.
    if (gh.open || gh.closedBy === "human" || gh.closedAtMs < since || (eventId !== undefined && eventId !== gh.closeEventId)) return false;
    if (stillOwns && !(await stillOwns())) return false;
    gh.open = true;
    log.push(`  reopened (event ${eventId})`);
    return true;
  };

  async function nudgeAttempt(id: number): Promise<void> {
    const h = head;
    const rid = newCloseRequestId();
    await yieldPoint();
    const myOrder = started++;
    const requestedAt = Date.now();
    if (!(await requestClose(data, KEY, h, { owner: "p1", requireLiveOwner: LIVE, requestId: rid }))) return;
    // Invariant 3: a close is only requested while no nwf close is outstanding on GitHub.
    if (!gh.open && gh.closedBy !== "human") fail(`attempt ${id} requested a close while nwf's close ${gh.closedBy} is outstanding`);
    order.set(h, myOrder);
    log.push(`attempt ${id} requested ${h} (${rid.slice(0, 6)})`);
    // The GitHub close may land late (after the lease), or never.
    const delays = Math.floor(rand() * 4);
    for (let i = 0; i < delays; i++) await yieldPoint();
    // The close call is bounded well inside the lease (HTTP timeout): once the lease elapsed, it failed.
    if (rand() < 0.1 || !gh.open || Date.now() - requestedAt >= CLOSE_REQUEST_LEASE_MS) {
      log.push(`attempt ${id} close never landed`);
      // The close was DISPROVEN: mergeStage settles its own request, possibly long after other actors ran.
      await yieldPoint();
      await settleCloseIntent(data, KEY, h, ["close-requested"], rid);
      log.push(`attempt ${id} settled its disproven request`);
      return;
    }
    ghClose(rid);
    const ev = { closedSinceMs: gh.closedAtMs, closedEventId: gh.closeEventId };
    log.push(`attempt ${id} closed (event ${ev.closedEventId})`);
    await yieldPoint();
    const ok = await confirmClosed(data, KEY, h, ev, rid);
    log.push(`attempt ${id} confirmed=${ok}`);
    checkRecorded();
    await yieldPoint();
    const intent = await readCloseIntent(data, KEY);
    if (intent?.request_id === rid) await reopenNwfClosed(data, intent, reopen, "o/r", 1, LIVE);
    checkRecorded();
  }

  async function poller(): Promise<void> {
    await yieldPoint();
    if (gh.open) {
      const obs = await observeOpen(
        data,
        KEY,
        async () => {
          await yieldPoint();
          return gh.open;
        },
        Date.now(),
      );
      log.push(`poll OPEN → ${obs.kind}`);
      checkRecorded();
      return;
    }
    const intent = await readCloseIntent(data, KEY);
    if (intent?.state === "closed-observed") {
      log.push(`poll CLOSED → recovery reopen=${await reopenNwfClosed(data, intent, reopen, "o/r", 1, LIVE)}`);
      checkRecorded();
      return;
    }
    if (intent !== null) return; // close-requested on a CLOSED PR: the merge path escalates, never abandons
    const gone = await closedPrIsGone(
      data,
      KEY,
      async () => {
        await yieldPoint();
        return !gh.open;
      },
      "p1",
    );
    if (gone) {
      // Invariant 4: only a person's close is terminal.
      if (gh.closedBy !== "human") fail(`false abandonment: PR closed by nwf attempt ${gh.closedBy}`);
      log.push("poll: abandoned (human close)");
    }
  }

  async function toggleNudge(): Promise<void> {
    await yieldPoint();
    // A toggle/ready nudge (draft PRs) does not consult the close intent, so it may complete while a
    // close attempt is in flight.
    if (!gh.open) return;
    const h = head;
    order.set(h, started++);
    await recordCompletedToggleNudge(data, KEY, h);
    log.push(`toggle nudge ${h}`);
    checkRecorded();
  }

  const running: Promise<void>[] = [];
  const steps = 40 + Math.floor(rand() * 40);
  for (let s = 0; s < steps; s++) {
    const r = rand();
    if (r < 0.25) running.push(nudgeAttempt(s));
    else if (r < 0.45) running.push(poller());
    else if (r < 0.55) running.push(toggleNudge());
    else if (r < 0.65) {
      head = `h${++headSeq}`;
      log.push(`push ${head}`);
    } else if (r < 0.72) {
      mock.timers.tick(CLOSE_REQUEST_LEASE_MS);
      log.push("lease expires");
    } else if (r < 0.73 && gh.open && !humanClosed) {
      humanClosed = true;
      ghClose("human");
      log.push("human closed");
    }
    await settle();
    if (parked.length > 0) parked.splice(Math.floor(rand() * parked.length), 1)[0]();
    await settle();
  }
  // Drain: release every parked actor in random order until all finish.
  let done = false;
  const all = Promise.allSettled(running).then((rs) => {
    done = true;
    for (const r of rs) if (r.status === "rejected") throw r.reason;
  });
  while (!done) {
    await settle();
    if (parked.length > 0) parked.splice(Math.floor(rand() * parked.length), 1)[0]();
  }
  await all;
  // Final reconciliation: the poller runs (with the lease long expired) until it stops changing anything.
  mock.timers.tick(2 * CLOSE_REQUEST_LEASE_MS);
  for (let i = 0; i < 4; i++) {
    let finished = false;
    const p = poller().finally(() => {
      finished = true;
    });
    while (!finished) {
      await settle();
      if (parked.length > 0) parked.shift()?.();
    }
    await p;
  }
  // Invariant 2: evidence of an nwf close that was CONFIRMED is never lost — the PR is open again. An
  // unconfirmed close (close-requested on a CLOSED PR) is the documented escalation, not lost evidence.
  const intent = await readCloseIntent(data, KEY);
  if (!gh.open && gh.closedBy !== "human" && intent?.state !== "close-requested") {
    fail(`nwf close ${gh.closedBy} stranded: PR closed with intent ${JSON.stringify(intent)}`);
  }
  assertEquals(true, true);
}

test("closeIntent property (concurrent): invariants hold when every GitHub await interleaves with other actors", async () => {
  const base = Number(process.env.CLOSE_INTENT_SEED ?? 1);
  const runs = Number(process.env.CLOSE_INTENT_RUNS ?? 300);
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00.000Z") });
  try {
    for (let i = 0; i < runs; i++) await runConcurrentScenario(base + i);
  } finally {
    mock.timers.reset();
  }
});
