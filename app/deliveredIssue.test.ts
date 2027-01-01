import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkDeliveredIssue,
  claimIssueSettle,
  resolveSettleTarget,
  deliveryPredatesReopen,
  isRetiredSettle,
  settleRunStillOwns,
  installIssueSettle,
  recordIssueSettleInstance,
  issueSettleSubjects,
  markIssueSettleDone,
  listUnsettledMergedRuns,
  DeliveredIssueUnreadableError,
  settleEscalationJobKey,
  settleEscalationQuestion,
  closeDeliveredIssue,
  DELIVERED_ISSUE_CLOSE_MARKER,
  decideSettle,
  deliveredIssueEscalationRef,
  deliveredIssueCloseBody,
  noteRemainingScope,
  gateTargetHandle,
  gateTargetsFromProbeTargetVar,
  gateTargetsFromProbeVar,
  ISSUE_SETTLE_STALE_MS,
  issueOpenAfterDeliveryQuestion,
  type MergedRunRow,
  pollDeliveredIssueSettle,
  adoptSettleInstance,
  gateTargetLive,
  gateTargetOwner,
  gateTargetSettlePending,
  readinessTargetNote,
  SETTLE_SCOPE_REPOS_VAR,
  settleScopeRepos,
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
  const { rest } = fakeRest({ "GET repos/o/r/issues/7": { state: "open" }, "GET repos/o/r/pulls/9": { merged: true, state: "closed", merged_at: "2026-01-01T00:00:00Z" } });
  assert.deepEqual(await checkDeliveredIssue(rest, "o/r", 7, ["o/r#9"]), { state: "open-after-delivery", prUrls: ["https://github.com/o/r/pull/9"], followUpRefs: [] });
});

test("check: closed issue, unmerged PR, or no PR → nothing to settle", async () => {
  const closed = fakeRest({ "GET repos/o/r/issues/7": { state: "closed" }, "GET repos/o/r/pulls/9": { merged: true, state: "closed", merged_at: "2026-01-01T00:00:00Z" } });
  assert.equal((await checkDeliveredIssue(closed.rest, "o/r", 7, ["o/r#9"])).state, "none");
  const unmerged = fakeRest({ "GET repos/o/r/issues/7": { state: "open" }, "GET repos/o/r/pulls/9": { merged: false, merged_at: null, state: "open" } });
  assert.equal((await checkDeliveredIssue(unmerged.rest, "o/r", 7, ["o/r#9"])).state, "none");
  const none = fakeRest({});
  assert.equal((await checkDeliveredIssue(none.rest, "o/r", 7, [])).state, "none");
  assert.equal(none.calls.length, 0);
});

test("check: an object body with no recognised state is unreadable (fails closed, never 'none')", async () => {
  const merged = { merged: true, state: "closed", merged_at: "2026-01-01T00:00:00Z" };
  for (const issue of [{}, { state: "weird" }]) {
    await assert.rejects(checkDeliveredIssue(fakeRest({ "GET repos/o/r/issues/7": issue, "GET repos/o/r/pulls/9": merged }).rest, "o/r", 7, ["o/r#9"]), DeliveredIssueUnreadableError);
  }
  for (const pull of [{}, { merged: false, merged_at: null }]) {
    await assert.rejects(checkDeliveredIssue(fakeRest({ "GET repos/o/r/issues/7": { state: "open" }, "GET repos/o/r/pulls/9": pull }).rest, "o/r", 7, ["o/r#9"]), DeliveredIssueUnreadableError);
  }
});

test("check: a GitHub read error propagates (the job retries, never silently skips)", async () => {
  await assert.rejects(checkDeliveredIssue(fakeRest({}).rest, "o/r", 7, ["o/r#9"]), /404/);
});

test("close: posts the evidence comment linking the PRs, then closes as completed", async () => {
  const { rest, calls } = fakeRest({ "GET repos/o/r/issues/7": { state: "open" }, "GET repos/o/r/issues/7/comments": [], "POST repos/o/r/issues/7/comments": { id: 1 }, "PATCH repos/o/r/issues/7": { state: "closed" } });
  await closeDeliveredIssue(rest, "o/r", 7, ["https://github.com/o/r/pull/9"], "all criteria shipped", "classifier");
  assert.equal(calls.length, 4);
  assert.match(calls[2], /POST repos\/o\/r\/issues\/7\/comments .*pull\/9.*all criteria shipped/);
  assert.equal(calls[3], 'PATCH repos/o/r/issues/7 {"state":"closed","state_reason":"completed"}');
});

test("close: a retried job never posts the evidence comment twice", async () => {
  const body = deliveredIssueCloseBody(["https://github.com/o/r/pull/9"], null, "operator");
  const { rest, calls } = fakeRest({ "GET repos/o/r/issues/7": { state: "open" }, "GET repos/o/r/issues/7/comments": [{ body }], "PATCH repos/o/r/issues/7": {} });
  await closeDeliveredIssue(rest, "o/r", 7, ["https://github.com/o/r/pull/9"], null, "operator");
  assert.ok(!calls.some((c) => c.startsWith("POST")));
});

test("close: an issue closed meanwhile (e.g. as not planned) is left untouched — no comment, no re-close", async () => {
  for (const by of ["classifier", "operator"] as const) {
    const { rest, calls } = fakeRest({ "GET repos/o/r/issues/7": { state: "closed", state_reason: "not_planned" }, "GET repos/o/r/issues/7/comments": [], "POST repos/o/r/issues/7/comments": { id: 1 }, "PATCH repos/o/r/issues/7": {} });
    await closeDeliveredIssue(rest, "o/r", 7, ["https://github.com/o/r/pull/9"], null, by);
    assert.ok(!calls.some((c) => c.startsWith("POST") || c.startsWith("PATCH")), by);
  }
});

test("close: an unreadable issue re-read retries instead of closing", async () => {
  const { rest, calls } = fakeRest({ "GET repos/o/r/issues/7": null, "GET repos/o/r/issues/7/comments": [], "PATCH repos/o/r/issues/7": {} });
  await assert.rejects(closeDeliveredIssue(rest, "o/r", 7, ["u"], null, "classifier"), DeliveredIssueUnreadableError);
  assert.ok(!calls.some((c) => c.startsWith("POST") || c.startsWith("PATCH")));
});

test("close: a LATER delivery (issue reopened, new PR) still records its own evidence", async () => {
  const old = deliveredIssueCloseBody(["https://github.com/o/r/pull/9"], null, "classifier");
  const { rest, calls } = fakeRest({ "GET repos/o/r/issues/7": { state: "open" }, "GET repos/o/r/issues/7/comments": [{ body: old }], "POST repos/o/r/issues/7/comments": { id: 2 }, "PATCH repos/o/r/issues/7": {} });
  await closeDeliveredIssue(rest, "o/r", 7, ["https://github.com/o/r/pull/12"], null, "classifier");
  assert.ok(calls.some((c) => c.startsWith("POST") && c.includes("pull/12")));
  assert.ok(old.includes(DELIVERED_ISSUE_CLOSE_MARKER));
});

test("check: an unreadable issue or PR response is retryable, never 'nothing to settle'", async () => {
  const nullIssue = fakeRest({ "GET repos/o/r/issues/7": null, "GET repos/o/r/pulls/9": { merged: true, state: "closed", merged_at: "2026-01-01T00:00:00Z" } });
  await assert.rejects(checkDeliveredIssue(nullIssue.rest, "o/r", 7, ["o/r#9"]), DeliveredIssueUnreadableError);
  const nullPr = fakeRest({ "GET repos/o/r/issues/7": { state: "open" }, "GET repos/o/r/pulls/9": null });
  await assert.rejects(checkDeliveredIssue(nullPr.rest, "o/r", 7, ["o/r#9"]), DeliveredIssueUnreadableError);
});

test("check: a contradictory merge read (merged:false + merged_at, merged:true while open) retries, never settles", async () => {
  for (const pull of [
    { merged: false, merged_at: "2026-01-01T00:00:00Z", state: "closed" },
    { merged: true, merged_at: "2026-01-01T00:00:00Z", state: "open" },
    { merged: true, merged_at: null, state: "closed" },
  ]) {
    const { rest } = fakeRest({ "GET repos/o/r/issues/7": { state: "open" }, "GET repos/o/r/pulls/9": pull });
    await assert.rejects(checkDeliveredIssue(rest, "o/r", 7, ["o/r#9"]), DeliveredIssueUnreadableError, JSON.stringify(pull));
  }
});

test("close/remaining: an unreadable comments page throws instead of posting a possible duplicate", async () => {
  const { rest, calls } = fakeRest({ "GET repos/o/r/issues/7": { state: "open" }, "GET repos/o/r/issues/7/comments": null });
  await assert.rejects(closeDeliveredIssue(rest, "o/r", 7, ["u"], null, "classifier"), /unreadable/);
  await assert.rejects(noteRemainingScope(rest, "o/r", 7, ["u"], "docs"), /unreadable/);
  assert.ok(!calls.some((c) => c.startsWith("POST")));
});

test("settle question: read by settlement instance, never a successor's newer escalation", () => {
  const rows = [
    { id: 1, job_key: settleEscalationJobKey("900", "j1"), question: "mine" },
    { id: 2, job_key: "j-successor", question: "successor's question" },
    { id: 3, job_key: settleEscalationJobKey("901", "j2"), question: "other settle" },
  ];
  assert.equal(settleEscalationQuestion(rows, "900"), "mine");
  assert.equal(settleEscalationQuestion(rows, "902"), null);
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

test("#1527 review: a pending post-merge settle counts as a live owner of the gate target (case-insensitive)", () => {
  assert.equal(gateTargetSettlePending("O/R#7", ["o/r#7"]), true);
  assert.equal(gateTargetSettlePending("o/r#7", ["o/r#8"]), false);
  assert.equal(gateTargetSettlePending("o/r#7", []), false);
});

test("gate wording: a target with no live run is unsatisfiable until someone acts", () => {
  const note = readinessTargetNote({ handle: "o/r#7", liveRun: false });
  assert.match(note ?? "", /o\/r#7 has no live run of its own, so unless a run on one of its sub-issues closes it this gate is unsatisfiable until someone acts/);
  assert.equal(readinessTargetNote({ handle: "o/r#7", liveRun: true }), null);
});

test("gate wording: links the target run's open issue-open-after-delivery escalation", () => {
  const note = readinessTargetNote({ handle: "o/r#7", liveRun: false, openEscalation: { userTaskKey: "555" } });
  assert.match(note ?? "", /still open after its run delivered.*task 555/);
  assert.equal(withReadinessTargetNotes("base", [null]), "base");
  assert.equal(withReadinessTargetNotes("base", ["a", null, "b"]), "base\n\na\n\nb");
});

test("gate wording: a readiness-gate escalation links the target's open issue-open-after-delivery task URL", () => {
  const [handle] = gateTargetsFromProbeVar({ value: JSON.stringify({ kind: "issue", target: "o/r#7" }) }).map((t) => t.handle);
  const ref = deliveredIssueEscalationRef("555", "https://example.com/");
  assert.equal(ref.url, "https://example.com/app/pages/tasks");
  const q = withReadinessTargetNotes("Readiness gate timed out.", [readinessTargetNote({ handle: handle ?? "", liveRun: true, openEscalation: ref })]);
  assert.ok(q.includes("task 555 (https://example.com/app/pages/tasks)"), q);
});

test("gate wording: a delivery-graph wait escalation links the target's open issue-open-after-delivery task URL", () => {
  const [handle] = gateTargetsFromProbeTargetVar({ value: JSON.stringify("https://github.com/o/r/issues/7") }).map((t) => t.handle);
  const ref = deliveredIssueEscalationRef("777", "https://example.com");
  const q = withReadinessTargetNotes("Delivery wait timed out.", [readinessTargetNote({ handle: handle ?? "", liveRun: false, openEscalation: ref })]);
  assert.ok(q.includes("Target o/r#7 is still open") && q.includes("task 777 (https://example.com/app/pages/tasks)"), q);
});

test("gate targets: the task's OWN scoped probe — legacy issue-state command and native issue probes", () => {
  assert.deepEqual(gateTargetsFromProbeVar({ value: JSON.stringify({ kind: "command", target: issueStateCommand("o/r", 7) }) }), [{ handle: "o/r#7", confirmedIssue: false }]);
  assert.deepEqual(gateTargetsFromProbeVar({ value: JSON.stringify({ kind: "issue", target: "o/r#7" }) }), [{ handle: "o/r#7", confirmedIssue: true }]);
  assert.deepEqual(gateTargetsFromProbeVar({ value: JSON.stringify({ kind: "issue", target: "https://github.com/o/r/issues/7" }) }), [{ handle: "o/r#7", confirmedIssue: true }]);
  assert.deepEqual(gateTargetsFromProbeVar({ value: JSON.stringify({ kind: "http", target: "https://example.com" }) }), []);
  assert.deepEqual(gateTargetsFromProbeVar({ value: "nope" }), []);
  assert.deepEqual(gateTargetsFromProbeVar({ value: "{}", isTruncated: true }), []);
  assert.deepEqual(gateTargetsFromProbeVar(undefined), []);
  assert.equal(gateTargetHandle({ kind: "issue", target: "https://github.com/o/r/pull/7" }), null, "a PR URL is not an issue target");
  assert.equal(gateTargetHandle({ kind: "epic", target: "o/r#5" }), "o/r#5", "an epic probe can wait on issue closure");
  assert.equal(gateTargetHandle({ kind: "issue", target: "tok:s3cr3t@x/r#5" }), null, "a credential-bearing ref fails closed");
  assert.deepEqual(gateTargetsFromProbeVar({ value: JSON.stringify({ kind: "issue", target: "tok:s3cr3t@x/r#5" }) }), []);
});

test("gate targets: a delivery-graph wait's structured probeTarget, not its prompt prose", () => {
  assert.deepEqual(gateTargetsFromProbeTargetVar({ value: JSON.stringify("o/r#7") }), [{ handle: "o/r#7", confirmedIssue: false }]);
  assert.deepEqual(gateTargetsFromProbeTargetVar({ value: JSON.stringify("https://github.com/o/r/issues/7") }), [{ handle: "o/r#7", confirmedIssue: true }]);
  assert.deepEqual(gateTargetsFromProbeTargetVar({ value: JSON.stringify(issueStateCommand("o/r", 7)) }), [{ handle: "o/r#7", confirmedIssue: false }]);
  assert.deepEqual(gateTargetsFromProbeTargetVar({ value: JSON.stringify("https://example.com/x") }), []);
  assert.deepEqual(gateTargetsFromProbeTargetVar({ value: "null" }), []);
});

test("close: the settlement marker is found past the first 100 comments (paginated, no duplicate post)", async () => {
  const calls: string[] = [];
  const rest: Rest = async (method, path) => {
    calls.push(`${method} ${path}`);
    if (method !== "GET") return {};
    if (path === "repos/o/r/issues/7") return { state: "open" };
    const page = Number(new URL(`https://x/${path}`).searchParams.get("page"));
    if (page === 1) return Array.from({ length: 100 }, () => ({ body: "noise" }));
    return [{ body: deliveredIssueCloseBody(["u"], null, "classifier") }];
  };
  await closeDeliveredIssue(rest, "o/r", 7, ["u"], null, "classifier");
  assert.ok(!calls.some((c) => c.startsWith("POST")), "marker on page 2 → no duplicate comment");
  assert.ok(calls.some((c) => c.includes("page=2")));
});

const passDeps = (over: Partial<Parameters<typeof pollDeliveredIssueSettle>[0]>, log: string[]) => ({
  listMerged: async () => [],
  claim: async (r: MergedRunRow, t: string) => (log.push(`claim ${r.feature_key} ${t}`), true),
  adopt: async () => null,
  start: async () => "900",
  install: async (r: MergedRunRow, t: string, k: string) => void log.push(`install ${r.feature_key} ${t} ${k}`),
  newToken: () => "tok",
  agentSlaTimeout: "PT1H",
  ...over,
});

test("poll pass: starts one settle instance per unstarted merged run, and un-claims when nothing was created", async () => {
  const rows: MergedRunRow[] = [
    { feature_key: "o/r#1", repo: "o/r", issue_number: 1, pr_key: "o/r#11", process_key: "p1" },
    { feature_key: "o/r#3", repo: "o/r", issue_number: 3, pr_key: null, process_key: "p3" },
    { feature_key: "o/r#4", repo: "o/r", issue_number: 4, pr_key: "o/r#14", process_key: "p4" },
  ];
  const log: string[] = [];
  const started = await pollDeliveredIssueSettle(
    passDeps(
      {
        listMerged: async () => rows,
        start: async (v) => {
          if (v.featureKey === "o/r#4") throw new Error("engine down");
          assert.equal(v.issue, "o/r#1");
          assert.equal(v.prKey, "o/r#11");
          assert.equal(v.runProcessKey, "p1", "the originating incarnation rides into the settle");
          assert.equal(v.settleClaim, "tok", "the claim token rides in so an interrupted start can be adopted");
          return "900";
        },
      },
      log,
    ),
  );
  assert.deepEqual(started, ["o/r#1"]);
  assert.deepEqual(log, ["claim o/r#1 tok", "install o/r#1 tok 900", "claim o/r#4 tok"], "a rejected start keeps its claim (stale recovery adopts any instance it created)");
});

test("poll pass: a failed install after a successful start KEEPS the claim (no duplicate settlement)", async () => {
  const log: string[] = [];
  await pollDeliveredIssueSettle(
    passDeps(
      {
        listMerged: async () => [{ feature_key: "o/r#1", repo: "o/r", issue_number: 1, pr_key: "o/r#11", process_key: "p1" }],
        install: async () => {
          throw new Error("db busy");
        },
      },
      log,
    ),
  );
  assert.deepEqual(log, ["claim o/r#1 tok"], "never released once the instance exists");
});

test("poll pass: a stale claim adopts the instance its token created, else re-claims, else waits when unknown", async () => {
  const stale = { feature_key: "o/r#1", repo: "o/r", issue_number: 1, pr_key: "o/r#11", process_key: "p1", stale_claim: "starting:old" };
  let log: string[] = [];
  let starts = 0;
  await pollDeliveredIssueSettle(passDeps({ listMerged: async () => [stale], adopt: async (t) => (t === "old" ? "777" : null), start: async () => (starts++, "1") }, log));
  assert.deepEqual(log, ["install o/r#1 old 777"]);
  assert.equal(starts, 0, "adopted, never re-created");
  log = [];
  await pollDeliveredIssueSettle(passDeps({ listMerged: async () => [stale], adopt: async () => null }, log));
  assert.deepEqual(log, ["claim o/r#1 tok", "install o/r#1 tok 900"], "no instance → re-claim and start");
  log = [];
  await pollDeliveredIssueSettle(passDeps({ listMerged: async () => [stale], adopt: async () => undefined, start: async () => (starts++, "1") }, log));
  assert.deepEqual(log, []);
  assert.equal(starts, 0, "an unknown engine answer never re-creates");
});

test("poll pass: a lost claim CAS never starts an instance", async () => {
  let starts = 0;
  await pollDeliveredIssueSettle(
    passDeps(
      {
        listMerged: async () => [{ feature_key: "o/r#1", repo: "o/r", issue_number: 1, pr_key: "o/r#11", process_key: "p1" }],
        claim: async () => false,
        start: async () => (starts++, "1"),
      },
      [],
    ),
  );
  assert.equal(starts, 0);
});

test("#1527 a stale candidate never re-creates a claim after retractFalseMerge moved the run off merged", async () => {
  const { readdirSync } = await import("node:fs");
  const { memDataFor } = await import("../test/worldDb.ts");
  const files = readdirSync(new URL("../db/migrations/", import.meta.url))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const { data, db } = memDataFor(files);
  db.prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'main', 'merged', 'p1', 'o/r#9', 't', 't')`).run();
  const [candidate] = await listUnsettledMergedRuns(data);
  // The false landing is retracted between the candidate read and the claim.
  db.prepare(`UPDATE feature_runs SET status = 'converging' WHERE feature_key = 'o/r#1'`).run();
  assert.equal(await claimIssueSettle(data, candidate, "t1"), false, "no claim from a stale candidate");
  // A different incarnation or PR is refused too, even while merged.
  db.prepare(`UPDATE feature_runs SET status = 'merged' WHERE feature_key = 'o/r#1'`).run();
  assert.equal(await claimIssueSettle(data, { ...candidate, process_key: "p0" }, "t2"), false, "stale incarnation");
  assert.equal(await claimIssueSettle(data, { ...candidate, pr_key: "o/r#8" }, "t3"), false, "stale PR");
  assert.equal(await claimIssueSettle(data, candidate, "t4"), true, "the genuine merge still claims");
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
  assert.equal(await claimIssueSettle(data, run, "t1"), true);
  assert.equal(await claimIssueSettle(data, run, "t2"), false, "a second pass never double-claims");
  assert.deepEqual(await listUnsettledMergedRuns(data), []);
  assert.deepEqual([...(await issueSettleSubjects(data))], [], "a bare claim is not a subject link");
  // An interrupted start: once the claim is stale it is listed again for recovery.
  const later = Date.now() + ISSUE_SETTLE_STALE_MS + 60_000;
  const [staleRun] = await listUnsettledMergedRuns(data, later);
  assert.equal(staleRun?.stale_claim, "starting:t1");
  assert.equal(await claimIssueSettle(data, staleRun, "t3"), true, "a stale claim is taken over by CAS");
  assert.equal(await claimIssueSettle(data, staleRun, "t4"), false, "only one pass wins the takeover");
  await installIssueSettle(data, run, "t1", "800");
  assert.deepEqual([...(await issueSettleSubjects(data))], [], "a superseded claim token cannot install");
  await installIssueSettle(data, run, "t3", "900");
  assert.deepEqual([...(await issueSettleSubjects(data))], [["900", "o/r#1"]]);
  assert.deepEqual(await listUnsettledMergedRuns(data, later), [], "an installed key is never stale");
  // Review (#1527): a FINISHED settle instance is no longer a subject (no per-poll scan), but its row stays
  // as the once-only ledger — the incarnation is never re-listed.
  await markIssueSettleDone(data, "900");
  assert.deepEqual([...(await issueSettleSubjects(data))], [], "a finished settle instance is not scanned");
  assert.deepEqual(await listUnsettledMergedRuns(data, later), [], "a finished settle is never re-claimed");
  db.prepare(`UPDATE feature_issue_settles SET settled_at = NULL WHERE settle_key = '900'`).run();
  // Ownership is fenced on the ledger row naming THIS settle instance (review: a retraction releases the
  // row and a later genuine merge re-claims it for a new instance — the superseded one must bow out).
  assert.equal(await settleRunStillOwns(data, "o/r#1", "p1", "900"), true);
  assert.equal(await settleRunStillOwns(data, "o/r#1", "p1", "800"), false, "a superseded settle instance no longer owns");
  // A replacement's pending claim window: the old instance must not pass on someone else's claim.
  db.prepare(`UPDATE feature_issue_settles SET settle_key = 'starting:tnew' WHERE feature_key = 'o/r#1'`).run();
  assert.equal(await settleRunStillOwns(data, "o/r#1", "p1", "900", "t3"), false, "a replacement's pending claim does not fence in the superseded instance");
  assert.equal(await settleRunStillOwns(data, "o/r#1", "p1", "901", "tnew"), true, "the claim's own instance owns during its start window");
  assert.equal(await settleRunStillOwns(data, "o/r#1", "p1", "901"), false, "no claim token: a pending claim never proves ownership");
  db.prepare(`DELETE FROM feature_issue_settles WHERE feature_key = 'o/r#1'`).run();
  assert.equal(await settleRunStillOwns(data, "o/r#1", "p1", "900"), false, "a released row retires the instance");
  assert.equal(await settleRunStillOwns(data, "o/r#1", "p1"), true, "a legacy caller without an instance key keeps the run fence only");
  // Review (#1527): a case-variant sibling run of the same issue that is live (or of unknown liveness) owns
  // the remaining scope, so the stale incarnation's delayed classifier must not settle; dead siblings don't block.
  for (const [status, owns] of [["running", false], ["waiting_review", false], ["mystery", false], ["failed", true], ["cancelled", true], ["abandoned", true], ["merged", true], ["converged", true], ["blocked", true], ["skipped", true]] as const) {
    db.prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, created_at, updated_at) VALUES ('O/R#1', 'O/R', 1, 'u', 'main', ?, 'p9', 't', 't')`).run(status);
    assert.equal(await settleRunStillOwns(data, "o/r#1", "p1"), owns, `sibling ${status}`);
    db.prepare(`DELETE FROM feature_runs WHERE feature_key = 'O/R#1'`).run();
  }
  // Review (#1527): an epic admitted for the same issue (any case variant) owns the remaining scope while it
  // is not terminal — startPlan never touches the merged feature row, so the feature fence alone misses it.
  for (const [status, owns] of [["planning", false], ["dispatched", false], ["done", true], ["failed", true], ["abandoned", true]] as const) {
    db.prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, base_branch, status, created_at, updated_at) VALUES ('O/R#1', 'O/R', 1, 'u', 'main', ?, 't', 't')`).run(status);
    assert.equal(await settleRunStillOwns(data, "o/r#1", "p1"), owns, `plan ${status}`);
    db.prepare(`DELETE FROM plans WHERE plan_key = 'O/R#1'`).run();
  }
  // Review (#1527): a `done` plan whose slice PRs are still in flight (canonical delivery = converging) still
  // delivers the issue — the fence reads the plan_read_model delivery signal, not the status alone.
  db.prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, base_branch, status, created_at, updated_at) VALUES ('O/R#1', 'O/R', 1, 'u', 'main', 'done', 't', 't')`).run();
  db.prepare(`INSERT INTO plan_tasks (plan_key, task_index, task_id, title, status, pr_key, created_at, updated_at) VALUES ('O/R#1', 0, 't0', 'x', 'opened', 'O/R#55', 't', 't')`).run();
  assert.equal(await settleRunStillOwns(data, "o/r#1", "p1"), false, "a done plan with a slice PR in flight owns the issue");
  db.prepare(`DELETE FROM plan_tasks WHERE plan_key = 'O/R#1'`).run();
  // Review (#1527): a `done` plan whose slices merged still delivers through a JOINED follow-up run that is live.
  db.prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, created_at, updated_at) VALUES ('o/r#77', 'o/r', 77, 'u', 'main', 'running', 'p77', 't', 't')`).run();
  db.prepare(`INSERT INTO epic_member_runs (feature_key, epic_key, joined_at) VALUES ('o/r#77', 'O/R#1', 't')`).run();
  assert.equal(await settleRunStillOwns(data, "o/r#1", "p1"), false, "a done plan with a live joined follow-up owns the issue");
  db.prepare(`DELETE FROM epic_member_runs`).run();
  db.prepare(`DELETE FROM feature_runs WHERE feature_key = 'o/r#77'`).run();
  db.prepare(`DELETE FROM plans WHERE plan_key = 'O/R#1'`).run();
  // A re-dispatched incarnation (new process_key) that merges again earns its own settle.
  db.prepare(`UPDATE feature_runs SET process_key = 'p1b' WHERE feature_key = 'o/r#1'`).run();
  assert.deepEqual(
    (await listUnsettledMergedRuns(data)).map((r) => r.process_key),
    ["p1b"],
  );
});

test("a settle instance records its own key over its claim, so a failed install cannot leave a completed instance unrecoverable (#1527 review)", async () => {
  const { readdirSync } = await import("node:fs");
  const { memDataFor } = await import("../test/worldDb.ts");
  const files = readdirSync(new URL("../db/migrations/", import.meta.url))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const { data, db } = memDataFor(files);
  db.prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'main', 'merged', 'p1', 'o/r#9', 't', 't')`).run();
  const [run] = await listUnsettledMergedRuns(data);
  assert.equal(await claimIssueSettle(data, run, "t1"), true);
  // start succeeded, install failed: the instance's first step records it before it can complete.
  await recordIssueSettleInstance(data, "o/r#1", "p1", "t1", "700");
  assert.deepEqual([...(await issueSettleSubjects(data))], [["700", "o/r#1"]]);
  const later = Date.now() + ISSUE_SETTLE_STALE_MS + 60_000;
  assert.deepEqual(await listUnsettledMergedRuns(data, later), [], "the recorded instance is never re-settled");
  await recordIssueSettleInstance(data, "o/r#1", "p1", "t1", "701");
  assert.deepEqual([...(await issueSettleSubjects(data))], [["700", "o/r#1"]], "idempotent: a re-run never overwrites");
  await recordIssueSettleInstance(data, "o/r#1", "p1", "", "702");
  assert.deepEqual([...(await issueSettleSubjects(data))], [["700", "o/r#1"]], "no claim token: no-op");
});

test("settleScopeRepos scopes the classifier to the issue repo AND a cross-repo delivered PR (#1511)", () => {
  assert.deepEqual(settleScopeRepos("owner/repo", "owner/code#101"), ["owner/repo", "owner/code"]);
  assert.deepEqual(settleScopeRepos("owner/repo", "Owner/Repo#9"), ["owner/repo"]);
  assert.deepEqual(settleScopeRepos("owner/repo", null), ["owner/repo"]);
  assert.equal(SETTLE_SCOPE_REPOS_VAR, "io.nanobpm.agentTask.task.repos");
});

test("resolveSettleTarget: the target comes from the ledger row naming THIS instance, never from agent-writable variables", async () => {
  const { readdirSync } = await import("node:fs");
  const { memDataFor } = await import("../test/worldDb.ts");
  const files = readdirSync(new URL("../db/migrations/", import.meta.url))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const { data, db } = memDataFor(files);
  db.prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'main', 'merged', 'p1', 'o/code#9', 't', 't')`).run();
  db.prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at) VALUES ('o/r#2', 'o/r', 2, 'u', 'main', 'merged', 'p2', 'o/r#10', 't', 't')`).run();
  const [run] = await listUnsettledMergedRuns(data);
  assert.equal(await claimIssueSettle(data, run, "t1"), true);
  assert.deepEqual(await resolveSettleTarget(data, "900", "t1"), { featureKey: "o/r#1", runProcessKey: "p1", repo: "o/r", issueNumber: 1, deliveredPrs: "https://github.com/o/code/pull/9" }, "start window: the instance's own claim");
  await installIssueSettle(data, run, "t1", "900");
  assert.equal((await resolveSettleTarget(data, "900"))?.issueNumber, 1);
  // A classifier completion that rewrote featureKey/guardIssue to "o/r#2" cannot redirect: the instance key does not name that row.
  assert.equal(await resolveSettleTarget(data, "777"), null, "an instance no ledger row names resolves to nothing (fail closed)");
  assert.equal(await resolveSettleTarget(data, "", ""), null);
  assert.equal(await resolveSettleTarget(data, "777", "t-forged"), null, "a forged claim token matches nothing");
});

test("#1527 review: a superseded settle resolves its ORIGINAL delivered PR from the claim snapshot, not the successor's pr_key", async () => {
  const { readdirSync } = await import("node:fs");
  const { memDataFor } = await import("../test/worldDb.ts");
  const { data, db } = memDataFor(readdirSync(new URL("../db/migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort());
  db.prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'main', 'merged', 'p1', 'o/r#9', 't', 't')`).run();
  const [run] = await listUnsettledMergedRuns(data);
  assert.equal(await claimIssueSettle(data, run, "t1"), true);
  await installIssueSettle(data, run, "t1", "900");
  // startFeature redispatches the issue: the run row now names the successor's open PR.
  db.prepare(`UPDATE feature_runs SET status = 'running', process_key = 'p2', pr_key = 'o/r#55' WHERE feature_key = 'o/r#1'`).run();
  assert.equal((await resolveSettleTarget(data, "900"))?.deliveredPrs, "https://github.com/o/r/pull/9");
});

test("#1527 review: a terminated case-variant sibling (base status running, derived abandoned) does not suppress settlement", async () => {
  const { readdirSync } = await import("node:fs");
  const { memDataFor } = await import("../test/worldDb.ts");
  const { data, db } = memDataFor(readdirSync(new URL("../db/migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort());
  db.prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'main', 'merged', 'p1', 'o/r#9', 't', 't')`).run();
  db.prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at) VALUES ('O/R#1', 'O/R', 1, 'u', 'main', 'running', 'p0', NULL, 't', 't')`).run();
  db.exec(`DROP VIEW IF EXISTS feature_runs__tracking`);
  db.exec(`CREATE VIEW feature_runs__tracking AS SELECT *, CASE WHEN process_key = 'p0' THEN 'abandoned' ELSE status END AS derived_status FROM feature_runs`);
  assert.equal(await settleRunStillOwns(data, "o/r#1", "p1"), true, "the terminated sibling is dead by its tracking status");
  db.exec(`DROP VIEW feature_runs__tracking`);
  db.exec(`CREATE VIEW feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  assert.equal(await settleRunStillOwns(data, "o/r#1", "p1"), false, "a genuinely live sibling still owns the scope");
});

test("#1527 review: a settle instance retired by a false-merge retraction is recognised (its delayed job ends quietly)", async () => {
  const { readdirSync } = await import("node:fs");
  const { memDataFor } = await import("../test/worldDb.ts");
  const { data, db } = memDataFor(readdirSync(new URL("../db/migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort());
  db.prepare(`INSERT INTO feature_issue_settle_retirements (settle_key, feature_key, retired_at) VALUES ('900', 'o/r#1', 't'), ('starting:t1', 'o/r#1', 't')`).run();
  assert.equal(await isRetiredSettle(data, "900"), true);
  assert.equal(await isRetiredSettle(data, "901", "t1"), true, "a retired claim");
  assert.equal(await isRetiredSettle(data, "777"), false, "unexpected missing state is NOT retired (still fails loudly)");
  assert.equal(await isRetiredSettle(data, ""), false);
});

test("gateTargetLive: a failed or unknown ownership lookup reads as live, never a confirmed-dead verdict", async () => {
  const errs: unknown[] = [];
  assert.equal(await gateTargetLive("o/r#7", [], async () => { throw new Error("boom"); }, (e) => errs.push(e)), true);
  assert.equal(errs.length, 1);
  assert.equal(await gateTargetLive("o/r#7", [], async () => null), true);
  assert.equal(await gateTargetLive("o/r#7", [], async () => true), true);
  assert.equal(await gateTargetLive("o/r#7", [], async () => false), false);
  assert.equal(await gateTargetLive("O/R#7", ["o/r#7"], async () => { throw new Error("unreached"); }), true);
});

test("gateTargetOwner: an ambiguous (maybe-PR) target is never judged by issue ownership unless tracked as an issue", async () => {
  const readers = (rows: { pr?: boolean; run?: { derived_status: string; process_key?: string | null } }) => ({
    plan: async () => null,
    run: async () => rows.run ?? null,
    pr: async () => (rows.pr ? { derived_status: "converging", process_key: "1" } : null),
    planActive: ["running"],
    runActive: ["running"],
    prActive: ["converging"],
  });
  const ambiguous = { handle: "o/r#7", confirmedIssue: false };
  // A command probe / shorthand naming a tracked PR: unknown, so no "unsatisfiable" issue advice.
  assert.equal(await gateTargetOwner(ambiguous, readers({ pr: true })), null);
  // Not tracked at all (e.g. an external PR): unknown.
  assert.equal(await gateTargetOwner(ambiguous, readers({})), null);
  // Tracked as an issue run that ended: confirmed not live.
  assert.equal(await gateTargetOwner(ambiguous, readers({ run: { derived_status: "abandoned", process_key: "1" } })), false);
  // A native issue probe is an issue: no run means no live owner.
  assert.equal(await gateTargetOwner({ handle: "o/r#7", confirmedIssue: true }, readers({})), false);
  // End to end: an ambiguous PR target yields no unsatisfiable note.
  const live = await gateTargetLive("o/r#7", [], () => gateTargetOwner(ambiguous, readers({ pr: true })));
  assert.equal(readinessTargetNote({ handle: "o/r#7", liveRun: live }), null);
});

test("gate targets: a repeated handle keeps its strongest (confirmed-issue) classification", () => {
  const v = JSON.stringify([{ kind: "command", target: issueStateCommand("o/r", 7) }, { kind: "issue", target: "o/r#7" }]);
  assert.deepEqual(gateTargetsFromProbeVar({ value: v }), [{ handle: "o/r#7", confirmedIssue: true }]);
});

test("#1527 review: settle-ledger writes queue behind the shared serialTx queue (never join another handler's open transaction)", async () => {
  const { readdirSync } = await import("node:fs");
  const { memDataFor } = await import("../test/worldDb.ts");
  const { serialSection } = await import("./serialTx.ts");
  const files = readdirSync(new URL("../db/migrations/", import.meta.url))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const { data, db } = memDataFor(files);
  db.prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'main', 'merged', 'p1', 'o/r#9', 't', 't')`).run();
  const [run] = await listUnsettledMergedRuns(data);
  const rows = () => db.prepare(`SELECT settle_key, settled_at FROM feature_issue_settles`).all();
  // Each write must wait while another holder owns the queue (e.g. a suspended transaction).
  for (const [name, write, expected] of [
    ["claim", () => claimIssueSettle(data, run, "t1"), [{ settle_key: "starting:t1", settled_at: null }]],
    ["install", () => installIssueSettle(data, run, "t1", "900"), [{ settle_key: "900", settled_at: null }]],
    ["markDone", () => markIssueSettleDone(data, "900", "2026-01-01T00:00:00Z"), [{ settle_key: "900", settled_at: "2026-01-01T00:00:00Z" }]],
  ] as const) {
    const before = JSON.stringify(rows());
    let release!: () => void;
    const held = serialSection(() => new Promise<void>((r) => (release = r)));
    const pending = write();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(JSON.stringify(rows()), before, `${name} wrote while the queue was held`);
    release();
    await held;
    await pending;
    assert.deepEqual(rows().map((r) => ({ ...r })), expected, name);
  }
});

test("#1527 review: the settle lookup and ownership check queue behind the shared serialTx queue", async () => {
  const { readdirSync } = await import("node:fs");
  const { memDataFor } = await import("../test/worldDb.ts");
  const { serialSection } = await import("./serialTx.ts");
  const { lookupSettleTarget, settleRunStillOwnsQueued } = await import("./deliveredIssue.ts");
  const files = readdirSync(new URL("../db/migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort();
  const { data, db } = memDataFor(files);
  db.prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'main', 'merged', 'p1', 'o/r#9', 't', 't')`).run();
  db.prepare(`INSERT INTO feature_issue_settles (feature_key, run_process_key, settle_key, created_at, repo, issue_number, pr_key) VALUES ('o/r#1', 'p1', '900', 't', 'o/r', 1, 'o/r#9')`).run();
  for (const [name, read] of [
    ["lookup", () => lookupSettleTarget(data, "900")],
    ["ownership", () => settleRunStillOwnsQueued(data, "o/r#1", "p1", "900")],
  ] as const) {
    let release!: () => void;
    const held = serialSection(() => new Promise<void>((r) => (release = r)));
    // While the queue is held (another handler's open transaction), the row is released uncommitted…
    db.prepare(`DELETE FROM feature_issue_settles`).run();
    const pending = read();
    await new Promise((r) => setTimeout(r, 20));
    // …and rolled back before the holder lets go: the queued read must see the restored row.
    db.prepare(`INSERT INTO feature_issue_settles (feature_key, run_process_key, settle_key, created_at, repo, issue_number, pr_key) VALUES ('o/r#1', 'p1', '900', 't', 'o/r', 1, 'o/r#9')`).run();
    release();
    await held;
    const got = await pending;
    if (name === "lookup") assert.equal((got as { target: unknown }).target !== null, true, name);
    else assert.equal(got, true, name);
  }
});

test("#1527 review: delivery freshness is read from the delivered PR's repository (cross-repo delivery)", async () => {
  const rest: Rest = async (_m, path) => {
    const p = path.split("?")[0];
    if (p === "repos/o/tracker/issues/7/timeline") return [{ event: "reopened", created_at: "2026-01-01T00:00:00Z" }];
    if (p === "repos/o/code/pulls/101") return { merged: true, state: "closed", merged_at: "2026-02-01T00:00:00Z", base: { repo: { full_name: "o/code" } } };
    return [];
  };
  assert.equal(await deliveryPredatesReopen(rest, "o/tracker", 7, ["https://github.com/o/code/pull/101"]), false);
});

test("#1748: the gate note never promises that closing alone releases a gate requiring a merged closing PR", () => {
  for (const note of [readinessTargetNote({ handle: "o/r#7", liveRun: false }), readinessTargetNote({ handle: "o/r#7", liveRun: false, openEscalation: { userTaskKey: "555" } })]) {
    assert.ok(note && !/to release this gate/.test(note), note ?? "");
    assert.match(note ?? "", /a gate that requires a merged closing PR stays blocked until one is linked/);
  }
});

test("#1748: a desugared blockedOn PR dependency is never labelled an unsatisfiable issue gate", async () => {
  // `featureReadiness` desugars a `blockedOn` PR handle through `issueStateCommand`: the `/issues/<n>`
  // path alone cannot tell it from an issue, so the target stays unconfirmed.
  const [target] = gateTargetsFromProbeVar({ value: JSON.stringify({ kind: "command", target: issueStateCommand("o/r", 9) }) });
  assert.deepEqual(target, { handle: "o/r#9", confirmedIssue: false });
  const readers = {
    plan: async () => null,
    run: async () => null,
    pr: async () => ({ derived_status: "converging", process_key: "1" }),
    planActive: ["running"],
    runActive: ["running"],
    prActive: ["converging"],
  };
  if (!target) throw new Error("no target");
  const live = await gateTargetLive(target.handle, [], () => gateTargetOwner(target, readers));
  assert.equal(readinessTargetNote({ handle: target.handle, liveRun: live }), null);
});

test("#1748: a converged (auto-merge off) or raise-only run whose PR merges later is promoted and then settled (real migrations)", async () => {
  const { readdirSync } = await import("node:fs");
  const { memDataFor } = await import("../test/worldDb.ts");
  const { promoteLateMergedFeatureRuns, resetLateMergeThrottle, LATE_MERGE_RECHECK_MS } = await import("./deliveryPasses.ts");
  resetLateMergeThrottle();
  const files = readdirSync(new URL("../db/migrations/", import.meta.url))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const { data, db } = memDataFor(files);
  const now = Date.parse("2026-12-01T00:00:00Z");
  const recent = new Date(now - 60_000).toISOString();
  const ins = (k: string, status: string, pr: string, converge: number, completed: string | null, updated = recent) =>
    db
      .prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, converge, engine_completed_at, created_at, updated_at) VALUES (?, 'o/r', 1, 'u', 'main', ?, ?, ?, ?, ?, 't', ?)`)
      .run(k, status, `p-${k}`, pr, converge, completed, updated);
  ins("o/r#1", "converged", "o/r#11", 1, recent); // auto-merge off; a human merged it later
  ins("o/r#2", "opened", "o/r#12", 0, recent); // raise-only; merged later
  ins("o/r#3", "opened", "o/r#13", 1, null); // mid-handoff: edge (3)'s, never promoted here
  ins("o/r#4", "converged", "o/r#14", 1, recent); // not merged
  ins("o/r#5", "opened", "o/r#15", 0, null); // raise-only instance still running
  ins("o/r#6", "converged", "o/r#16", 1, recent, new Date(now - 40 * 86_400_000).toISOString()); // historical
  const merged = new Set(["o/r#11", "o/r#12", "o/r#13", "o/r#15", "o/r#16"]);
  const asked: string[] = [];
  const isMerged = async (k: string) => {
    asked.push(k);
    return merged.has(k);
  };
  assert.deepEqual(await listUnsettledMergedRuns(data), [], "nothing reaches settlement before the promotion");
  assert.deepEqual((await promoteLateMergedFeatureRuns(data, isMerged, now)).sort(), ["o/r#1", "o/r#2"]);
  assert.deepEqual(asked.sort(), ["o/r#11", "o/r#12", "o/r#14"]);
  assert.deepEqual(
    (await listUnsettledMergedRuns(data)).map((r) => r.feature_key).sort(),
    ["o/r#1", "o/r#2"],
    "the promoted runs now start the once-per-incarnation settlement",
  );
  // The unmerged one is re-read only after the throttle window.
  asked.length = 0;
  await promoteLateMergedFeatureRuns(data, isMerged, now + 1000);
  assert.deepEqual(asked, []);
  await promoteLateMergedFeatureRuns(data, isMerged, now + LATE_MERGE_RECHECK_MS + 1);
  assert.deepEqual(asked, ["o/r#14"]);
  // An unknown verdict never promotes.
  resetLateMergeThrottle();
  assert.deepEqual(await promoteLateMergedFeatureRuns(data, async () => null, now), []);
  // Per-pass probe budget: throttled rows are skipped without consuming it, so later rows progress.
  ins("o/r#7", "converged", "o/r#17", 1, recent); // a second unmerged candidate
  resetLateMergeThrottle();
  asked.length = 0;
  await promoteLateMergedFeatureRuns(data, isMerged, now, 1);
  assert.equal(asked.length, 1, "the budget bounds GitHub reads per pass");
  await promoteLateMergedFeatureRuns(data, isMerged, now + 1, 1);
  assert.equal(asked.length, 2, "a throttled row does not consume the next pass's budget");
  assert.notEqual(asked[0], asked[1]);
  // Fairness: once both are due again, the budget rotates — the least-recently-checked goes first, so
  // newer PRs never starve an older one (the newest-first order alone would re-pick asked[0] forever).
  const later = now + LATE_MERGE_RECHECK_MS + 10;
  await promoteLateMergedFeatureRuns(data, isMerged, later, 1);
  await promoteLateMergedFeatureRuns(data, isMerged, later + LATE_MERGE_RECHECK_MS + 10, 1);
  assert.deepEqual(asked.slice(2), [asked[0], asked[1]], "the budget rotates over least-recently-checked PRs");  // Runs sharing one PR (`pr_key` is non-unique) reuse ONE verdict per pass: one probe, one budget slot,
  // and every run of that merged PR is promoted.
  ins("o/r#8", "converged", "o/r#18", 1, recent);
  ins("o/r#9", "opened", "o/r#18", 0, recent);
  merged.add("o/r#18");
  resetLateMergeThrottle();
  asked.length = 0;
  const shared = await promoteLateMergedFeatureRuns(data, isMerged, now);
  assert.equal(asked.filter((k) => k === "o/r#18").length, 1, "a shared PR is probed once per pass");
  assert.deepEqual(shared.sort(), ["o/r#8", "o/r#9"]);
});

test("#1534 adopt: an interrupted start is found by its token even with >100 live settle instances (value-filtered, one engine read)", async () => {
  const others = Array.from({ length: 150 }, (_, i) => ({ variableKey: `v${i}`, name: "settleClaim", value: JSON.stringify(`other${i}`), scopeKey: `${i}`, processInstanceKey: `${i}`, isTruncated: false }));
  const mine = { variableKey: "vx", name: "settleClaim", value: JSON.stringify("tok-x"), scopeKey: "777", processInstanceKey: "777", isTruncated: false };
  const all = [...others, mine];
  const filters: unknown[] = [];
  const engine = {
    // Mirrors the engine: honours `name`/`value` selectors, returns at most one page of 100.
    searchVariables: async (f: { name?: string; value?: unknown } = {}) => {
      filters.push(f);
      return all.filter((r) => (f.name === undefined || r.name === f.name) && (f.value === undefined || r.value === f.value)).slice(0, 100);
    },
  };
  assert.equal(await adoptSettleInstance(engine, "tok-x"), "777");
  assert.equal(await adoptSettleInstance(engine, "tok-missing"), null, "a filtered empty answer proves absence");
  assert.equal(filters.length, 2, "one engine read per stale claim, independent of the number of settle instances");
});

test("#2111 ledgerFollowUpRefs reads only the delivered PRs' follow-ups, case-insensitively", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { ledgerFollowUpRefs } = await import("./deliveredIssue.ts");
  const mem = new DatabaseSync(":memory:");
  mem.exec("CREATE TABLE followups (pr_key TEXT, issue_ref TEXT); INSERT INTO followups VALUES ('O/R#9','o/r#20'),('o/r#10','o/r#21')");
  // biome-ignore lint/suspicious/noExplicitAny: test-only row reader.
  const db = { all: (sql: string, params: any[] = []): any[] => mem.prepare(sql).all(...params) };
  const refs = ledgerFollowUpRefs(db, ["https://github.com/o/r/pull/9"]);
  mem.close();
  if (refs.join() !== "o/r#20") throw new Error(`unexpected refs: ${refs.join()}`);
});
