import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { PrState } from "../../app/github.ts";
import type { IssueComment } from "../../app/issuePrLink.ts";
import { probeLanded as probe } from "./worker.ts";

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
    return "dequeued:manual";
  };
  const out = await probe("a/b", 1, "", fake({ ...base, mergeStateStatus: "DIRTY" }), noComments, 0, rec);
  assertEquals(out.landedVerdict, "evicted");
  assertEquals(out.mergeStatus, "dequeued:manual");
  assertEquals(seen, ["DIRTY"]);
});

test("landed-probe: an evicted PR whose removal reason is unreadable escalates, never re-arms (#1465 review)", async () => {
  const { RemovalReasonUnreadableError } = await import("../../app/service.ts");
  const out = await probe("a/b", 1, "", fake({ ...base, mergeQueueEntry: false }), noComments, 0, async () => {
    throw new RemovalReasonUnreadableError("a/b#1");
  });
  assertEquals(out.landedVerdict, "waiting");
  assertEquals(out.mergeStatus, undefined);
});
