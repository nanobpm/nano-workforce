import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { PrState } from "../../app/github.ts";
import type { IssueComment } from "../../app/issuePrLink.ts";
import { MERGE_GROUP_PENDING } from "../../app/mergeGroupSkew.ts";
import { NO_ENTRY_EVICTED_OUTCOME, WITHDRAWAL_REPLAY } from "../../app/mergeStage.ts";
import { probeLanded as probe, recoveryBudget } from "./worker.ts";

const noComments = async () => [];
const probeLanded = async (...a: [string, number, string, Parameters<typeof probe>[3]]) =>
  (await probe(...a, noComments)).landedVerdict;

const base: PrState = {
  merged: false,
  state: "open",
  mergeStateStatus: "BLOCKED",
  failingChecks: 0,
  failingCheckNames: [],
  totalChecks: 0,
  presentCheckNames: [],
  pendingCheckNames: [],
  checkGateConclusions: {},
  isDraft: false,
  headRefOid: null,
  mergeQueueEntry: null,
  unresolvedThreads: -1,
};
const fake = (st: PrState | null, fail = false) => async () => {
  if (fail) throw new Error("boom");
  return st;
};

test("landed-probe: a MERGED PR reads landed (#933)", async () => {
  assertEquals(await probeLanded("a/b", 1, "", fake({ ...base, merged: true, state: "merged" })), "landed");
});
test("landed-probe: still queued reads waiting", async () => {
  assertEquals(await probeLanded("a/b", 1, "", fake(base)), "waiting");
});
test("landed-probe: dropped from the native queue reads evicted", async () => {
  assertEquals(await probeLanded("a/b", 1, "", fake({ ...base, mergeQueueEntry: false })), "evicted");
});
test("landed-probe: closed unmerged reads evicted", async () => {
  assertEquals(await probeLanded("a/b", 1, "", fake({ ...base, state: "closed" })), "evicted");
});
test("landed-probe: unreadable state is conservative (waiting)", async () => {
  assertEquals(await probeLanded("a/b", 1, "", fake(null)), "waiting");
  assertEquals(await probeLanded("a/b", 1, "", fake(null, true)), "waiting");
});

const mergify = (body: string, createdAt = "2026-12-01T00:00:00Z", updatedAt?: string): IssueComment => ({
  id: 9,
  body,
  login: "mergify[bot]",
  association: "NONE",
  createdAt,
  ...(updatedAt ? { updatedAt } : {}),
});

test("landed-probe #1216: Mergify still reports the PR queued → queued (extend, don't escalate)", async () => {
  const out = await probe("a/b", 1, "", fake(base), async () => [mergify("Entered the queue")]);
  assertEquals(out.landedVerdict, "queued");
});
test("landed-probe #1216: a status comment EDITED to waiting-on-others still reads queued", async () => {
  const out = await probe("a/b", 1, "", fake(base), async () => [
    mergify("Waiting for the failed checks of #2973", "2026-12-01T00:00:00Z", "2026-12-01T01:00:00Z"),
  ]);
  assertEquals(out.landedVerdict, "queued");
});
test("landed-probe #1216: the PR LEFT the queue → waiting with Mergify's reason", async () => {
  const out = await probe("a/b", 1, "", fake(base), async () => [
    mergify("Entered the queue", "2026-12-01T00:00:00Z", "2026-12-01T00:30:00Z"),
    { ...mergify("Left the queue · `formal (tlc)` failed", "2026-12-01T00:00:00Z", "2026-12-01T01:00:00Z"), id: 8 },
  ]);
  assertEquals(out.landedVerdict, "waiting");
  assertEquals(out.landedDetail.includes("Left the queue · `formal (tlc)` failed"), true);
});
test("landed-probe #1216: unreadable comments escalate as before (waiting)", async () => {
  const out = await probe("a/b", 1, "", fake(base), async () => {
    throw new Error("boom");
  });
  assertEquals(out.landedVerdict, "waiting");
});

test("landed-probe: a perpetually 'queued' Mergify status escalates after MAX_LANDED_EXTENSIONS", async () => {
  const { MAX_LANDED_EXTENSIONS } = await import("./worker.ts");
  const queued = async (): Promise<IssueComment[]> => [
    { id: 2, login: "mergify[bot]", body: "Entered the queue", createdAt: "2026-01-01T00:00:05Z" },
  ];
  let n = 0;
  for (let i = 0; i < MAX_LANDED_EXTENSIONS; i++) {
    const r = await probe("a/b", 1, "", fake(base), queued, n);
    assertEquals(r.landedVerdict, "queued");
    n = r.landedExtensions;
  }
  const last = await probe("a/b", 1, "", fake(base), queued, n);
  assertEquals(last.landedVerdict, "waiting");
  assertEquals(last.landedExtensions, 0);
});

test("landed-probe: Mergify 'merged' while GitHub shows unmerged escalates, never extends", async () => {
  const merged = async (): Promise<IssueComment[]> => [
    { id: 2, login: "mergify[bot]", body: "✅ Merged into main", createdAt: "2026-01-01T00:00:05Z" },
  ];
  assertEquals((await probe("a/b", 1, "", fake(base), merged)).landedVerdict, "waiting");
});

test("merge-loop #1220: arming a fresh merge attempt resets landedExtensions (evicted re-enqueue gets a full budget)", () => {
  const xml = readFileSync(new URL("../../resources/processes/merge-loop.bpmn", import.meta.url), "utf8");
  const arm = xml.slice(xml.indexOf('<bpmn:serviceTask id="arm-merge"'));
  const body = arm.slice(0, arm.indexOf("</bpmn:serviceTask>"));
  assertEquals(/<zeebe:output source="=0" target="landedExtensions" \/>/.test(body), true);
});

test("landed-probe: a timer-won non-conflict eviction is recorded through the canonical classifier (#1395 review)", async () => {
  const seen: PrState[] = [];
  const rec = async (st: PrState) => {
    seen.push(st);
    return null;
  };
  const dropped = { ...base, mergeQueueEntry: false };
  assertEquals((await probe("a/b", 1, "", fake(dropped), noComments, 0, rec)).landedVerdict, "evicted");
  assertEquals(seen.length, 1);
  // A conflicting departure is classified too (a person may have removed it; issue #1465) — the
  // classifier itself skips the failed-job lookup for a DIRTY head. A closed PR is not recorded.
  await probe("a/b", 1, "", fake({ ...dropped, mergeStateStatus: "DIRTY" }), noComments, 0, rec);
  await probe("a/b", 1, "", fake({ ...base, state: "closed" }), noComments, 0, rec);
  assertEquals(seen.length, 2);
  // A recorder failure still re-arms.
  const boom = async () => {
    throw new Error("x");
  };
  assertEquals((await probe("a/b", 1, "", fake(dropped), noComments, 0, boom)).landedVerdict, "evicted");
});

test("landed-probe: an eviction (conflicting too) is classified and reports the dequeued mergeStatus (#1465)", async () => {
  const seen: string[] = [];
  const rec = async (st: PrState) => {
    seen.push(st.mergeStateStatus ?? "");
    return { classification: { decision: "manual" }, mergeStatus: "dequeued:manual" };
  };
  const out = await probe("a/b", 1, "", fake({ ...base, mergeStateStatus: "DIRTY" }), noComments, 0, rec);
  assertEquals(out.landedVerdict, "evicted");
  assertEquals(out.mergeStatus, "dequeued:manual");
  assertEquals(seen, ["DIRTY"]);
});

test("landed-probe: an evicted PR whose removal reason is unreadable escalates, never re-arms (#1465 review)", async () => {
  const { RemovalReasonUnreadableError } = await import("../../app/mergeStage.ts");
  const out = await probe("a/b", 1, "", fake({ ...base, mergeQueueEntry: false }), noComments, 0, async () => {
    throw new RemovalReasonUnreadableError("a/b#1");
  });
  assertEquals(out.landedVerdict, "waiting");
  assertEquals(out.mergeStatus, "dequeued:unknown");
});

test("an unexplained confirmed queue absence charges the shared recovery budget, then escalates once spent (#1474 review)", async () => {
  const charges: string[] = [];
  let spent = false;
  const budget = { chargedByThisJob: async () => false, exhausted: async () => spent, charge: async (d: string) => void charges.push(d) };
  const absent = fake({ ...base, mergeQueueEntry: false });
  const first = await probe("a/b", 1, "", absent, noComments, 0, async () => null, budget);
  assertEquals(first.landedVerdict, "evicted");
  assertEquals(charges.length, 1);
  spent = true;
  const second = await probe("a/b", 1, "", absent, noComments, 0, async () => null, budget);
  assertEquals(second.landedVerdict, "waiting");
  assertEquals(charges.length, 1);
  // A classified merge-group failure is explained: it re-arms without touching the budget.
  const explained = await probe("a/b", 1, "", absent, noComments, 0, async () => ({ classification: { decision: "skew" }, mergeStatus: null }), budget);
  assertEquals(explained.landedVerdict, "evicted");
  assertEquals(charges.length, 1);
});

test("repeated unclassified `other` queue removals spend the recovery budget, then escalate (#1465 review)", async () => {
  const charges: string[] = [];
  const max = 3;
  const budget = { chargedByThisJob: async () => false, exhausted: async () => charges.length >= max, charge: async (d: string) => void charges.push(d) };
  const absent = fake({ ...base, mergeQueueEntry: false });
  const other = async () => ({ classification: { decision: null, removal: "other" }, mergeStatus: "dequeued:other" });
  const verdicts: string[] = [];
  for (let i = 0; i < max + 1; i++) verdicts.push((await probe("a/b", 1, "", absent, noComments, 0, other, budget)).landedVerdict);
  assertEquals(verdicts, ["evicted", "evicted", "evicted", "waiting"]);
  assertEquals(charges.length, max);
  // The exhausted escalation still reports the departure, so the instance never stays `queued`.
  assertEquals((await probe("a/b", 1, "", absent, noComments, 0, other, budget)).mergeStatus, "dequeued:other");
  assertEquals((await probe("a/b", 1, "", absent, noComments, 0, async () => null, budget)).mergeStatus, "dequeued:unknown");
});

test("a failed recovery-budget charge never re-arms an unexplained absence (#1474 closer look)", async () => {
  const budget = {
    chargedByThisJob: async () => false,
    exhausted: async () => false,
    charge: async () => {
      throw new Error("write failed");
    },
  };
  const absent = fake({ ...base, mergeQueueEntry: false });
  let verdict: string | null = null;
  let threw = false;
  try {
    verdict = (await probe("a/b", 1, "", absent, noComments, 0, async () => null, budget)).landedVerdict;
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
  assertEquals(verdict, null);
});

test("an unreadable recovery history fails the probe instead of charging again (#1474 review)", async () => {
  const charges: string[] = [];
  const budget = {
    chargedByThisJob: async (): Promise<boolean> => {
      throw new Error("read failed");
    },
    exhausted: async () => false,
    charge: async (d: string) => void charges.push(d),
  };
  const absent = fake({ ...base, mergeQueueEntry: false });
  let threw = false;
  try {
    await probe("a/b", 1, "", absent, noComments, 0, async () => null, budget);
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
  assertEquals(charges.length, 0);
});

test("a redelivered landed probe replays its own recorded recovery instead of escalating (#1474 review)", async () => {
  const rows: Record<string, unknown>[] = [
    { id: 1, pr_key: "a/b#1", outcome: NO_ENTRY_EVICTED_OUTCOME, detail: "[job 7] earlier" },
    { id: 2, pr_key: "a/b#1", outcome: NO_ENTRY_EVICTED_OUTCOME, detail: "[job 8] earlier" },
  ];
  const merges = {
    find: async () => rows,
    insert: async (r: Record<string, unknown>) => void rows.push({ id: rows.length + 1, ...r }),
  };
  const absent = fake({ ...base, mergeQueueEntry: false });
  const first = await probe("a/b", 1, "", absent, noComments, 0, async () => null, recoveryBudget(merges, "a/b#1", "9"));
  assertEquals(first.landedVerdict, "evicted");
  assertEquals(rows.length, 3);
  // Completion failed: the same job (jobKey 9) is redelivered and must replay, not escalate.
  const retry = await probe("a/b", 1, "", absent, noComments, 0, async () => null, recoveryBudget(merges, "a/b#1", "9"));
  assertEquals(retry.landedVerdict, "evicted");
  assertEquals(rows.length, 3);
  // A DIFFERENT job sees the budget spent and escalates.
  const other = await probe("a/b", 1, "", absent, noComments, 0, async () => null, recoveryBudget(merges, "a/b#1", "10"));
  assertEquals(other.landedVerdict, "waiting");
});

test("a redelivery whose queue membership reads indeterminate replays its recorded recovery (#1474 review)", async () => {
  const charges: string[] = [];
  const budget = { chargedByThisJob: async () => true, exhausted: async () => true, charge: async (d: string) => void charges.push(d) };
  const unknown = fake({ ...base, mergeQueueEntry: null });
  assertEquals((await probe("a/b", 1, "", unknown, noComments, 0, async () => null, budget)).landedVerdict, "evicted");
  assertEquals(charges.length, 0);
  // Not charged by this job: indeterminate membership stays "waiting" as before.
  const fresh = { ...budget, chargedByThisJob: async () => false };
  assertEquals((await probe("a/b", 1, "", unknown, noComments, 0, async () => null, fresh)).landedVerdict, "waiting");
  // Terminal overrides win over the replay.
  assertEquals((await probe("a/b", 1, "", fake({ ...base, mergeQueueEntry: null, merged: true }), noComments, 0, async () => null, budget)).landedVerdict, "landed");
});

test("landed-probe: a still-running merge group defers the re-arm instead of evicting (#1433 review)", async () => {
  const dropped = { ...base, mergeQueueEntry: false };
  const pending = async () => MERGE_GROUP_PENDING;
  assertEquals((await probe("a/b", 1, "", fake(dropped), noComments, 0, pending)).landedVerdict, "queued");
});

test("the app's own unpublished dependency withdrawal re-arms without classifying or charging the budget (issue #1886)", async () => {
  const charges: string[] = [];
  let classified = false;
  const budget = { chargedByThisJob: async () => false, exhausted: async () => true, charge: async (d: string) => void charges.push(d) };
  const out = await probe("a/b", 1, "", fake({ ...base, mergeQueueEntry: false }), noComments, 0, async () => {
    classified = true;
    return { classification: { decision: "manual" }, mergeStatus: "dequeued:manual" };
  }, budget, async () => true);
  assertEquals(out.landedVerdict, "evicted");
  assertEquals(out.mergeStatus, undefined);
  assertEquals(classified, false);
  assertEquals(charges.length, 0);
});

test("a withdrawal recorded after the pre-check (classifier returns the replay sentinel) re-arms without charging the budget (PR #1925 review)", async () => {
  const charges: string[] = [];
  const budget = { chargedByThisJob: async () => false, exhausted: async () => true, charge: async (d: string) => void charges.push(d) };
  const out = await probe("a/b", 1, "", fake({ ...base, mergeQueueEntry: false }), noComments, 0, async () => WITHDRAWAL_REPLAY, budget, async () => false);
  assertEquals(out.landedVerdict, "evicted");
  assertEquals(out.mergeStatus, undefined);
  assertEquals(charges.length, 0);
});

const withHead = { ...base, headRefOid: "abc" };
const probeWithCheck = (check: Parameters<typeof probe>[9], comments: Parameters<typeof probe>[4] = noComments) =>
  probe("a/b", 1, "", fake(withHead), comments, 0, null, null, null, check);

test("landed-probe #2097: a PR Mergify is testing or bisecting extends the wait, never escalates", async () => {
  for (const pr of [4985, 5026, 5027, 5029]) {
    const body = readFileSync(new URL(`../../test/fixtures/mergify/queued-${pr}.md`, import.meta.url), "utf8");
    const out = await probe("a/b", pr, "", fake(base), async () => [mergify(body)]);
    assertEquals([out.landedVerdict, out.landedExtensions, out.landedQueueSeen], ["queued", 1, true], String(pr));
  }
});

test("landed-probe #2097: an in-progress Mergify queue check extends when no comment settles it", async () => {
  const running = async () => ({ status: "in_progress", title: "Running merge queue checks" });
  assertEquals((await probeWithCheck(running)).landedVerdict, "queued");
  assertEquals((await probeWithCheck(running, async () => null)).landedVerdict, "queued");
  // Mergify's own departure report outranks the check run.
  assertEquals((await probeWithCheck(running, async () => [mergify("Left the queue · `ci` failed")])).landedVerdict, "waiting");
});

test("landed-probe #2097: a PR still in GitHub's native queue extends", async () => {
  assertEquals((await probe("a/b", 1, "", fake({ ...base, mergeQueueEntry: true }), noComments)).landedVerdict, "queued");
});

test("landed-probe #2097: an unclassifiable status is quoted, and says whether the PR was ever queued", async () => {
  const dequeued = await probeWithCheck(async () => ({ status: "completed", title: "Dequeued — checks failed" }));
  assertEquals([dequeued.landedVerdict, dequeued.landedQueueSeen], ["waiting", true]);
  assertEquals(dequeued.landedDetail, "Mergify's merge-queue check is `completed`: Dequeued — checks failed");
  const ready = await probeWithCheck(async () => ({ status: "completed", title: "Merge queue is ready" }));
  assertEquals([ready.landedVerdict, ready.landedQueueSeen], ["waiting", false]);
  const nothing = await probeWithCheck(async () => null);
  assertEquals([nothing.landedDetail, nothing.landedQueueSeen], ["neither GitHub nor Mergify reports a merge-queue status for it", false]);
  const unreadable = await probeWithCheck(
    async () => {
      throw new Error("boom");
    },
    async () => null,
  );
  assertEquals(unreadable.landedDetail, "the PR's comments could not be read; Mergify's merge-queue check could not be read");
});

test("landed-probe #2097: a PR an earlier extension saw queued stays seen, whatever this probe can read", async () => {
  const unreadable: Parameters<typeof probe>[3] = async () => {
    throw new Error("boom");
  };
  for (const [name, fetch] of [["unreadable PR", unreadable], ["no queue status", fake(base)]] as const) {
    const later = await probe("a/b", 1, "", fetch, noComments, 1);
    assertEquals([later.landedVerdict, later.landedQueueSeen, later.landedExtensions], ["waiting", true, 0], name);
    assertEquals((await probe("a/b", 1, "", fetch, noComments, 0)).landedQueueSeen, false, name);
  }
});
