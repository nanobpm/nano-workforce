// Issue #1359: the release gate over open `deferred-from-review` follow-ups, end to end on the testkit
// engine — approval mode blocks on a Release approval task listing them; notes mode records a
// "Known limitations" section instead; nothing merged since the last release clears the gate.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated } from "#test-boot";
import { DEFERRED_LABEL, type DeferredIssue, deferredFollowUpBody, type ReleaseGateGithub } from "./deferredFollowUp.ts";
import {
  collectReleaseGate,
  RELEASE_APPROVAL_ELEMENT,
  ReleaseGateInputError,
  isValidReleaseGateRepo,
  releaseApprovalQuestion,
  releaseGates,
  releaseGatesTracking,
  setReleaseGateGithubFactory,
  releaseApprovalRejection,
  releaseGateIssueNumbers,
  validateReleaseDecision,
} from "./releaseGate.ts";
import { userTaskKindLabel } from "./userTasks.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const REPO = "acme/widgets";
const HEAD = "68de21cabcdef0123456789abcdef0123456789a";

const issue = (n: number, pr: number): DeferredIssue => ({
  number: n,
  url: `https://github.com/${REPO}/issues/${n}`,
  title: `follow-up ${n}`,
  body: deferredFollowUpBody({ prUrl: `https://github.com/${REPO}/pull/${pr}`, head: HEAD, summary: "s", reason: "round cap" }),
  createdAt: "2026-12-01T00:00:00Z",
});

function stub(open: DeferredIssue[]): ReleaseGateGithub {
  return {
    listOpenDeferred: async () => open,
    latestRelease: async () => ({ tag: "v1.0.0" }),
    // PR 1 is not in the v1.0.0 tag, PR 2 is.
    prMerge: async (_repo, n) => (n === 1 || n === 2 ? { mergedAt: "2026-12-01T00:00:00Z", mergeCommitSha: `sha${n}` } : null),
    tagContains: async (_repo, tag, sha) => tag === "v1.0.0" && sha === "sha2",
  };
}

const apps: TestApp[] = [];
const dirs: string[] = [];
const restores: (() => void)[] = [];
after(async () => {
  for (const r of restores) r();
  for (const a of apps) await a.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function boot(open: DeferredIssue[]): Promise<TestApp> {
  const dir = mkdtempSync(join(tmpdir(), "nwf-release-gate-"));
  dirs.push(dir);
  const app = await bootPreMigrated(APP_ROOT, {
    env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}`, NANO_PR_GITHUB_TRANSPORT: "token", GITHUB_TOKEN: "" },
  });
  apps.push(app);
  restores.push(setReleaseGateGithubFactory(() => stub(open)));
  return app;
}

async function start(app: TestApp, mode?: string): Promise<{ gateKey: string; processInstanceKey: string }> {
  assert(app.api, "the app exposes its OpenAPI operations");
  const res = await app.api.call<{ gateKey: string; processInstanceKey: string; mode: string }>("startReleaseGate", { body: mode ? { repo: REPO, mode } : { repo: REPO } });
  assertEquals(res.status, 200, res.text);
  return res.body;
}

test("#1359 approval mode: a deferred follow-up merged since the last release blocks on a Release approval task", async () => {
  const app = await boot([issue(10, 1), issue(11, 2)]);
  const { gateKey } = await start(app);
  await app.settle();
  const row = await releaseGates(app.db).get(gateKey);
  assertEquals([row?.status, row?.item_count, row?.last_release_tag], ["awaiting_approval", 1, "v1.0.0"]);
  assert(row?.listing?.startsWith("#10 follow-up 10"));
  assert(row && releaseApprovalQuestion(row).includes("since v1.0.0"));
  assertEquals(userTaskKindLabel(RELEASE_APPROVAL_ELEMENT), "Release approval");
  // Both open follow-ups reach the Deferred view (it lists all open ones, not just gate items).
  const viewRows = app.db.source().db.all<{ issue_key: string }>("SELECT issue_key FROM deferred_followups_open ORDER BY issue_key");
  assertEquals(viewRows.map((r) => r.issue_key), [`${REPO}#10`, `${REPO}#11`]);

  const tasks = await app.engine.searchUserTasks({ state: "CREATED" });
  const task = tasks.find((t) => t.elementId === RELEASE_APPROVAL_ELEMENT)?.userTaskKey;
  assert(task, "the release-approval task is open");
  await app.engine.completeUserTask(task, { releaseDecision: "block", releaseTriage: "#10 carried forward" });
  await app.settle();
  const done = await releaseGates(app.db).get(gateKey);
  assertEquals([done?.status, done?.decision, done?.triage], ["blocked", "block", "#10 carried forward"]);
});

test("#1359 the release-approval guard rejects incomplete triage BEFORE the human task completes", async () => {
  const app = await boot([issue(10, 1), issue(11, 2)]);
  const db = app.db.source().db;
  db.run(
    "INSERT INTO deferred_followups (issue_key, repo, issue_number, issue_url, title, state, filed_at, updated_at) VALUES (?, ?, 12, 'u', 't', 'open', ?, ?)",
    [`${REPO}#12`, REPO, "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"],
  );
  const { processInstanceKey } = await start(app);
  await app.settle();
  const ok = { releaseDecision: "approve", releaseTriage: "#10 fixed" };
  assertEquals(await releaseApprovalRejection(app.db, processInstanceKey, ok), null);
  assert((await releaseApprovalRejection(app.db, processInstanceKey, { releaseDecision: "approve", releaseTriage: "#99 fixed" }))?.includes("#99"));
  assert((await releaseApprovalRejection(app.db, processInstanceKey, { releaseDecision: "approve", releaseTriage: "#10 waived" }))?.includes("reason"));
  assert((await releaseApprovalRejection(app.db, processInstanceKey, { releaseDecision: "approve", releaseTriage: 42 }))?.includes("required"));
  assert(await releaseApprovalRejection(app.db, "no-such-instance", ok), "fails closed with no gate row");
});

test("#1359 notes mode: no human task; the items become a Known limitations section", async () => {
  const app = await boot([issue(10, 1)]);
  const { gateKey, processInstanceKey } = await start(app, "notes");
  await app.settle();
  const row = await releaseGates(app.db).get(gateKey);
  assertEquals([row?.status, row?.mode, row?.item_count], ["noted", "notes", 1]);
  assert(row?.known_limitations?.startsWith("## Known limitations"));
  const [pi] = await app.engine.searchProcessInstances({ processInstanceKeys: [processInstanceKey] });
  assertEquals(pi?.state, "COMPLETED");
});

test("#1359 nothing merged since the last release: the gate clears; a closed follow-up leaves the view", async () => {
  const app = await boot([issue(11, 2)]);
  const db = app.db.source().db;
  db.run(
    "INSERT INTO deferred_followups (issue_key, repo, issue_number, issue_url, title, state, filed_at, updated_at) VALUES (?, ?, 9, 'u', 't', 'open', ?, ?)",
    [`${REPO}#9`, REPO, "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"],
  );
  const { gateKey } = await start(app);
  await app.settle();
  assertEquals((await releaseGates(app.db).get(gateKey))?.status, "clear");
  assertEquals(db.all<{ issue_key: string }>("SELECT issue_key FROM deferred_followups_open").map((r) => r.issue_key), [`${REPO}#11`]);
  assertEquals(DEFERRED_LABEL, "deferred-from-review");
  assertEquals((await app.api?.call("startReleaseGate", { body: { repo: "nope" } }))?.status, 400);
});

test("#1359 the record step fails closed on a missing/unknown decision or blank triage", () => {
  assertEquals(validateReleaseDecision("approve", " #10 fixed ", [10]), { decision: "approve", triage: "#10 fixed" });
  assertEquals(validateReleaseDecision("block", "#10 carried forward", [10]).decision, "block");
  assertEquals(validateReleaseDecision("approve", "#10 waived: cosmetic only\n#11 fixed", [10, 11]).decision, "approve");
  assertEquals(releaseGateIssueNumbers("#10 a — u (from x)\n#11 b — u"), [10, 11]);
  for (const t of ["#10 waived", "#10 fixed", "#10 fixed\n#11 maybe", "#10 fixed\n#12 fixed\n#11 fixed", "#10 fixed\n#10 fixed\n#11 fixed"]) {
    let threw = false;
    try {
      validateReleaseDecision("approve", t, [10, 11]);
    } catch (err) {
      threw = err instanceof ReleaseGateInputError;
    }
    assert(threw, `rejects incomplete/unreasoned triage ${JSON.stringify(t)}`);
  }
  for (const [d, t] of [
    [null, "x"],
    ["", "x"],
    ["yes", "x"],
    ["approve", null],
    ["approve", "   "],
  ] as const) {
    let threw = false;
    try {
      validateReleaseDecision(d, t);
    } catch (err) {
      threw = err instanceof ReleaseGateInputError;
    }
    assert(threw, `rejects decision=${String(d)} triage=${String(t)}`);
  }
});

test("#1359 a terminated gate is tracked: derived status folds to abandoned and no reader sees it as awaiting approval", async () => {
  const app = await boot([issue(10, 1)]);
  const { gateKey, processInstanceKey } = await start(app);
  await app.settle();
  assertEquals((await releaseGatesTracking(app.db).find({ derived_status: "awaiting_approval" })).length, 1);
  await app.engine.cancelInstance({ processInstanceKey });
  await app.settle();
  // The instance-tracking reconciler folds the terminal edge on its own poll (pollMs) — advance past it.
  await app.advanceTime(6000);
  assertEquals((await releaseGatesTracking(app.db).get(gateKey))?.derived_status, "abandoned");
  assertEquals((await releaseGatesTracking(app.db).find({ derived_status: "awaiting_approval" })).length, 0);
  const [view] = app.db.source().db.all<{ effective_status: string }>("SELECT effective_status FROM release_gates_view WHERE gate_key = ?", [gateKey]);
  assertEquals(view?.effective_status, "abandoned", "the Deferred page reads the terminal status, not the frozen base row");
});

test("#1359 release-gate repo validation rejects dot segments", () => {
  for (const bad of ["./..", "../x", "x/..", "./x", "x/.", "a/b/c", "x"]) assert(!isValidReleaseGateRepo(bad), bad);
  for (const ok of ["o/r", "o/.github", "o.x/r..y"]) assert(isValidReleaseGateRepo(ok), ok);
});

test("#1359 overlapping refreshes of one repo are serialized: an older snapshot never lands after a newer one", async () => {
  const app = await boot([]);
  let calls = 0;
  let releaseFirst: () => void = () => {};
  const gate = new Promise<void>((r) => {
    releaseFirst = r;
  });
  const github: ReleaseGateGithub = {
    ...stub([]),
    // The first (older) list sees #10 open but resolves late; the second (newer) list sees it closed.
    listOpenDeferred: async () => {
      calls += 1;
      if (calls === 1) {
        await gate;
        return [issue(10, 1)];
      }
      return [];
    },
  };
  const g = { gateKey: "k", repo: REPO, mode: "notes" as const };
  const older = collectReleaseGate({ data: app.db, github }, g);
  await new Promise((r) => setTimeout(r, 10));
  const newer = collectReleaseGate({ data: app.db, github }, g);
  await new Promise((r) => setTimeout(r, 10));
  // The newer refresh must not even list while the older one is in flight.
  assertEquals(calls, 1);
  releaseFirst();
  await Promise.all([older, newer]);
  const rows = app.db.source().db.all<{ issue_key: string }>("SELECT issue_key FROM deferred_followups_open");
  assertEquals(rows.length, 0);
});

test("#1359 the completeUserTask operation rejects incomplete release triage with 400 and leaves the task open", async () => {
  const { default: completeUserTask } = await import("../operations/completeUserTask.ts");
  const { noopLog } = await import("../test/log.ts");
  const app = await boot([issue(10, 1)]);
  await start(app);
  await app.settle();
  const openTask = async () => (await app.engine.searchUserTasks({ state: "CREATED" })).find((t) => t.elementId === RELEASE_APPROVAL_ELEMENT)?.userTaskKey;
  const userTaskKey = await openTask();
  assert(userTaskKey, "the release-approval task is open");
  // biome-ignore lint/suspicious/noExplicitAny: operation harness cast, mirrors operations/*.test.ts
  const api = { data: app.db, engine: app.engine, log: noopLog() } as any;
  // biome-ignore lint/suspicious/noExplicitAny: operation harness cast, mirrors operations/*.test.ts
  const call = async (variables: Record<string, unknown>): Promise<any> => completeUserTask({ req: {}, params: {}, query: {}, body: { userTaskKey, variables } } as any, api);

  for (const bad of [{ releaseDecision: "approve", releaseTriage: "" }, { releaseDecision: "approve", releaseTriage: "#10 waived" }, { releaseTriage: "#10 fixed" }]) {
    const res = await call(bad);
    assertEquals(res.status, 400, `rejected: ${JSON.stringify(bad)}`);
    await app.settle();
    assertEquals(await openTask(), userTaskKey, "the task is still open after a rejected completion");
  }
  const ok = await call({ releaseDecision: "approve", releaseTriage: "#10 fixed" });
  assertEquals(ok.status, 200);
  await app.settle();
  assertEquals(await openTask(), undefined, "valid triage completes the task");
});
