// Issue #1243: terminal feature runs must leave their issue closed, owned, or escalated.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import {
  isLiveDeliveryOwner,
  parentLiveOwner,
  SUPERSEDED_UNOWNED_LABEL,
  flagUnownedOpenIssue,
  pollUnownedSkippedFeatures,
  resolveSkippedFeature,
  UNOWNED_OPEN_ISSUE_LABEL,
  UNOWNED_MAX_PER_PASS,
  UNOWNED_RECHECK_MS,
  unownedLabelPatch,
} from "./issueOwnership.ts";
import { SUPERSEDED_LABEL } from "./deliveryPrecheck.ts";

test("resolveSkippedFeature: closed stays skipped; open/unknown escalates", () => {
  assertEquals(resolveSkippedFeature({ issueKey: "o/r#1", issueState: "closed" }).status, "skipped");
  const open = resolveSkippedFeature({ issueKey: "o/r#1", issueState: "open", summary: "Part of #1" });
  assertEquals(open.status, "blocked");
  assert(open.status === "blocked" && open.question.includes("Part of #1"));
  assertEquals(resolveSkippedFeature({ issueKey: "o/r#1", issueState: null }).status, "blocked");
});

test("flagUnownedOpenIssue is idempotent and clears on close", () => {
  assertEquals(flagUnownedOpenIssue("nothing to do", "open"), UNOWNED_OPEN_ISSUE_LABEL);
  assertEquals(flagUnownedOpenIssue(UNOWNED_OPEN_ISSUE_LABEL, "open"), null);
  assertEquals(flagUnownedOpenIssue(UNOWNED_OPEN_ISSUE_LABEL, "closed"), "issue closed");
  assertEquals(flagUnownedOpenIssue("nothing to do", "closed"), null);
  assertEquals(flagUnownedOpenIssue("nothing to do", null), null);
});

test("pollUnownedSkippedFeatures flags the production shapes (terminal skipped, issue open)", async () => {
  const rows = [
    { feature_key: "nanobpm/nano-bpm#2703", repo: "nanobpm/nano-bpm", issue_number: 2703, delivery_label: "nothing to do" },
    { feature_key: "nanobpm/nano-bpm#2705", repo: "nanobpm/nano-bpm", issue_number: 2705, delivery_label: "nothing to do" },
    { feature_key: "o/r#3", repo: "o/r", issue_number: 3, delivery_label: "nothing to do" },
  ];
  const labels = new Map<string, string>();
  const checked = new Map<string, number>();
  let t = 1_000;
  const deps = {
    listSkipped: async () => rows,
    issueState: async (_r: string, n: number) => (n === 3 ? ("closed" as const) : ("open" as const)),
    setLabel: async (r: { feature_key: string }, l: string) => (labels.set(r.feature_key, l), true),
    now: () => t,
    checked,
  };
  const flagged = await pollUnownedSkippedFeatures(deps);
  assertEquals(flagged, ["nanobpm/nano-bpm#2703", "nanobpm/nano-bpm#2705"]);
  assertEquals(labels.get("o/r#3"), undefined);
  // throttled: an immediate re-pass reads nothing
  let reads = 0;
  await pollUnownedSkippedFeatures({ ...deps, issueState: async () => (reads++, "open" as const) });
  assertEquals(reads, 0);
  t += UNOWNED_RECHECK_MS;
  await pollUnownedSkippedFeatures({ ...deps, issueState: async () => (reads++, "open" as const) });
  assertEquals(reads, 3);
});

test("pollUnownedSkippedFeatures rotates least-recently-checked first (no starvation)", async () => {
  const rows = Array.from({ length: UNOWNED_MAX_PER_PASS + 1 }, (_, i) => ({ feature_key: `o/r#${i}`, repo: "o/r", issue_number: i + 1, delivery_label: null }));
  const checked = new Map<string, number>();
  let t = 0;
  const seen = new Set<number>();
  const deps = {
    listSkipped: async () => rows,
    issueState: async (_r: string, n: number) => (seen.add(n), "closed" as const),
    setLabel: async () => true,
    now: () => t,
    checked,
  };
  await pollUnownedSkippedFeatures(deps);
  t += UNOWNED_RECHECK_MS;
  seen.clear();
  await pollUnownedSkippedFeatures(deps);
  assertEquals(seen.has(UNOWNED_MAX_PER_PASS + 1), true);
});

test("pollUnownedSkippedFeatures reports a flag only when the guarded write lands", async () => {
  const flagged = await pollUnownedSkippedFeatures({
    listSkipped: async () => [{ feature_key: "o/r#1", repo: "o/r", issue_number: 1, delivery_label: null, process_key: "p1" }],
    issueState: async () => "open" as const,
    setLabel: async () => false, // redispatched mid-read
    checked: new Map(),
  });
  assertEquals(flagged, []);
});

test("flagging an acknowledged skipped run unowned clears the dismissal so it returns to Active", () => {
  assertEquals(unownedLabelPatch(UNOWNED_OPEN_ISSUE_LABEL, "t"), { delivery_label: UNOWNED_OPEN_ISSUE_LABEL, updated_at: "t", acknowledged_at: null });
  // Clearing the flag (issue closed) must not resurrect or drop an operator ack.
  assert(!("acknowledged_at" in unownedLabelPatch("issue closed", "t")));
});

test("isLiveDeliveryOwner reads tracking views and follows a converging run to its PR (#1254 review)", async () => {
  type Row = { derived_status: string; process_key?: string | null; pr_key?: string | null; pr_linked_pr_key?: string | null; delivery?: string | null };
  const mk = (plan: Record<string, Row>, run: Record<string, Row>, pr: Record<string, Row>) => ({
    plan: async (k: string) => plan[k] ?? null,
    run: async (k: string) => run[k] ?? null,
    pr: async (k: string) => pr[k] ?? null,
    planActive: ["planning", "running"],
    runActive: ["running", "escalated"],
    prActive: ["converging", "waiting_review"],
  });
  const K = { process_key: "pk" };
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({ "o/r#1": { derived_status: "running", ...K } }, {}, {})), true);
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({ "o/r#1": { derived_status: "abandoned", ...K } }, {}, {})), false, "cancelled plan");
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, { "o/r#1": { derived_status: "abandoned", ...K } }, {})), false, "cancelled run");
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, { "o/r#1": { derived_status: "running", ...K } }, {})), true);
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, { "o/r#1": { derived_status: "converging", pr_key: "o/r#9" } }, { "o/r#9": { derived_status: "waiting_review", ...K } })), true, "converging with live PR");
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, { "o/r#1": { derived_status: "converging", pr_key: "o/r#9" } }, { "o/r#9": { derived_status: "abandoned", ...K } })), false, "converging with dead PR");
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, { "o/r#1": { derived_status: "converging", pr_key: null } }, {})), null, "unknown PR");
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, {}, {})), false);
});

test("isLiveDeliveryOwner requires a confirmed process_key: failed/keyless launches are not owners (PR #1258 review)", async () => {
  type Row = { derived_status: string; process_key?: string | null; pr_key?: string | null; pr_linked_pr_key?: string | null; delivery?: string | null };
  const mk = (plan: Record<string, Row>, run: Record<string, Row>, pr: Record<string, Row>) => ({
    plan: async (k: string) => plan[k] ?? null,
    run: async (k: string) => run[k] ?? null,
    pr: async (k: string) => pr[k] ?? null,
    planActive: ["planning", "dispatched"],
    runActive: ["running", "escalated"],
    prActive: ["converging", "waiting_review"],
  });
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, { "o/r#1": { derived_status: "running", process_key: null } }, {})), false, "keyless running run");
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, { "o/r#1": { derived_status: "running", process_key: "" } }, {})), false, "empty-key running run");
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({ "o/r#1": { derived_status: "planning", process_key: null } }, {}, {})), false, "keyless planning plan");
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, { "o/r#1": { derived_status: "converging", pr_key: "o/r#9" } }, { "o/r#9": { derived_status: "waiting_review", process_key: null } })), false, "keyless PR");
});

test("isLiveDeliveryOwner uses the CURRENT pr_key, not the announced pr_linked_pr_key (PR #1258 review)", async () => {
  const r = {
    plan: async () => null,
    run: async () => ({ derived_status: "converging", process_key: "pk", pr_key: "o/r#10", pr_linked_pr_key: "o/r#9" }),
    pr: async (k: string) => (k === "o/r#10" ? { derived_status: "waiting_review", process_key: "p10" } : { derived_status: "merged", process_key: "p9" }),
    planActive: [],
    runActive: ["running"],
    prActive: ["waiting_review"],
  };
  assertEquals(await isLiveDeliveryOwner("o/r#1", r), true);
});

test("isLiveDeliveryOwner counts a done plan whose slice PRs are still converging (PR #1258 review)", async () => {
  const r = (delivery: string | null) => ({
    plan: async () => ({ derived_status: "done", process_key: "pk", delivery }),
    run: async () => null,
    pr: async () => null,
    planActive: ["planning", "dispatched"],
    runActive: [],
    prActive: [],
  });
  assertEquals(await isLiveDeliveryOwner("o/r#1", r("converging")), true);
  assertEquals(await isLiveDeliveryOwner("o/r#1", r("landed")), false);
  assertEquals(await isLiveDeliveryOwner("o/r#1", r(null)), false);
});

// Issue #1326: edge cases for the parent-ownership warning — a parent with no feature instance, a
// parent whose instance was cancelled, and an adopted parent — driven end to end through the poller
// pass so both raising AND clearing the warning are asserted.
type OwnerRow = { derived_status: string; process_key?: string | null; pr_key?: string | null; delivery?: string | null };
const owners = (plan: Record<string, OwnerRow>, run: Record<string, OwnerRow>, pr: Record<string, OwnerRow> = {}) => ({
  plan: async (k: string) => plan[k] ?? null,
  run: async (k: string) => run[k] ?? null,
  pr: async (k: string) => pr[k] ?? null,
  planActive: ["planning", "dispatched", "running"],
  runActive: ["running", "escalated"],
  prActive: ["converging", "waiting_review"],
});
const PARENT = "o/r#100";

/** Run one poller pass over a single superseded parent row; returns the label written (or undefined). */
async function passOnce(label: string, issue: "open" | "closed", liveOwner: () => Promise<boolean | null>): Promise<string | undefined> {
  let wrote: string | undefined;
  await pollUnownedSkippedFeatures({
    listSkipped: async () => [{ feature_key: PARENT, repo: "o/r", issue_number: 100, delivery_label: label, process_key: "p" }],
    issueState: async () => issue,
    liveOwner: async () => liveOwner(),
    setLabel: async (_r, l) => ((wrote = l), true),
    checked: new Map(),
  });
  return wrote;
}

test("parent with NO feature instance (no plan, no run, no sub-issues) is unowned → warning raised (#1326)", async () => {
  const owned = await parentLiveOwner(PARENT, owners({}, {}), async () => []);
  assertEquals(owned, false);
  assertEquals(await passOnce(SUPERSEDED_LABEL, "open", async () => owned), SUPERSEDED_UNOWNED_LABEL);
  // Sub-issues exist but none has a run either: still unowned.
  assertEquals(await parentLiveOwner(PARENT, owners({}, {}), async () => ["o/r#101", "o/r#102"]), false);
});

test("parent with no instance but a LIVE sub-issue run is owned → warning cleared (#1326)", async () => {
  const owned = await parentLiveOwner(PARENT, owners({}, { "o/r#101": { derived_status: "running", process_key: "k" } }), async () => ["o/r#101"]);
  assertEquals(owned, true);
  assertEquals(await passOnce(SUPERSEDED_UNOWNED_LABEL, "open", async () => owned), SUPERSEDED_LABEL);
  assertEquals(await passOnce(SUPERSEDED_LABEL, "open", async () => owned), undefined, "already exempt: no write");
});

test("parent whose instance was CANCELLED (abandoned plan/run) is unowned → warning raised (#1326)", async () => {
  const cancelledPlan = owners({ [PARENT]: { derived_status: "abandoned", process_key: "k" } }, {});
  assertEquals(await parentLiveOwner(PARENT, cancelledPlan, async () => []), false);
  const cancelledRun = owners({}, { [PARENT]: { derived_status: "abandoned", process_key: "k" } });
  assertEquals(await parentLiveOwner(PARENT, cancelledRun, async () => []), false);
  // Cancelled sub-issue runs do not own the parent either.
  const cancelledSubs = owners({}, { "o/r#101": { derived_status: "abandoned", process_key: "k" } });
  const owned = await parentLiveOwner(PARENT, cancelledSubs, async () => ["o/r#101"]);
  assertEquals(owned, false);
  assertEquals(await passOnce(SUPERSEDED_LABEL, "open", async () => owned), SUPERSEDED_UNOWNED_LABEL);
  // Closing the cancelled parent clears the warning and restores the superseded provenance.
  assertEquals(await passOnce(SUPERSEDED_UNOWNED_LABEL, "closed", async () => owned), SUPERSEDED_LABEL);
});

test("ADOPTED parent: a live adopting plan owns it; once its delivery lands it no longer does (#1326)", async () => {
  // An epic plan adopting the parent's existing sub-issues is keyed by the parent itself.
  const adopting = owners({ [PARENT]: { derived_status: "dispatched", process_key: "k" } }, {});
  let subReads = 0;
  assertEquals(await parentLiveOwner(PARENT, adopting, async () => (subReads++, [])), true);
  assertEquals(subReads, 0, "a live parent plan short-circuits the sub-issue read");
  assertEquals(await passOnce(SUPERSEDED_UNOWNED_LABEL, "open", async () => true), SUPERSEDED_LABEL);
  // Plan done, slice PRs still converging: still owned.
  const converging = owners({ [PARENT]: { derived_status: "done", process_key: "k", delivery: "converging" } }, {});
  assertEquals(await parentLiveOwner(PARENT, converging, async () => []), true);
  // Plan done and landed, issue still open, no live sub-issue run: unowned → warning raised.
  const landed = owners({ [PARENT]: { derived_status: "done", process_key: "k", delivery: "landed" } }, {});
  const owned = await parentLiveOwner(PARENT, landed, async () => ["o/r#101"]);
  assertEquals(owned, false);
  assertEquals(await passOnce(SUPERSEDED_LABEL, "open", async () => owned), SUPERSEDED_UNOWNED_LABEL);
});

test("parent ownership is UNKNOWN on a read failure → the warning is neither raised nor cleared (#1326)", async () => {
  assertEquals(await parentLiveOwner(PARENT, owners({}, {}), async () => null), null, "sub-issue read failed");
  const unknownPr = owners({}, { "o/r#101": { derived_status: "converging", pr_key: "o/r#9" } });
  assertEquals(await parentLiveOwner(PARENT, unknownPr, async () => ["o/r#101"]), null, "converging sub-run's PR unreadable");
  // ...but a definite live owner elsewhere still wins over an unknown sibling.
  const mixed = owners({}, { "o/r#101": { derived_status: "converging", pr_key: "o/r#9" }, "o/r#102": { derived_status: "running", process_key: "k" } });
  assertEquals(await parentLiveOwner(PARENT, mixed, async () => ["o/r#101", "o/r#102"]), true);
  assertEquals(await passOnce(SUPERSEDED_LABEL, "open", async () => null), undefined);
  assertEquals(await passOnce(SUPERSEDED_UNOWNED_LABEL, "open", async () => null), undefined);
  // A throwing owner read is treated as unknown too.
  assertEquals(await passOnce(SUPERSEDED_LABEL, "open", async () => { throw new Error("boom"); }), undefined);
});
