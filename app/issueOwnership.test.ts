// Issue #1243: terminal feature runs must leave their issue closed, owned, or escalated.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import {
  flagUnownedOpenIssue,
  pollUnownedSkippedFeatures,
  resolveSkippedFeature,
  UNOWNED_OPEN_ISSUE_LABEL,
  UNOWNED_RECHECK_MS,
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
    setLabel: async (k: string, l: string) => void labels.set(k, l),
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
