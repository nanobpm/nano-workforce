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
  let transitions = 0;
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
      if (args[1] === "graphql") return String(transitions); // draft-transition count probe (PR #1307 review)
      if (args[0] === "api") {
        calls.push("runs");
        if (o.runsReadFails) throw new Error("HTTP 500");
        return String(runs);
      }
      const verb = args[1] === "ready" && args.includes("--undo") ? "undo" : args[1];
      calls.push(verb ?? "");
      if (verb === "undo" || verb === "ready") transitions++;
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
  assert.deepEqual(f.calls, ["undo", "view", "edit", "ready"]);
});

// PR #1307 review: a lost `--undo` response may already have drafted the PR — still restore ready.
test("toggle nudge: a failed/lost --undo still runs the ready restoration (never strands a draft)", async () => {
  const calls: string[] = [];
  let transitions = 0;
  const deps: FreshHeadRunDeps = {
    gh: async () => true,
    sleep: async () => {},
    delays: [0],
    run: async (args) => {
      if (args[1] === "graphql") return String(transitions); // draft-transition count probe
      const verb = args.includes("--undo") ? "undo" : (args[1] ?? "");
      if (verb === "view") return "body";
      if (verb === "edit") return "";
      calls.push(verb);
      if (verb === "undo") {
        transitions++;
        throw new Error("timeout"); // applied on GitHub, response lost
      }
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

// PR #1307 review: the run is cancelled during the backoff after a failed first reopen → no 2nd reopen.
test("reopenPullRequest: a cancel during backoff stops the retry (no second reopen)", async () => {
  const f = fakeGitHub({ close: ["apply"], reopen: ["fail", "apply"] });
  await f.deps.run?.(["pr", "close", "7", "--repo", "o/r"]);
  let cancelled = false;
  const deps: FreshHeadRunDeps = {
    ...f.deps,
    sleep: async () => {
      cancelled = true;
    },
    stillWanted: async () => !cancelled,
  };
  assert.equal(await reopenPullRequest("o/r", 7, deps), false);
  assert.equal(f.calls.filter((c) => c === "reopen").length, 1);
});

test("reopenPullRequest: an unreadable ownership check fails closed (no reopen)", async () => {
  const f = fakeGitHub();
  const deps: FreshHeadRunDeps = { ...f.deps, stillWanted: async () => Promise.reject(new Error("db")) };
  assert.equal(await reopenPullRequest("o/r", 7, deps), false);
  assert.equal(f.calls.includes("reopen"), false);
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

// PR #1307 review (1): a standalone recovery reopen runs under the PR write fence, so a stale
// pre-reopen CLOSED snapshot (cached or read concurrently) can never survive the recovery.
test("reopenPullRequest: a standalone reopen is fenced by withPrWrite (epoch bumped around the write)", async () => {
  const { prSnapshots } = await import("./github.ts");
  const before = prSnapshots.epoch("o/fence", 9);
  let during = before;
  const f = fakeGitHub();
  const run = f.deps.run;
  assert.ok(run);
  const deps: FreshHeadRunDeps = {
    ...f.deps,
    run: async (args) => {
      if (args[1] === "reopen") during = prSnapshots.epoch("o/fence", 9);
      return await run(args);
    },
  };
  assert.equal(await reopenPullRequest("o/fence", 9, deps), true);
  assert.notEqual(during, before, "the reopen runs inside a write fence (a pre-reopen read cannot be cached)");
  assert.notEqual(prSnapshots.epoch("o/fence", 9), during, "the fence re-bumps when the reopen settles");
});

// PR #1307 review (2): `--undo` landed but every ready restoration failed → nwf records ownership of
// exactly that trailing ConvertToDraftEvent so it is not misread as a human hold.
function toggleFake(opts: { undoLands: boolean; countFails?: boolean; readyFails?: boolean }) {
  let transitions = 4;
  const calls: string[] = [];
  let edited: string | null = null;
  const deps: FreshHeadRunDeps = {
    gh: async () => true,
    sleep: async () => {},
    delays: [0, 0],
    run: async (args) => {
      if (args[0] === "api") {
        calls.push("count");
        if (opts.countFails) throw new Error("HTTP 502");
        return `${transitions}\n`;
      }
      const verb = args.includes("--undo") ? "undo" : (args[1] ?? "");
      calls.push(verb);
      if (verb === "undo") {
        if (opts.undoLands) transitions++;
        return "";
      }
      if (verb === "ready") {
        if (opts.readyFails !== false) throw new Error("HTTP 502");
        transitions++;
        return "";
      }
      if (verb === "view") return "Original body\n";
      if (verb === "edit") edited = args[args.indexOf("--body") + 1] ?? null;
      return "";
    },
  };
  return { deps, calls, get edited() { return edited; } };
}

test("toggle nudge: failed ready restoration after a landed --undo records an nwf-owned draft marker", async () => {
  const { nwfDraftToggleCount, classifyDraftHold } = await import("./github.ts");
  const f = toggleFake({ undoLands: true });
  assert.equal(await ensureFreshHeadRun("o/r", 7, "toggle", f.deps), "failed");
  assert.equal(count(f.calls, "ready"), 3, "ready restoration is retried");
  assert.ok(f.edited?.startsWith("Original body"));
  assert.equal(nwfDraftToggleCount(f.edited), 5);
  const events = [{ type: "ReadyForReviewEvent" }, { type: "ConvertToDraftEvent" }];
  assert.equal(classifyDraftHold(events, false, { totalCount: 5, ownedCount: nwfDraftToggleCount(f.edited) }), false, "nwf's own convert is no human hold");
  assert.equal(classifyDraftHold(events, false, { totalCount: 7, ownedCount: 5 }), true, "a later human convert is still a hold");
  assert.equal(classifyDraftHold(events, false, { totalCount: null, ownedCount: 5 }), true, "unknown count fails closed");
});

test("toggle nudge: no marker when the --undo did not land (never claims a human's convert)", async () => {
  const f = toggleFake({ undoLands: false });
  assert.equal(await ensureFreshHeadRun("o/r", 7, "toggle", f.deps), "failed");
  assert.equal(f.edited, null);
  assert.equal(count(f.calls, "edit"), 0);
});

test("toggle nudge: an unreadable transition-count probe skips the toggle entirely (PR #1307 review)", async () => {
  const f = toggleFake({ undoLands: true, countFails: true });
  assert.equal(await ensureFreshHeadRun("o/r", 7, "toggle", f.deps), "failed");
  assert.equal(count(f.calls, "undo"), 0, "never converts to draft without a baseline");
  assert.equal(count(f.calls, "ready"), 0);
  assert.equal(f.edited, null);
});

test("toggle nudge: ownership is recorded BEFORE the ready restoration (PR #1307 review)", async () => {
  const f = toggleFake({ undoLands: true, readyFails: false });
  assert.equal(await ensureFreshHeadRun("o/r", 7, "toggle", f.deps), "ok");
  const edit = f.calls.indexOf("edit");
  assert.ok(edit >= 0 && edit < f.calls.indexOf("ready"), `marker written before ready: ${f.calls}`);
});

// PR #1307 review: an operator drafting the PR while the nudge runs makes `--undo` fail (already a
// draft). The toggle must NOT then call `ready` — that would lift the human's draft hold.
test("toggle nudge: a failed --undo that did not transition (human draft) never marks ready", async () => {
  const f = toggleFake({ undoLands: false, readyFails: false });
  assert.equal(await ensureFreshHeadRun("o/r", 7, "toggle", f.deps), "failed");
  assert.equal(count(f.calls, "ready"), 0, "a human draft hold is never lifted");
});

test("toggle nudge: a human transition racing our convert (count moved by >1) never marks ready", async () => {
  const f = toggleFake({ undoLands: true, readyFails: false });
  const inner = f.deps.run;
  let undone = false;
  f.deps.run = async (args) => {
    const out = await inner?.(args);
    if (args.includes("--undo")) undone = true;
    if (undone && args[0] === "api") return `${Number(out) + 2}\n`;
    return out ?? "";
  };
  assert.equal(await ensureFreshHeadRun("o/r", 7, "toggle", f.deps), "failed");
  assert.equal(count(f.calls, "ready"), 0);
  assert.equal(f.edited, null);
});

// PR #1307 review (3): an operator drafts the PR between the baseline read and `--undo`. The count
// moves by exactly one (the HUMAN's convert) and `--undo` is definitively refused as already-draft.
// That refusal proves the transition is not ours: never claim it, never mark ready.
test("toggle nudge: a definite already-draft --undo refusal never claims the human's single transition", async () => {
  const f = toggleFake({ undoLands: false, readyFails: false });
  const inner = f.deps.run;
  let humanDrafted = false;
  f.deps.run = async (args) => {
    if (args.includes("--undo")) {
      humanDrafted = true;
      f.calls.push("undo");
      throw new Error('Pull request nanobpm/nano-workforce#7 is already "in draft"');
    }
    const out = await inner?.(args);
    if (humanDrafted && args[0] === "api") return `${Number(out) + 1}\n`;
    return out ?? "";
  };
  assert.equal(await ensureFreshHeadRun("o/r", 7, "toggle", f.deps), "failed");
  assert.equal(count(f.calls, "ready"), 0, "the human draft hold is never lifted");
  assert.equal(f.edited, null, "the human's convert is never recorded as nwf-owned");
});

// PR #1307 review: a cancel landing mid-pass must never close/reopen a cancelled run's PR — the nudge
// re-checks `stillWanted` before its first mutation AND right before the destructive close.
for (const action of ["reopen", "toggle", "ready"] as const) {
  test(`${action} nudge: a run cancelled before the nudge makes NO GitHub mutation`, async () => {
    const f = fakeGitHub({});
    assert.equal(await ensureFreshHeadRun("o/r", 7, action, { ...f.deps, stillWanted: async () => false }), "failed");
    assert.equal(f.calls.length, 0);
  });
}

test("reopen nudge: a cancel landing during the baseline read skips the close", async () => {
  const f = fakeGitHub({});
  let checks = 0;
  const deps: FreshHeadRunDeps = { ...f.deps, headSha: "h1", countHeadRuns: async () => 0, stillWanted: async () => ++checks === 1 };
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", deps), "failed");
  assert.equal(count(f.calls, "close"), 0);
  assert.equal(count(f.calls, "reopen"), 0);
});

test("reopen nudge: an unreadable cancellation state fails closed (no mutation)", async () => {
  const f = fakeGitHub({});
  const deps: FreshHeadRunDeps = { ...f.deps, stillWanted: async () => { throw new Error("db down"); } };
  assert.equal(await ensureFreshHeadRun("o/r", 7, "reopen", deps), "failed");
  assert.equal(f.calls.length, 0);
});
