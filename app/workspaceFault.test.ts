// Issue #1548: a "no provisioned workspace" review round is an infrastructure fault — not a review
// round, retried without counting, and escalated with a distinct kind after a streak.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import persistEscalation from "../workers/persist-escalation/worker.ts";
import { makeHandler } from "../workers/workspace-fault/worker.ts";
import {
  addHost,
  cloneErrorOf,
  isWorkspaceFaultQuestion,
  isWorkspaceFaultText,
  WORKSPACE_FAULT_ESCALATE_AFTER,
  WORKSPACE_FAULT_KIND,
  workspaceFaultFeelCondition,
  workspaceFaultQuestion,
} from "./workspaceFault.ts";
import { matchAdjudication, type PrAdjudicationRow } from "./adjudications.ts";
import { questionFingerprint } from "./github.ts";

const flat = readFileSync(new URL("../resources/processes/convergence-loop.bpmn", import.meta.url), "utf8").replace(/\n\s*/g, " ");
const el = (tag: string, id: string) => flat.match(new RegExp(`<bpmn:${tag}\\b[^>]*\\bid="${id}".*?</bpmn:${tag}>`))?.[0] ?? "";
const flow = (id: string) => flat.match(new RegExp(`<bpmn:sequenceFlow\\b[^>]*\\bid="${id}"[^>]*?(?:/>|>.*?</bpmn:sequenceFlow>)`))?.[0] ?? "";
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

test("classifier: recognises the agent's no-workspace reports, not ordinary blockers", () => {
  assert.ok(isWorkspaceFaultText("no provisioned workspace: AGENT_WORKSPACE unset"));
  assert.ok(isWorkspaceFaultText(null, "Blocked: AGENT_REPO_URL is not set and cwd is not a git checkout"));
  assert.ok(isWorkspaceFaultText("The workspace was not provisioned (clone timed out)"));
  // Plural reports must also count as the fault (review 6423408161).
  assert.ok(isWorkspaceFaultText("Workspaces were not provisioned for this round"));
  assert.ok(isWorkspaceFaultText("The workspaces are not provisioned"));
  // Plural auxiliaries on grouped env-var reports (issue #1548 review).
  assert.ok(isWorkspaceFaultText("AGENT_WORKSPACE, AGENT_REPO_URL and AGENT_REPO_BRANCH were unset"));
  assert.ok(isWorkspaceFaultText("agent_workspace and agent_repo_url are missing"));
  assert.ok(!isWorkspaceFaultText("Blocked: should I drop the legacy API?"));
  assert.ok(!isWorkspaceFaultText(undefined, null));
});

test("model: gw-status routes no-workspace rounds to pr.workspace-fault on the ONE derived condition", () => {
  const cond = workspaceFaultFeelCondition();
  assert.ok(flow("f_workspaceFault").includes(`targetRef="record-workspace-fault"`));
  assert.ok(flow("f_workspaceFault").includes(`>${xml(cond)}</bpmn:conditionExpression>`), "arm condition drifted from app/workspaceFault.ts");
  assert.ok(flow("f_escalate").includes(`and not(${xml(cond.slice(1))})`), "the generic escalation arm must exclude workspace faults");
  assert.match(el("serviceTask", "record-workspace-fault"), /type="pr\.workspace-fault"/);
  assert.match(flow("f_wsRetry"), /sourceRef="gw-workspace-fault" targetRef="capture-head"/);
  assert.match(flow("f_wsEscalate"), /targetRef="persist-escalation".*=workspaceFaultEscalate = true/);
  assert.ok(el("exclusiveGateway", "gw-workspace-fault").includes('default="f_wsRetry"'));
  // A real round resets the streak.
  assert.ok(el("serviceTask", "persist-round").includes('<zeebe:output source="=0" target="workspaceFaultCount" />'));
});

const app = {} as never;
const job = (variables: Record<string, unknown>) => ({ variables, processInstanceKey: "7" }) as never;

test("worker: below the threshold it retries without escalating, accumulating hosts", async () => {
  const h = makeHandler({ lastWorker: async () => "worker-host-a" });
  const out: Record<string, unknown> = { ...(await h(job({ prKey: "o/r#1", status: "blocked", summary: "no provisioned workspace" }), app)) };
  assert.deepEqual(out, { workspaceFaultCount: 1, workspaceFaultHosts: "worker-host-a", workspaceFaultCloneError: "", workspaceFaultEscalate: false });
  assert.equal(WORKSPACE_FAULT_ESCALATE_AFTER, 2);
});

test("worker: at the threshold it escalates as infrastructure, naming the hosts and the clone error", async () => {
  const h = makeHandler({ lastWorker: async () => undefined });
  const out: Record<string, unknown> = {
    ...(await h(
      job({
        prKey: "o/r#1",
        agent: "worker-host-b",
        status: "blocked",
        summary: "no provisioned workspace: AGENT_WORKSPACE unset\nclone failed: timed out after 120000ms",
        workspaceFaultCount: 1,
        workspaceFaultHosts: "worker-host-a",
      }),
      app,
    )),
  };
  assert.equal(out.workspaceFaultEscalate, true);
  assert.equal(out.workspaceFaultCount, 0);
  assert.equal(out.status, "blocked");
  const q = String(out.question);
  assert.match(q, /^Infrastructure: workspace not provisioned/);
  assert.match(q, /worker-host-a, worker-host-b/);
  assert.match(q, /clone failed: timed out after 120000ms/);
});

test("helpers: host list is distinct; clone error falls back to null", () => {
  assert.equal(addHost("a\nb", "a"), "a\nb");
  assert.equal(addHost(null, "c"), "c");
  assert.equal(cloneErrorOf("no provisioned workspace"), null);
  assert.equal(cloneErrorOf("The workspace was not provisioned"), null);
});

test("helpers: a diagnostic sharing a line with the workspace report is kept", () => {
  assert.equal(cloneErrorOf("The workspace was not provisioned (clone timed out)"), "The workspace was not provisioned (clone timed out)");
  assert.equal(cloneErrorOf("no provisioned workspace: fatal: could not read from remote"), "no provisioned workspace: fatal: could not read from remote");
});

test("worker: the clone error from an earlier fault survives to the threshold escalation", async () => {
  const h = makeHandler({ lastWorker: async () => "worker-host-a" });
  const first: Record<string, unknown> = {
    ...(await h(job({ prKey: "o/r#1", status: "blocked", summary: "no provisioned workspace\nclone failed: timed out" }), app)),
  };
  assert.equal(first.workspaceFaultCloneError, "clone failed: timed out");
  const second: Record<string, unknown> = {
    ...(await h(job({ prKey: "o/r#1", status: "blocked", summary: "no provisioned workspace", ...first }), app)),
  };
  assert.match(String(second.question), /Clone error: clone failed: timed out\./);
  assert.equal(second.workspaceFaultCloneError, "");
});

test("persist-escalation: a workspace-fault escalation records kind=infrastructure and no round row", async () => {
  const inserts: Record<string, Record<string, unknown>[]> = { rounds: [], escalations: [] };
  const table = (name: string) => ({
    async insert(row: Record<string, unknown>) {
      (inserts[name] ??= []).push(row);
      return 5;
    },
    async update() {},
    async get() {
      return undefined;
    },
    async find() {
      return [];
    },
  });
  const fake = { data: { table, open: () => ({ tx: async <T>(fn: (t: unknown) => Promise<T>) => fn({ table }) }) } };
  const out: Record<string, unknown> = {
    ...(await persistEscalation(
      job({ prKey: "o/r#1", round: 3, status: "blocked", question: "Infrastructure: workspace not provisioned.", workspaceFaultEscalate: true }),
      fake as never,
    )),
  };
  assert.equal(inserts.rounds.length, 0);
  assert.equal(inserts.escalations[0]?.kind, WORKSPACE_FAULT_KIND);
  assert.equal(out.escalated, true);
  assert.equal(out.workspaceFaultEscalate, false);
});

test("persist-escalation: an ordinary escalation breaks the workspace-fault streak", async () => {
  const table = () => ({
    async insert() {
      return 5;
    },
    async update() {},
    async get() {
      return undefined;
    },
    async find() {
      return [];
    },
  });
  const fake = { data: { table, open: () => ({ tx: async <T>(fn: (t: unknown) => Promise<T>) => fn({ table }) }) } };
  const out: Record<string, unknown> = {
    ...(await persistEscalation(
      job({ prKey: "o/r#1", round: 3, status: "blocked", question: "Drop the legacy API?", workspaceFaultCount: 1, workspaceFaultHosts: "worker-host-a" }),
      fake as never,
    )),
  };
  assert.equal(out.workspaceFaultCount, 0);
  assert.equal(out.workspaceFaultHosts, "");
  assert.equal(out.workspaceFaultCloneError, "");
});

test("adjudication: an infrastructure retry answer is never replayed onto a later fault streak", () => {
  const question = workspaceFaultQuestion({ prKey: "o/r#1", count: 2, hosts: "a worker host", cloneError: null });
  assert.ok(isWorkspaceFaultQuestion(question));
  assert.ok(!isWorkspaceFaultQuestion("Blocked: should I drop the legacy API?"));
  const row: PrAdjudicationRow = {
    id: 1, pr_key: "o/r#1", question_fingerprint: questionFingerprint(question), answer: "retry", adjudicated_by: "alice",
    adjudicated_kind: "human", adjudicated_at: "2025-01-01T00:00:00.000Z", invalidated_at: null, source_completion_id: null,
  };
  assert.equal(matchAdjudication([row], question), undefined);
});
