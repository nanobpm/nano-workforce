// Issue #1393: acknowledgment timing of the feature.bpmn readiness preflight under NON-DEFAULT
// configurations. Acknowledging a stalled probe must only ever LENGTHEN its quiet re-check window:
// the window is max(READINESS_ACK_RECHECK_CAP, the probe's own effective timeout). Before #1393 the
// acknowledge arm hard-coded P1D, so a run configured with a longer bound (`probeTimeout: "P3D"` or a
// per-probe `poll.timeoutMs` above a day) re-escalated SOONER after an acknowledgement than it did
// before one. Process tests on the WASM engine with its fake clock.
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assertEquals } from "#test-assert";

const MODEL = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
const HOUR = 3_600_000;

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function open(engine: WasmEngineClient): Promise<string[]> {
  return (await engine.openUserTasks()).filter((t) => t.elementId === "readiness-escalation-pf").map((t) => t.userTaskKey);
}

async function startStalled(probe: Record<string, unknown>, probeTimeout: string): Promise<WasmEngineClient> {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "feature.bpmn", content: MODEL, contentType: "text/xml" }]);
  await engine.registerWorker("pr.readiness-probe", () => ({ ready: false }));
  await engine.createInstance({
    processDefinitionId: "feature",
    awaitCompletion: false,
    variables: {
      featureKey: "octo/cat#1",
      readinessProbes: [{ onTimeout: "escalate", ...probe }],
      probeTimeout,
      probePollEvery: "PT6H",
      gateKey: "feature-readiness:octo/cat#1",
      resolvedArtifacts: null,
      escalationAssignee: null,
    },
  });
  return engine;
}

const MINUTE = 60_000;

/**
 * Assert the stalled probe escalates exactly at `boundMs` (not before, promptly after), then that
 * the acknowledged quiet window lasts exactly `windowMs` (no re-escalation one minute before it,
 * exactly one a minute after it) — so neither deadline can drift early without failing.
 */
async function assertAckWindow(engine: WasmEngineClient, boundMs: number, windowMs: number): Promise<void> {
  const slack = Math.min(MINUTE, boundMs / 2);
  await engine.advanceTime(boundMs - slack);
  assertEquals((await open(engine)).length, 0, "no escalation before the probe's own bound");
  await engine.advanceTime(2 * slack);
  const first = await open(engine);
  assertEquals(first.length, 1, "the stalled probe escalates on its own bound");
  await engine.completeUserTask(first[0] ?? "", { resolution: "acknowledge" });
  await engine.advanceTime(windowMs - MINUTE);
  assertEquals((await open(engine)).length, 0, "no re-escalation just before the acknowledged window");
  await engine.advanceTime(2 * MINUTE);
  assertEquals((await open(engine)).length, 1, "exactly one re-escalation just after the acknowledged window");
}

test("#1393: run-level probeTimeout P3D — acknowledging never shortens the window to P1D", async () => {
  const engine = await startStalled({ kind: "command", target: "upstream-landed" }, "P3D");
  await assertAckWindow(engine, 72 * HOUR, 72 * HOUR);
});

test("#1393: per-probe poll.timeoutMs above a day — the acknowledged window keeps the probe's own bound", async () => {
  const engine = await startStalled({ kind: "command", target: "upstream-landed", poll: { timeoutMs: 48 * HOUR } }, "PT1M");
  await assertAckWindow(engine, 48 * HOUR, 48 * HOUR);
});

test("#1393: per-probe poll.timeoutMs below a day — the acknowledged window stretches to the P1D cap", async () => {
  const engine = await startStalled({ kind: "command", target: "upstream-landed", poll: { timeoutMs: 60_000 } }, "P3D");
  await assertAckWindow(engine, MINUTE, 24 * HOUR);
});

// PR #1663 review: a DIRECT `feature` start bypasses parseFeatureReadiness, so the process entry must
// itself normalise a week-based probeTimeout (FEEL duration() rejects weeks) or the timer never arms.
test("#1393: direct start with probeTimeout P1W — both one-week deadlines still fire", async () => {
  const engine = await startStalled({ kind: "command", target: "upstream-landed" }, "P1W");
  await assertAckWindow(engine, 7 * 24 * HOUR, 7 * 24 * HOUR);
});

test("#1393: direct start with probeTimeout P1WT12H — week+time form normalises too", async () => {
  const engine = await startStalled({ kind: "command", target: "upstream-landed" }, "P1WT12H");
  await assertAckWindow(engine, 180 * HOUR, 180 * HOUR);
});

// PR #1663 review: the engine timer parser accepts week+day combos and surrounding whitespace that
// FEEL duration() rejects, so the entry normaliser must trim and fold weeks AND days (keeping T…).
test("#1393: direct start with probeTimeout P1W2D — week+day form normalises", async () => {
  const engine = await startStalled({ kind: "command", target: "upstream-landed" }, "P1W2D");
  await assertAckWindow(engine, 9 * 24 * HOUR, 9 * 24 * HOUR);
});

test("#1393: direct start with probeTimeout P1W2DT6H — week+day+time form normalises", async () => {
  const engine = await startStalled({ kind: "command", target: "upstream-landed" }, "P1W2DT6H");
  await assertAckWindow(engine, 222 * HOUR, 222 * HOUR);
});

test("#1393: direct start with whitespace-padded probeTimeout ' P3D ' — trimmed", async () => {
  const engine = await startStalled({ kind: "command", target: "upstream-landed" }, " P3D ");
  await assertAckWindow(engine, 72 * HOUR, 72 * HOUR);
});
