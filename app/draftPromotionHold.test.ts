// Issue #1140 / PR #1314 review: the merge poller's `"draft"` arm promotes through ONE decision,
// `promoteDraftUnlessHeld`, which consults the human draft hold FIRST and fails closed. These pin that
// no hold state (held, unreadable) can reach `markReady`, and that an unheld validated draft promotes.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { PrState } from "./github.ts";
import { promoteDraftUnlessHeld } from "./mergeStage.ts";

function greenDraft(overrides: Partial<PrState> = {}): PrState {
  return {
    merged: false,
    state: "open",
    mergeStateStatus: "DRAFT",
    failingChecks: 0,
    failingCheckNames: [],
    totalChecks: 1,
    presentCheckNames: ["ci"],
    pendingCheckNames: [],
    checkGateConclusions: {},
    isDraft: true,
    headRefOid: "h1",
    unresolvedThreads: 0,
    ...overrides,
  };
}

function deps(hold: boolean | null, markResult = true) {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      readDraftHold: async () => {
        calls.push("hold");
        return hold;
      },
      markReady: async () => {
        calls.push("mark");
        return markResult;
      },
    },
  };
}

for (const hold of [true, null] as const) {
  test(`promoteDraftUnlessHeld: hold=${hold} is held and never marks ready`, async () => {
    const d = deps(hold);
    assertEquals(await promoteDraftUnlessHeld("o/r", 1, greenDraft(), undefined, d.deps), "held");
    assertEquals(d.calls, ["hold"]);
  });
}

test("promoteDraftUnlessHeld: an unheld, validated draft is promoted", async () => {
  const d = deps(false);
  assertEquals(await promoteDraftUnlessHeld("o/r", 1, greenDraft(), undefined, d.deps), "promoted");
  assertEquals(d.calls, ["hold", "mark"]);
});

test("promoteDraftUnlessHeld: an unheld draft whose mark-ready is refused is unpromoted", async () => {
  const d = deps(false, false);
  assertEquals(await promoteDraftUnlessHeld("o/r", 1, greenDraft(), undefined, d.deps), "unpromoted");
});

test("promoteDraftUnlessHeld: an unheld but unvalidated (red) draft is not marked ready", async () => {
  const d = deps(false);
  const red = greenDraft({ failingChecks: 1, failingCheckNames: ["ci"] });
  assertEquals(await promoteDraftUnlessHeld("o/r", 1, red, undefined, d.deps), "unpromoted");
  assertEquals(d.calls, ["hold"]);
});

// PR #1480 review: a same-head app-owned pending toggle is reconciled BEFORE the hold guard, so the
// app's own ConvertToDraftEvent (which reads as a hold) cannot strand the PR in draft.
test("promoteDraftUnlessHeld: a reconciled pending toggle promotes before the hold is consulted", async () => {
  const d = deps(true);
  const out = await promoteDraftUnlessHeld("o/r", 1, greenDraft(), undefined, {
    ...d.deps,
    reconcilePendingToggle: async () => {
      d.calls.push("reconcile");
      return true;
    },
  });
  assertEquals(out, "promoted");
  assertEquals(d.calls, ["reconcile"]);
});

test("promoteDraftUnlessHeld: no pending toggle keeps the human hold guard", async () => {
  const d = deps(true);
  const out = await promoteDraftUnlessHeld("o/r", 1, greenDraft(), undefined, {
    ...d.deps,
    reconcilePendingToggle: async () => {
      d.calls.push("reconcile");
      return false;
    },
  });
  assertEquals(out, "held");
  assertEquals(d.calls, ["reconcile", "hold"]);
});
