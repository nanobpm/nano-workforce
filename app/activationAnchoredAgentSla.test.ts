// Issue #1161: the escalation-steward and friction-sweep agent SLAs are measured from job ACTIVATION
// (the #1159 pattern), not from token arrival. Each agent task runs inside a `<x>-work` scope whose
// serial PT5M timer drives `pr.agent-sla-check`; the interrupting conditional boundary fires only on the
// check's verdict, and after 2× the SLA with no activation the check runs in fail-closed starved mode.
// These flow tests drive the committed models on the WASM testkit engine with a stubbed check verdict;
// the check worker's ledger arithmetic is covered by app/deliveryNodeSla.test.ts, and the real-worker
// path for merge-cell and retro by e2e/agent-sla-boundary.e2e.ts.
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "../test/assert.ts";

const SLA = "PT1H";
const SLA_MS = 60 * 60_000;
const CHECK_MS = 5 * 60_000;

type Vars = Record<string, unknown>;
interface Site {
  file: string;
  processId: string;
  agentJobType: string;
  agentElement: string;
  boundaryFlow: string;
  vars: Vars;
  stubs: Record<string, Vars>;
}

const SITES: Site[] = [
  {
    file: "escalation-steward.bpmn",
    processId: "escalation-steward",
    agentJobType: "senior:escalation-steward",
    agentElement: "steward-agent",
    boundaryFlow: "be_steward_sla->done",
    vars: { minAgeMs: 0, agentSlaTimeout: SLA },
    stubs: { "pr.escalation-steward-collect": { eligibleCount: 1, claimed: ["k1"] }, "pr.escalation-steward-record": {} },
  },
  {
    file: "friction-sweep.bpmn",
    processId: "friction-sweep",
    agentJobType: "senior:friction-analyst",
    agentElement: "analyse",
    boundaryFlow: "be_analyst_sla->",
    vars: { agentSlaTimeout: SLA },
    stubs: {
      "pr.friction-lease": { leaseAcquired: true, leaseHeldBy: "t" },
      "pr.friction-collect": { collectStatus: "collected", signalCount: 1, frictionDigest: "d", runsSwept: 1, windowStart: "a", windowEnd: "b" },
      "pr.friction-file": { fileStatus: "none" },
      "pr.friction-release": {},
    },
  },
];

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function start(site: Site, verdict: (v: Vars) => boolean, checks: Vars[]): Promise<WasmEngineClient> {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([
    { name: site.file, content: readFileSync(`resources/processes/${site.file}`, "utf8"), contentType: "text/xml" },
  ]);
  for (const [type, out] of Object.entries(site.stubs)) await engine.registerWorker(type, () => out);
  // The agent job type gets NO worker: its job stays open, exactly the hung/never-activated case.
  await engine.registerWorker("pr.agent-sla-check", (job) => {
    const v = (job as { variables: Vars }).variables;
    checks.push(v);
    return { agentSlaExpired: verdict(v), agentSlaReason: "" };
  });
  await engine.createInstance({ processDefinitionId: site.processId, awaitCompletion: false, variables: site.vars });
  return engine;
}

function taken(engine: WasmEngineClient): string[] {
  const flows = (engine.snapshot() as { takenSequenceFlows?: { from: string; to: string }[] }).takenSequenceFlows ?? [];
  return flows.map((f) => `${f.from}->${f.to}`);
}

function activeElements(engine: WasmEngineClient): string[] {
  const snap = engine.snapshot() as { elementStats?: { elementId: string; active?: number }[] };
  return (snap.elementStats ?? []).filter((s) => (s.active ?? 0) > 0).map((s) => s.elementId);
}

for (const site of SITES) {
  test(`${site.processId}: within budget the agent keeps running; the check watches the agent's activation (#1161)`, async () => {
    const checks: Vars[] = [];
    const engine = await start(site, () => false, checks);
    for (let i = 0; i < 3; i++) await engine.advanceTime(CHECK_MS + 1);
    assert(checks.length >= 3, "the serial check loop re-runs every PT5M while the agent works");
    assertEquals(checks[0].jobType, site.agentJobType);
    assertEquals(checks[0].watchedElement, site.agentElement);
    assertEquals(checks[0].nodeTimeout, SLA);
    assertEquals(checks[0].starved, false, "within 2× the SLA the check is not in starved mode");
    assert(!taken(engine).some((f) => f.startsWith(site.boundaryFlow)), "the SLA boundary must not fire within budget");
    assert(activeElements(engine).includes(site.agentElement), `${site.agentElement} is still active`);
  });

  test(`${site.processId}: an expired activation-anchored SLA interrupts the work scope via the boundary (#1161)`, async () => {
    const engine = await start(site, (v) => v.jobType === site.agentJobType, []);
    await engine.advanceTime(CHECK_MS + 1);
    assert(taken(engine).some((f) => f.startsWith(site.boundaryFlow)), `the conditional SLA boundary fired (${taken(engine).join(", ")})`);
    assert(!activeElements(engine).includes(site.agentElement), "the agent job was interrupted");
  });

  test(`${site.processId}: a never-activated agent job is checked fail-closed (starved) after 2× the SLA (#1161)`, async () => {
    const checks: Vars[] = [];
    const engine = await start(site, (v) => v.starved === true, checks);
    await engine.advanceTime(SLA_MS + 1);
    assert(!taken(engine).some((f) => f.startsWith(site.boundaryFlow)), "a queued job within 2× the SLA is not escalated");
    await engine.advanceTime(SLA_MS + 1);
    await engine.advanceTime(CHECK_MS + 1);
    assertEquals(checks.at(-1)?.starved, true, "past 2× the SLA the check runs in starved mode");
    assert(taken(engine).some((f) => f.startsWith(site.boundaryFlow)), "the starved verdict fires the SLA boundary");
  });
}

// Issue #891: the WIP checkpoint of a cancelled implement run reaches the next one, and no run after that.
// Issue #2039: the ref is re-checked first, and a run whose ref is gone starts fresh.
for (const [name, exists] of [["resumes from the cancelled run's WIP checkpoint (#891)", true], ["starts fresh when that checkpoint's ref is gone (#2039)", false]] as const) test(`implement-cell: a retry after an expired budget ${name}`, async () => {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  // The human answers at once: a stub of the called escalation cell.
  const escalation = `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" targetNamespace="t">
    <bpmn:process id="human-escalation" isExecutable="true"><bpmn:startEvent id="s"/><bpmn:serviceTask id="a"><bpmn:extensionElements><zeebe:taskDefinition type="stub.answer"/></bpmn:extensionElements></bpmn:serviceTask><bpmn:endEvent id="e"/>
    <bpmn:sequenceFlow id="f1" sourceRef="s" targetRef="a"/><bpmn:sequenceFlow id="f2" sourceRef="a" targetRef="e"/></bpmn:process></bpmn:definitions>`;
  await engine.deployResources([
    { name: "implement-cell.bpmn", content: readFileSync("resources/processes/implement-cell.bpmn", "utf8"), contentType: "text/xml" },
    { name: "human-escalation.bpmn", content: escalation, contentType: "text/xml" },
  ]);
  const ref = "refs/nano/wip/42";
  let expired = true;
  let answers = 0;
  for (const type of ["pr.slice-branch", "pr.capture-friction", "pr.detect-prerequisite", "pr.reconcile-implement", "pr.record-feature-escalation", "pr.record-feature-implementing"]) {
    await engine.registerWorker(type, () => ({}));
  }
  await engine.registerWorker("pr.agent-sla-check", () => ({ agentSlaExpired: expired, agentSlaReason: "", agentSlaCheckpoint: expired ? ref : null }));
  const verified: unknown[] = [];
  await engine.registerWorker("pr.verify-checkpoint", (job) => {
    const v = (job as { variables: Vars }).variables;
    verified.push([v.checkpoint, v.watchedElement]);
    return { verifiedCheckpoint: exists ? v.checkpoint : null };
  });
  await engine.registerWorker("stub.answer", () => {
    answers++;
    return { resolution: answers < 3 ? "answer" : "abandon", answer: "go on" };
  });
  await engine.createInstance({
    processDefinitionId: "implement-cell",
    awaitCompletion: false,
    variables: { agentSlaTimeout: "PT6H", escalationSlaTimeout: "PT24H", task: { id: "t", prompt: "p" }, repo: "o/r", issue: "o/r#1" },
  });
  await engine.advanceTime(CHECK_MS + 1);
  assertEquals(answers, 1, `the expired budget escalated (${taken(engine).join(", ")})`);
  expired = false;
  const seen: unknown[] = [];
  await engine.registerWorker("senior:feature", (job) => {
    seen.push((job as { variables: Vars }).variables.resumeFromCheckpoint);
    return { status: "escalated", question: "?" };
  });
  await engine.drain();
  assertEquals(seen, [exists ? ref : null, null], "only the resumed run gets the checkpoint, and only while its ref exists");
  assertEquals(verified, [[ref, "implement-task"]], "only a run that resumes is checked");
});
