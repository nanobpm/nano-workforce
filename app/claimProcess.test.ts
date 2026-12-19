// Issue #1349: the shared `claim` process, end-to-end on the testkit engine with GitHub stubbed through
// the claim port — unassigned → assign us; assigned to another login → the human lock warning, whose
// take over / cancel / wait arms behave as specified; plus structural guards over every caller.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import nodeAssert from "node:assert/strict";
import { assert, assertEquals } from "#test-assert";
import { bootTestApp, type TestApp } from "@nanobpm/urban-testkit";
import { HUMAN_COMPLETABLE_ELEMENTS } from "./agentCompletion.ts";
import { type ClaimGithub, setClaimGithubForTests } from "./claim.ts";
import { STEWARD_NEVER_RESOLVE_ELEMENTS } from "./escalationSteward.ts";
import { CLAIM_LOCK_ESCALATION_ELEMENT, claimLockEscalationQuestion, userTaskKindLabel } from "./userTasks.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function stub(state: Map<number, string[]>): ClaimGithub & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    read: async (_r, t) => {
      const n = Number(t.prNumber ?? t.issueNumber);
      return { viewer: "nwf-bot", subjects: [{ kind: "issue", number: n, assignees: [...(state.get(n) ?? [])] }] };
    },
    assign: async (_r, n, login) => {
      calls.push(`+${n}`);
      state.set(n, [...(state.get(n) ?? []), login]);
    },
    unassign: async (_r, n, login) => {
      calls.push(`-${n}`);
      state.set(
        n,
        (state.get(n) ?? []).filter((a) => a !== login),
      );
    },
    viewer: async () => "nwf-bot",
  };
}

async function boot(state: Map<number, string[]>): Promise<{ app: TestApp; gh: ReturnType<typeof stub> }> {
  const dir = mkdtempSync(join(tmpdir(), "nwf-claim-"));
  const app = await bootTestApp(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  const gh = stub(state);
  const restore = setClaimGithubForTests(gh);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => app.stop(), restore);
  return { app, gh };
}

async function run(app: TestApp, extra: Record<string, unknown> = {}): Promise<string> {
  const { processInstanceKey } = await app.engine.createInstance({
    processDefinitionId: "claim",
    variables: { repo: "o/r", claimOwnerKey: "o/r#5", claimIssueNumber: 5, claimPrNumber: null, escalationAssignee: "", ...extra },
  });
  await app.settle();
  return String(processInstanceKey);
}

async function stateOf(app: TestApp, key: string): Promise<string | undefined> {
  const [pi] = await app.engine.searchProcessInstances({ processInstanceKeys: [key] });
  return pi?.state;
}

async function warning(app: TestApp): Promise<string | undefined> {
  const tasks = await app.engine.searchUserTasks({ state: "CREATED" });
  return tasks.find((t) => t.elementId === CLAIM_LOCK_ESCALATION_ELEMENT)?.userTaskKey;
}

test("claim: an unassigned issue is assigned to us and the claim completes without a human", async () => {
  const state = new Map<number, string[]>([[5, []]]);
  const { app, gh } = await boot(state);
  const key = await run(app);
  assertEquals(await stateOf(app, key), "COMPLETED");
  assertEquals(gh.calls, ["+5"]);
  assertEquals(await warning(app), undefined);
});

test("claim: assigned to another login → lock warning; take over adds us alongside them", async () => {
  const state = new Map<number, string[]>([[5, ["other-instance"]]]);
  const { app, gh } = await boot(state);
  const key = await run(app);
  const task = await warning(app);
  assert(task, "the claim lock warning is open");
  assertEquals(gh.calls, [], "nothing is assigned while another login holds it");
  await app.engine.completeUserTask(task, { resolution: "take-over" });
  await app.settle();
  assertEquals(await stateOf(app, key), "COMPLETED");
  assertEquals(state.get(5), ["other-instance", "nwf-bot"]);
});

test("claim: cancel ends the claim without touching the other holder's assignment", async () => {
  const state = new Map<number, string[]>([[5, ["other-instance"]]]);
  const { app, gh } = await boot(state);
  const key = await run(app);
  const task = await warning(app);
  assert(task);
  await app.engine.completeUserTask(task, { resolution: "cancel" });
  await app.settle();
  assertEquals(await stateOf(app, key), "COMPLETED");
  assertEquals(gh.calls, []);
  assertEquals(state.get(5), ["other-instance"]);
});

test("claim: wait re-checks on a timer and claims once the other holder lets go", async () => {
  const state = new Map<number, string[]>([[5, ["other-instance"]]]);
  const { app, gh } = await boot(state);
  const key = await run(app, { claimRecheckEvery: "PT1M" });
  const task = await warning(app);
  assert(task);
  await app.engine.completeUserTask(task, { resolution: "wait" });
  await app.settle();
  await app.advanceTime(2 * 60 * 1000);
  assertEquals(await stateOf(app, key), "ACTIVE", "still held → still waiting");
  state.set(5, []);
  await app.advanceTime(2 * 60 * 1000);
  assertEquals(await stateOf(app, key), "COMPLETED");
  assertEquals(gh.calls, ["+5"]);
});

const proc = (f: string) => {
  const xml = readFileSync(new URL(`../resources/processes/${f}`, import.meta.url), "utf8");
  return xml.slice(xml.indexOf("<bpmn:process"), xml.indexOf("</bpmn:process>"));
};
const outOf = (p: string, id: string) =>
  [...p.matchAll(/<bpmn:sequenceFlow id="[^"]+"[^>]*sourceRef="([^"]+)" targetRef="([^"]+)"/g)]
    .filter((m) => m[1] === id)
    .map((m) => m[2])
    .sort();

test("feature.bpmn claims the issue before any agent work; a cancel records the abandonment", () => {
  const p = proc("feature.bpmn");
  nodeAssert.match(p, /<bpmn:callActivity id="claim"[\s\S]*?processId="claim"/);
  assertEquals(outOf(p, "claim"), ["gw-claimed"]);
  // Claimed → the repo-lock wait (then the agent); cancelled → the abandonment record, never the agent.
  assertEquals(outOf(p, "gw-claimed"), ["gw-lock-join", "record-feature-claim-cancelled"]);
  nodeAssert.match(p, /<bpmn:serviceTask id="record-feature-claim-cancelled"[\s\S]*?type="pr.record-feature-abandoned"/);
});

test("convergence-loop.bpmn assigns the PR before its first review round", () => {
  const p = proc("convergence-loop.bpmn");
  nodeAssert.match(p, /<bpmn:callActivity id="claim"[\s\S]*?processId="claim"/);
  assertEquals(outOf(p, "gw-claimed").length, 2);
  nodeAssert.match(p, /<bpmn:serviceTask id="claim-release-cancelled"[\s\S]*?type="claim.release"/);
});

test("the claim lock warning is a registered, human-only decision with a question naming the holder", () => {
  assert(userTaskKindLabel(CLAIM_LOCK_ESCALATION_ELEMENT));
  assert(HUMAN_COMPLETABLE_ELEMENTS.has(CLAIM_LOCK_ESCALATION_ELEMENT));
  assert(STEWARD_NEVER_RESOLVE_ELEMENTS.has(CLAIM_LOCK_ESCALATION_ELEMENT));
  nodeAssert.match(claimLockEscalationQuestion("#5", "alice", "o/r"), /o\/r #5 is assigned to alice/);
});
