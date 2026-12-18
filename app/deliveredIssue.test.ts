import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkDeliveredIssue,
  claimIssueSettle,
  installIssueSettle,
  issueSettleSubjects,
  listUnsettledMergedRuns,
  releaseIssueSettle,
  closeDeliveredIssue,
  DELIVERED_ISSUE_CLOSE_MARKER,
  decideSettle,
  gateTargetsFromProbesVar,
  issueHandlesInText,
  issueOpenAfterDeliveryQuestion,
  type MergedRunRow,
  pollDeliveredIssueSettle,
  readinessTargetNote,
  splitDeliveredPrs,
  withReadinessTargetNotes,
} from "./deliveredIssue.ts";
import type { Rest } from "./deliveryPrecheck.ts";
import { issueStateCommand } from "./readiness.ts";

function fakeRest(routes: Record<string, unknown>): { rest: Rest; calls: string[] } {
  const calls: string[] = [];
  const rest: Rest = async (method, path, body) => {
    calls.push(`${method} ${path.split("?")[0]}${body ? ` ${JSON.stringify(body)}` : ""}`);
    const key = `${method} ${path.split("?")[0]}`;
    if (!(key in routes)) throw new Error(`404 ${key}`);
    return routes[key];
  };
  return { rest, calls };
}

test("check: open issue + every PR merged → open-after-delivery with the PR urls", async () => {
  const { rest } = fakeRest({ "GET repos/o/r/issues/7": { state: "open" }, "GET repos/o/r/pulls/9": { merged: true } });
  assert.deepEqual(await checkDeliveredIssue(rest, "o/r", 7, ["o/r#9"]), { state: "open-after-delivery", prUrls: ["https://github.com/o/r/pull/9"] });
});

test("check: closed issue, unmerged PR, or no PR → nothing to settle", async () => {
  const closed = fakeRest({ "GET repos/o/r/issues/7": { state: "closed" }, "GET repos/o/r/pulls/9": { merged: true } });
  assert.equal((await checkDeliveredIssue(closed.rest, "o/r", 7, ["o/r#9"])).state, "none");
  const unmerged = fakeRest({ "GET repos/o/r/issues/7": { state: "open" }, "GET repos/o/r/pulls/9": { merged: false, merged_at: null } });
  assert.equal((await checkDeliveredIssue(unmerged.rest, "o/r", 7, ["o/r#9"])).state, "none");
  const none = fakeRest({});
  assert.equal((await checkDeliveredIssue(none.rest, "o/r", 7, [])).state, "none");
  assert.equal(none.calls.length, 0);
});

test("check: a GitHub read error propagates (the job retries, never silently skips)", async () => {
  await assert.rejects(checkDeliveredIssue(fakeRest({}).rest, "o/r", 7, ["o/r#9"]), /404/);
});

test("close: posts the evidence comment linking the PRs, then closes as completed", async () => {
  const { rest, calls } = fakeRest({ "GET repos/o/r/issues/7/comments": [], "POST repos/o/r/issues/7/comments": { id: 1 }, "PATCH repos/o/r/issues/7": { state: "closed" } });
  await closeDeliveredIssue(rest, "o/r", 7, ["https://github.com/o/r/pull/9"], "all criteria shipped", "classifier");
  assert.equal(calls.length, 3);
  assert.match(calls[1], /POST repos\/o\/r\/issues\/7\/comments .*pull\/9.*all criteria shipped/);
  assert.equal(calls[2], 'PATCH repos/o/r/issues/7 {"state":"closed","state_reason":"completed"}');
});

test("close: a retried job never posts the evidence comment twice", async () => {
  const { rest, calls } = fakeRest({ "GET repos/o/r/issues/7/comments": [{ body: `${DELIVERED_ISSUE_CLOSE_MARKER}\nx` }], "PATCH repos/o/r/issues/7": {} });
  await closeDeliveredIssue(rest, "o/r", 7, [], null, "operator");
  assert.ok(!calls.some((c) => c.startsWith("POST")));
});

test("decideSettle: operator answer wins; classifier complete closes; else escalate", () => {
  assert.deepEqual(decideSettle({ complete: true }), { kind: "close", by: "classifier" });
  assert.deepEqual(decideSettle({ complete: false }), { kind: "escalate" });
  assert.deepEqual(decideSettle({}), { kind: "escalate" });
  assert.deepEqual(decideSettle({ complete: false, resolution: "close" }), { kind: "close", by: "operator" });
  assert.deepEqual(decideSettle({ resolution: "remaining", note: " docs page " }), { kind: "remaining", note: "docs page" });
  assert.deepEqual(decideSettle({ resolution: "remaining", note: "  " }), { kind: "escalate" });
});

test("escalation question names the issue and the PRs", () => {
  assert.equal(
    issueOpenAfterDeliveryQuestion("o/r#7", ["https://github.com/o/r/pull/9", "https://github.com/o/r/pull/10"]),
    "Issue o/r#7 is still open after its run delivered PRs https://github.com/o/r/pull/9, https://github.com/o/r/pull/10; close it or name the remaining scope.",
  );
  assert.deepEqual(splitDeliveredPrs("a\n\n b \n"), ["a", "b"]);
});

test("gate wording: a target with no live run is unsatisfiable until someone acts", () => {
  const note = readinessTargetNote({ handle: "o/r#7", liveRun: false });
  assert.match(note ?? "", /o\/r#7 has no live run, so this gate is unsatisfiable until someone acts/);
  assert.equal(readinessTargetNote({ handle: "o/r#7", liveRun: true }), null);
});

test("gate wording: links the target run's open issue-open-after-delivery escalation", () => {
  const note = readinessTargetNote({ handle: "o/r#7", liveRun: false, openEscalation: { userTaskKey: "555" } });
  assert.match(note ?? "", /still open after its run delivered.*task 555/);
  assert.equal(withReadinessTargetNotes("base", [null]), "base");
  assert.equal(withReadinessTargetNotes("base", ["a", null, "b"]), "base\n\na\n\nb");
});

test("gate targets: issue-state probes from the readinessProbes variable; text handles", () => {
  const probes = [
    { kind: "command", target: issueStateCommand("o/r", 7) },
    { kind: "command", target: issueStateCommand("o/r", 7) },
    { kind: "http", target: "https://example.com" },
  ];
  assert.deepEqual(gateTargetsFromProbesVar({ value: JSON.stringify(probes) }), ["o/r#7"]);
  assert.deepEqual(gateTargetsFromProbesVar({ value: "nope" }), []);
  assert.deepEqual(gateTargetsFromProbesVar({ value: "[]", isTruncated: true }), []);
  assert.deepEqual(issueHandlesInText("waiting on o/r#7 and x/y.z#12, again o/r#7"), ["o/r#7", "x/y.z#12"]);
});

test("poll pass: starts one settle instance per unstarted merged run, and un-claims on failure", async () => {
  const rows: MergedRunRow[] = [
    { feature_key: "o/r#1", repo: "o/r", issue_number: 1, pr_key: "o/r#11", process_key: "p1" },
    { feature_key: "o/r#3", repo: "o/r", issue_number: 3, pr_key: null, process_key: "p3" },
    { feature_key: "o/r#4", repo: "o/r", issue_number: 4, pr_key: "o/r#14", process_key: "p4" },
  ];
  const log: string[] = [];
  const started = await pollDeliveredIssueSettle({
    listMerged: async () => rows,
    claim: async (r) => (log.push(`claim ${r.feature_key}`), true),
    start: async (v) => {
      if (v.featureKey === "o/r#4") throw new Error("engine down");
      assert.equal(v.issue, "o/r#1");
      assert.equal(v.prKey, "o/r#11");
      return "900";
    },
    install: async (r, k) => void log.push(`install ${r.feature_key} ${k}`),
    release: async (r) => void log.push(`release ${r.feature_key}`),
    agentSlaTimeout: "PT1H",
  });
  assert.deepEqual(started, ["o/r#1"]);
  assert.deepEqual(log, ["claim o/r#1", "install o/r#1 900", "claim o/r#4", "release o/r#4"]);
});

test("poll pass: a lost claim CAS never starts an instance", async () => {
  let starts = 0;
  await pollDeliveredIssueSettle({
    listMerged: async () => [{ feature_key: "o/r#1", repo: "o/r", issue_number: 1, pr_key: "o/r#11", process_key: "p1" }],
    claim: async () => false,
    start: async () => (starts++, "1"),
    install: async () => {},
    release: async () => {},
    agentSlaTimeout: "PT1H",
  });
  assert.equal(starts, 0);
});

test("store: merged incarnations are listed once, claimed once, installed, released on failure (real migrations)", async () => {
  const { readdirSync } = await import("node:fs");
  const { memDataFor } = await import("../test/worldDb.ts");
  const files = readdirSync(new URL("../db/migrations/", import.meta.url))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const { data, db } = memDataFor(files);
  const ins = (k: string, status: string, pk: string) =>
    db.prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at) VALUES (?, 'o/r', 1, 'u', 'main', ?, ?, 'o/r#9', 't', 't')`).run(k, status, pk);
  ins("o/r#1", "merged", "p1");
  ins("o/r#2", "converging", "p2");
  const listed = await listUnsettledMergedRuns(data);
  assert.deepEqual(
    listed.map((r) => r.feature_key),
    ["o/r#1"],
  );
  const [run] = listed;
  assert.equal(await claimIssueSettle(data, run), true);
  assert.equal(await claimIssueSettle(data, run), false, "a second pass never double-claims");
  assert.deepEqual(await listUnsettledMergedRuns(data), []);
  assert.deepEqual([...(await issueSettleSubjects(data))], [], "a bare claim is not a subject link");
  await installIssueSettle(data, run, "900");
  assert.deepEqual([...(await issueSettleSubjects(data))], [["900", "o/r#1"]]);
  await releaseIssueSettle(data, run);
  assert.deepEqual([...(await issueSettleSubjects(data))], [["900", "o/r#1"]], "release only drops a claim");
  // A re-dispatched incarnation (new process_key) that merges again earns its own settle.
  db.prepare(`UPDATE feature_runs SET process_key = 'p1b' WHERE feature_key = 'o/r#1'`).run();
  assert.deepEqual(
    (await listUnsettledMergedRuns(data)).map((r) => r.process_key),
    ["p1b"],
  );
});
