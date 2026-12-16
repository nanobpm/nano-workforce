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
  const mk = (plan: Record<string, { derived_status: string }>, run: Record<string, { derived_status: string; pr_key?: string | null }>, pr: Record<string, { derived_status: string }>) => ({
    plan: async (k: string) => plan[k] ?? null,
    run: async (k: string) => run[k] ?? null,
    pr: async (k: string) => pr[k] ?? null,
    planActive: ["planning", "running"],
    runActive: ["running", "escalated"],
    prActive: ["converging", "waiting_review"],
  });
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({ "o/r#1": { derived_status: "running" } }, {}, {})), true);
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({ "o/r#1": { derived_status: "abandoned" } }, {}, {})), false, "cancelled plan");
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, { "o/r#1": { derived_status: "abandoned" } }, {})), false, "cancelled run");
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, { "o/r#1": { derived_status: "running" } }, {})), true);
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, { "o/r#1": { derived_status: "converging", pr_key: "o/r#9" } }, { "o/r#9": { derived_status: "waiting_review" } })), true, "converging with live PR");
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, { "o/r#1": { derived_status: "converging", pr_key: "o/r#9" } }, { "o/r#9": { derived_status: "abandoned" } })), false, "converging with dead PR");
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, { "o/r#1": { derived_status: "converging", pr_key: null } }, {})), null, "unknown PR");
  assertEquals(await isLiveDeliveryOwner("o/r#1", mk({}, {}, {})), false);
});
