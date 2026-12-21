// Issue #1782 / PR #1791 review: a property (interleaving) test of the close-intent state machine.
// Instead of point-testing each supersession race, it drives close nudges (request → GitHub close →
// confirm → reopen), toggle nudges (supersede → record), head changes, crashes, lease expiry and the
// poller's OPEN/CLOSED reconciliation in seeded random orders, and asserts the invariants after every step:
//   1. a newer head is never overwritten by an older one;
//   2. while nwf's close holds the PR closed, its recovery evidence (an intent) is never lost;
//   3. at most one live (non-crashed) close nudge is in flight;
//   4. a PR nwf closed never reads as gone (no false abandonment).
import { test } from "node:test";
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
  const gh = { closed: false, closedByNwf: false };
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
  const reopen = async (_r: string, _n: number, _since: number, _id?: number, stillOwns?: () => Promise<boolean>): Promise<boolean> => {
    if (!gh.closed) return false;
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
      gh.closed = true;
      gh.closedByNwf = true;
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
    } else if (pending.length > 0) {
      // Interleave: sometimes advance two actors concurrently, so their awaits race inside the queue.
      const a = pending[Math.floor(rand() * pending.length)];
      const b = pending[Math.floor(rand() * pending.length)];
      if (a !== b && rand() < 0.3) await Promise.all([advance(a), advance(b)]);
      else await advance(a);
    }
    await check(`step ${i}`);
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
