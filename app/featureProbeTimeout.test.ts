// Issue #1375: a start-feature `probeTimeout` bounds the feature.bpmn readiness preflight. Process test
// on the WASM engine with its fake clock: a gated run whose intake asked for `probeTimeout: "P2D"` must
// NOT escalate (`readiness-escalation-pf`) before two days elapse, and must escalate once they have —
// the run-level bound is what the preflight's `=probeTimeout` boundary timer actually reads.
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "#test-assert";
import { parseFeatureReadiness } from "./featureReadiness.ts";
import { readinessWaitLabel } from "./feature.ts";
import { readinessPreflightLabel } from "./escalationPasses.ts";
import { READINESS_ESCALATION_WAIT_ELEMENT } from "./readinessAutoAck.ts";

const MODEL = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
const HOUR = 3_600_000;

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function escalations(engine: WasmEngineClient): Promise<number> {
  const open = await engine.openUserTasks();
  return open.filter((t) => t.elementId === "readiness-escalation-pf").length;
}

test("#1375: probeTimeout P2D — no preflight escalation before two days, one after", async () => {
  const readiness = parseFeatureReadiness({ blockedOn: ["octo/cat#7"], probeTimeout: "P2D" }, {});
  assertEquals(readiness.probeTimeout, "P2D");
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "feature.bpmn", content: MODEL, contentType: "text/xml" }]);
  let probes = 0;
  await engine.registerWorker("pr.readiness-probe", () => {
    probes++;
    return { ready: false };
  });
  await engine.createInstance({
    processDefinitionId: "feature",
    awaitCompletion: false,
    variables: {
      featureKey: "octo/cat#1",
      readinessProbes: readiness.probes,
      probeTimeout: readiness.probeTimeout,
      // A coarse cadence keeps the fake-clock run cheap; the bound under test is `probeTimeout`.
      probePollEvery: "PT6H",
      gateKey: "feature-readiness:octo/cat#1",
      resolvedArtifacts: null,
      escalationAssignee: null,
    },
  });
  assert(probes >= 1, "the preflight probed at least once");
  await engine.advanceTime(47 * HOUR);
  assertEquals(await escalations(engine), 0, "no escalation before the requested bound elapses");
  await engine.advanceTime(2 * HOUR);
  assertEquals(await escalations(engine), 1, "the preflight escalates once the bound elapses");
});

test("#1375: mixed bounds — each preflight child escalates on its OWN effective timeout", async () => {
  // A 60s http probe alongside a default (P3D) blockedOn wait: the http child must escalate after its
  // own minute, not after the run-level maximum.
  const readiness = parseFeatureReadiness(
    {
      readiness: [{ kind: "http", target: "https://example.com/health", poll: { timeoutMs: 60_000 } }],
      blockedOn: ["octo/cat#7"],
    },
    {},
  );
  assertEquals(readiness.probeTimeout, "P3D");
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "feature.bpmn", content: MODEL, contentType: "text/xml" }]);
  await engine.registerWorker("pr.readiness-probe", () => ({ ready: false }));
  await engine.createInstance({
    processDefinitionId: "feature",
    awaitCompletion: false,
    variables: {
      featureKey: "octo/cat#1",
      readinessProbes: readiness.probes,
      probeTimeout: readiness.probeTimeout,
      probePollEvery: "PT6H",
      gateKey: "feature-readiness:octo/cat#1",
      resolvedArtifacts: null,
      escalationAssignee: null,
    },
  });
  await engine.advanceTime(2 * 60_000);
  assertEquals(await escalations(engine), 1, "the 60s http child escalates on its own bound");
  await engine.advanceTime(71 * HOUR);
  assertEquals(await escalations(engine), 1, "the blockedOn child has not reached its P3D bound yet");
  await engine.advanceTime(2 * HOUR);
  assertEquals(await escalations(engine), 2, "the blockedOn child escalates at P3D");

  // Issue #1522: before acknowledging either task, each open task's SCOPED `escalatedProbe` lookup (the
  // poller's production path, `readinessPreflightLabel`) must return ONLY its own blocker. Removing or
  // mis-scoping the `=probe → escalatedProbe` input mapping on `readiness-escalation-pf` fails here.
  const open = (await engine.openUserTasks()).filter((t) => t.elementId === "readiness-escalation-pf");
  const waits = await engine.searchElementInstanceWaitStates({ waitStateType: "USER_TASK" });
  // The engine round-trips each probe through JSON: compare against plain-JSON copies of the config.
  const plain = (p: unknown): unknown => JSON.parse(JSON.stringify(p));
  const seen: unknown[] = [];
  for (const task of open) {
    const pik = String(task.processInstanceKey ?? "");
    assert(pik !== "", "the task names its owning instance");
    const park = waits.find((w) => String(w.userTaskKey ?? "") === task.userTaskKey);
    const scopeKey = park?.elementInstanceKey == null ? "" : String(park.elementInstanceKey);
    assert(scopeKey !== "", "the task resolves to its element instance");
    const rows = await engine.searchVariables({ processInstanceKey: pik, scopeKey, name: "escalatedProbe" });
    assertEquals(rows.length, 1, "exactly one escalatedProbe in the task's own scope");
    const own = JSON.parse(rows[0]?.value ?? "null");
    seen.push(own);
    const label = await readinessPreflightLabel(engine, pik, task.userTaskKey, async () => undefined);
    const expected = readinessWaitLabel([own], "blocker", readiness.probes.findIndex((p) => isDeepStrictEqual(plain(p), own)) + 1);
    assertEquals(label, expected, "the poller's label names only this task's blocker");
  }
  assertEquals(seen.length, 2, "both sibling escalations are open");
  for (const probe of readiness.probes) {
    assertEquals(
      seen.filter((s) => isDeepStrictEqual(s, plain(probe))).length,
      1,
      "each configured probe is the escalatedProbe of exactly ONE task — no task sees its sibling's blocker",
    );
  }
});

for (const timeoutMs of [500, 1500]) {
  test(`#1375: sub-second remainder (${timeoutMs}ms) rounds UP — never escalates before the requested bound`, async () => {
    const readiness = parseFeatureReadiness(
      { readiness: [{ kind: "http", target: "https://example.com/health", poll: { timeoutMs } }] },
      {},
    );
    const engine = await createWasmEngineClient();
    engines.push(engine);
    await engine.deployResources([{ name: "feature.bpmn", content: MODEL, contentType: "text/xml" }]);
    await engine.registerWorker("pr.readiness-probe", () => ({ ready: false }));
    await engine.createInstance({
      processDefinitionId: "feature",
      awaitCompletion: false,
      variables: {
        featureKey: "octo/cat#1",
        readinessProbes: readiness.probes,
        probeTimeout: readiness.probeTimeout,
        probePollEvery: "PT6H",
        gateKey: "feature-readiness:octo/cat#1",
        resolvedArtifacts: null,
        escalationAssignee: null,
      },
    });
    await engine.advanceTime(timeoutMs - 100);
    assertEquals(await escalations(engine), 0, "no escalation before the requested millisecond bound");
    await engine.advanceTime(2_000);
    assertEquals(await escalations(engine), 1, "escalates once the rounded-up bound elapses");
  });
}

// Issue #1431: while a `readiness-escalation-pf` task is open, the preflight keeps re-checking the SAME
// probe on a bounded cadence (`pf_esc_tick`, a serial PT10M timer → probe loop). A probe that goes green cancels the task
// and the run proceeds without a human; a probe that stays red leaves the task open; a human abandon
// still wins.
async function escalatedRun(): Promise<{ engine: WasmEngineClient; state: { upstreamClosed: boolean; probes: number; claimed: number; abandoned: number } }> {
  const readiness = parseFeatureReadiness({ blockedOn: ["octo/cat#7"], probeTimeout: "PT1H" }, {});
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "feature.bpmn", content: MODEL, contentType: "text/xml" }]);
  const state = { upstreamClosed: false, probes: 0, claimed: 0, abandoned: 0 };
  await engine.registerWorker("pr.readiness-probe", () => {
    state.probes++;
    return { ready: state.upstreamClosed, detail: state.upstreamClosed ? "closed" : "open" };
  });
  await engine.registerWorker("pr.issue-claim", () => {
    state.claimed++;
    return {};
  });
  await engine.registerWorker("pr.record-feature-abandoned", () => {
    state.abandoned++;
    return {};
  });
  await engine.createInstance({
    processDefinitionId: "feature",
    awaitCompletion: false,
    variables: {
      featureKey: "octo/cat#1",
      readinessProbes: readiness.probes,
      probeTimeout: readiness.probeTimeout,
      probePollEvery: "PT6H",
      gateKey: "feature-readiness:octo/cat#1",
      resolvedArtifacts: null,
      escalationAssignee: null,
    },
  });
  await engine.advanceTime(HOUR + 60_000);
  assertEquals(await escalations(engine), 1, "the probe timed out and escalated");
  return { engine, state };
}

test("#1431: the gate goes green while escalated — the task closes and the run proceeds without a human", async () => {
  const { engine, state } = await escalatedRun();
  assertEquals(state.claimed, 0, "the run is parked on the escalation");
  state.upstreamClosed = true;
  await engine.advanceTime(11 * 60_000);
  assertEquals(await escalations(engine), 0, "the escalation was cancelled by the gate, not answered");
  assertEquals(state.claimed, 1, "the run moved past the preflight on its own");
  assertEquals(state.abandoned, 0);
});

test("#1431: the probe stays red — the escalation stays open and the re-check cadence is bounded", async () => {
  const { engine, state } = await escalatedRun();
  const before = state.probes;
  for (let step = 1; step <= 12; step++) {
    await engine.advanceTime(10 * 60_000 + 1_000);
    assertEquals(state.probes - before, step, `re-check ${step} fires on the 10-minute cadence (the loop repeats)`);
    assertEquals(await escalations(engine), 1, "the escalation stays open while the probe fails");
  }
  assertEquals(state.claimed, 0);
});

test("#1431: a human abandon while the probe is pending still abandons the gate", async () => {
  const { engine, state } = await escalatedRun();
  const task = (await engine.openUserTasks()).find((t) => t.elementId === "readiness-escalation-pf");
  assert(task !== undefined, "the escalation is open");
  await engine.completeUserTask(task.userTaskKey, { resolution: "abandon" });
  assertEquals(state.abandoned, 1, "the abandon path ran");
  const afterAnswer = state.probes;
  state.upstreamClosed = true;
  await engine.advanceTime(HOUR);
  assertEquals(state.claimed, 0, "a later green probe does not resurrect an abandoned run");
  assertEquals(state.probes, afterAnswer, "the answer terminated the re-check loop");
});

// Issue #1431 review: with TWO prerequisites each MI child re-checks its OWN probe. One going green must
// clear only its own escalation (never a sibling's, never the whole preflight); the run proceeds only
// once both are green.
test("#1431: two prerequisites — one green clears only its own escalation; the run waits for the other", async () => {
  const readiness = parseFeatureReadiness({ blockedOn: ["octo/cat#7", "octo/cat#8"], probeTimeout: "PT1H" }, {});
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "feature.bpmn", content: MODEL, contentType: "text/xml" }]);
  const closed = new Set<string>();
  const probed: string[] = [];
  let claimed = 0;
  const issueOf = (job: { variables: unknown }): string => {
    const v = job.variables;
    const probe = typeof v === "object" && v !== null && "probe" in v ? v.probe : undefined;
    const target = typeof probe === "object" && probe !== null && "target" in probe ? String(probe.target) : "";
    const m = /issues\/(\d+)/.exec(target);
    return m ? m[1] : "?";
  };
  await engine.registerWorker("pr.readiness-probe", (job) => {
    const issue = issueOf(job);
    probed.push(issue);
    return { ready: closed.has(issue), detail: issue };
  });
  await engine.registerWorker("pr.issue-claim", () => {
    claimed++;
    return {};
  });
  await engine.createInstance({
    processDefinitionId: "feature",
    awaitCompletion: false,
    variables: {
      featureKey: "octo/cat#1",
      readinessProbes: readiness.probes,
      probeTimeout: readiness.probeTimeout,
      probePollEvery: "PT6H",
      gateKey: "feature-readiness:octo/cat#1",
      resolvedArtifacts: null,
      escalationAssignee: null,
    },
  });
  await engine.advanceTime(HOUR + 60_000);
  assertEquals(await escalations(engine), 2, "both prerequisites escalated");
  assert(probed.includes("7") && probed.includes("8"), "each child probes its own prerequisite");

  closed.add("7");
  probed.length = 0;
  await engine.advanceTime(11 * 60_000);
  assert(probed.includes("7") && probed.includes("8"), "each re-check uses its own child's probe");
  assertEquals(await escalations(engine), 1, "only the green prerequisite's escalation closed");
  assertEquals(claimed, 0, "one green prerequisite does not release the whole preflight");

  closed.add("8");
  await engine.advanceTime(11 * 60_000);
  assertEquals(await escalations(engine), 0);
  assertEquals(claimed, 1, "the run proceeds once both prerequisites are green");
});

test("#1431: the self-recheck subprocess id matches the steward's exclusion constant", () => {
  assert(MODEL.includes(`<bpmn:subProcess id="${READINESS_ESCALATION_WAIT_ELEMENT}"`), "feature.bpmn hosts the escalation in the wait subprocess");
});
