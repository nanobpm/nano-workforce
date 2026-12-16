// Issue #1243: terminal feature runs must leave their issue closed, owned, or escalated.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import {
  isLiveDeliveryOwner,
  flagUnownedOpenIssue,
  pollUnownedSkippedFeatures,
  resolveSkippedFeature,
  UNOWNED_OPEN_ISSUE_LABEL,
  UNOWNED_MAX_PER_PASS,
  UNOWNED_RECHECK_MS,
  unownedLabelPatch,
} from "./issueOwnership.ts";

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
