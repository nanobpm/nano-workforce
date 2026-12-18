// Issue #1257: `ensureFreshHeadRun(…, "reopen")` used to run `gh pr close` then `gh pr reopen` in one
// try with an empty catch, so a transient reopen failure silently left an accepted PR CLOSED (and the
// merge loop then abandoned it). Every close/reopen outcome is now treated as UNCERTAIN: the PR state
// is re-read from GitHub after each call, a second close is never issued, a reopen is retried with
// backoff (persistent failure → `left-closed`), and the nudge verifies a new run started (falling
// back to the non-destructive draft toggle otherwise).
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ensureFreshHeadRun, type FreshHeadRunDeps, reopenPullRequest } from "./github.ts";

type Effect = "apply" | "fail" | "apply-then-fail"; // apply-then-fail = lost response / timeout

interface FakeOpts {
  close?: Effect[];
  reopen?: Effect[];
  stateReadFails?: boolean;
  runsAfterReopen?: number; // new runs registered by a reopen
  runsReadFails?: boolean;
}

function fakeGitHub(o: FakeOpts = {}) {
  let state = "OPEN";
  let runs = 3;
  const calls: string[] = [];
  const sleeps: number[] = [];
  const closeFx = [...(o.close ?? [])];
  const reopenFx = [...(o.reopen ?? [])];
  const act = (fx: Effect | undefined, apply: () => void) => {
    const e = fx ?? "apply";
    if (e !== "fail") apply();
    if (e !== "apply") throw new Error("HTTP 502: Bad Gateway");
  };
  const deps: FreshHeadRunDeps = {
    gh: async () => true,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    delays: [10, 20, 40],
    runCheckDelays: [1, 2],
    headSha: "abc",
    run: async (args) => {
      if (args[0] === "api") {
        calls.push("runs");
        if (o.runsReadFails) throw new Error("HTTP 500");
        return String(runs);
      }
      const verb = args[1] === "ready" && args.includes("--undo") ? "undo" : args[1];
      calls.push(verb ?? "");
      if (verb === "view") {
        if (o.stateReadFails) throw new Error("timeout");
        return `${state}\n`;
      }
      if (verb === "close") act(closeFx.shift(), () => (state = "CLOSED"));
      else if (verb === "reopen")
        act(reopenFx.shift(), () => {
          if (state === "CLOSED") runs += o.runsAfterReopen ?? 1;
          state = "OPEN";
        });
      return "";
    },
  };
  return { deps, calls, sleeps, get state() { return state; } };
}

const count = (calls: string[], v: string) => calls.filter((c) => c === v).length;

test("reopen nudge: clean close+reopen with a verified new run → ok, single close", async () => {
  const f = fakeGitHub();
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", f.deps), "ok");
  assert.equal(count(f.calls, "close"), 1);
  assert.equal(f.state, "OPEN");
  assert.ok(!f.calls.includes("undo"));
});

test("reopen nudge: the reopen fails once, then succeeds → the PR ends open", async () => {
  const f = fakeGitHub({ reopen: ["fail"] });
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", f.deps), "ok");
  assert.equal(count(f.calls, "reopen"), 2);
  assert.equal(count(f.calls, "close"), 1);
  assert.equal(f.sleeps[0], 10);
});

test("reopen nudge: reopen errors but actually landed (lost response) → confirmed by re-read, no retry", async () => {
  const f = fakeGitHub({ reopen: ["apply-then-fail"] });
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", f.deps), "ok");
  assert.equal(count(f.calls, "reopen"), 1);
});

test("reopen nudge: the reopen always fails → left-closed after bounded retries", async () => {
  const f = fakeGitHub({ reopen: ["fail", "fail", "fail", "fail", "fail"] });
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", f.deps), "left-closed");
  assert.equal(count(f.calls, "reopen"), 4); // 1 try + 3 retries
  assert.equal(count(f.calls, "close"), 1);
});

test("reopen nudge: close errors but did NOT land (PR still open) → toggle fallback, no second close", async () => {
  const f = fakeGitHub({ close: ["fail"] });
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", f.deps), "ok");
  assert.equal(count(f.calls, "close"), 1);
  assert.equal(count(f.calls, "reopen"), 0);
  assert.ok(f.calls.includes("undo"));
});

test("reopen nudge: close errors but DID land (timeout) → reopened, never re-closed", async () => {
  const f = fakeGitHub({ close: ["apply-then-fail"] });
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", f.deps), "ok");
  assert.equal(count(f.calls, "close"), 1);
  assert.equal(f.state, "OPEN");
});

test("reopen nudge: close outcome unknown (state unreadable) → reopen reconcile, never a second close; unconfirmed → left-closed", async () => {
  const f = fakeGitHub({ close: ["apply-then-fail"], stateReadFails: true });
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", f.deps), "left-closed");
  assert.equal(count(f.calls, "close"), 1);
});

test("reopen nudge: reopened but no new run started → falls back to the draft toggle", async () => {
  const f = fakeGitHub({ runsAfterReopen: 0 });
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", f.deps), "ok");
  assert.ok(f.calls.includes("undo"));
  assert.equal(count(f.calls, "close"), 1);
});

test("reopen nudge: run count unreadable → no blind double-nudge", async () => {
  const f = fakeGitHub({ runsReadFails: true });
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", f.deps), "ok");
  assert.ok(!f.calls.includes("undo"));
});

test("toggle nudge is non-destructive: draft then ready, never closes", async () => {
  const f = fakeGitHub();
  assert.equal(await ensureFreshHeadRun("o/r", 7, "toggle", f.deps), "ok");
  assert.deepEqual(f.calls, ["undo", "ready"]);
});

// PR #1307 review: a lost `--undo` response may already have drafted the PR — still restore ready.
test("toggle nudge: a failed/lost --undo still runs the ready restoration (never strands a draft)", async () => {
  const calls: string[] = [];
  const deps: FreshHeadRunDeps = {
    gh: async () => true,
    sleep: async () => {},
    delays: [0],
    run: async (args) => {
      const verb = args.includes("--undo") ? "undo" : (args[1] ?? "");
      calls.push(verb);
      if (verb === "undo") throw new Error("timeout"); // applied on GitHub, response lost
      return "";
    },
  };
  assert.equal(await ensureFreshHeadRun("o/r", 7, "toggle", deps), "failed");
  assert.deepEqual(calls, ["undo", "ready"]);
});

test("no gh transport → failed without touching the PR", async () => {
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", { gh: async () => false }), "failed");
});

test("reopenPullRequest: an 'already open' error is confirmed by the state re-read", async () => {
  const f = fakeGitHub({ reopen: ["apply-then-fail"] });
  assert.equal(await reopenPullRequest("o/r", 7, f.deps), true);
});

test("reopenPullRequest: a reported success is NOT trusted when GitHub still reads CLOSED", async () => {
  const deps: FreshHeadRunDeps = {
    gh: async () => true,
    sleep: async () => {},
    delays: [0],
    run: async (args) => (args[1] === "view" ? "CLOSED" : ""),
  };
  assert.equal(await reopenPullRequest("o/r", 7, deps), false);
});

// PR #1307 review: an ancillary workflow started by the reopen must not count as the required run.
test("reopen nudge: injected required-run count unchanged (only ancillary runs started) → toggle fallback", async () => {
  const f = fakeGitHub({ runsAfterReopen: 1 }); // raw workflow-run count WOULD grow
  const deps: FreshHeadRunDeps = { ...f.deps, countHeadRuns: async () => 0 };
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", deps), "ok");
  assert.ok(f.calls.includes("undo"));
  assert.ok(!f.calls.includes("runs")); // the raw count is never consulted
});

test("reopen nudge: injected required-run count grows → ok without toggle", async () => {
  const f = fakeGitHub();
  let n = 0;
  const deps: FreshHeadRunDeps = { ...f.deps, countHeadRuns: async () => n++ };
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", deps), "ok");
  assert.ok(!f.calls.includes("undo"));
});
