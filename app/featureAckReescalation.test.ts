// Issue #1376: after an operator ACKNOWLEDGES a stalled feature-preflight probe, (1) the last-attempt
// empirical verification (capability `verifyCommand`) keeps running on the probe's OWN bound rather than
// waiting out the up-to-a-day re-escalation window, and (2) the preflight re-escalates AT ONCE when the
// upstream issue/PR closes without a matching release. Process tests on the WASM engine's fake clock.
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assertEquals } from "#test-assert";

const MODEL = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

interface Probe {
  lastAttempts: number;
  /** The upstream issue/PR state the probe reports: "" = unread or the read failed (unknown). */
  upstream: "open" | "closed" | "";
  /** Whether the stub reads upstream only when the real worker would (acknowledged or last attempt). */
  realGating?: boolean;
  /** The last-attempt (verifyCommand) fallback succeeds. */
  fallbackReady?: boolean;
  /** verifyAtBound marker seen on each last attempt. */
  verifyMarkers?: unknown[];
}

async function open(engine: WasmEngineClient): Promise<string[]> {
  return (await engine.openUserTasks()).filter((t) => t.elementId === "readiness-escalation-pf").map((t) => t.userTaskKey);
}

async function startStalled(state: Probe): Promise<WasmEngineClient> {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "feature.bpmn", content: MODEL, contentType: "text/xml" }]);
  await engine.registerWorker("pr.readiness-probe", (job) => {
    if (job.variables.lastAttempt === true) {
      state.lastAttempts += 1;
      state.verifyMarkers?.push(job.variables.verifyAtBound);
      if (state.fallbackReady === true) return { ready: true, upstreamState: state.upstream };
    }
    const reads = state.realGating !== true || job.variables.lastAttempt === true || job.variables.readinessResolution === "acknowledge";
    return { ready: false, upstreamState: reads ? state.upstream : "" };
  });
  await engine.createInstance({
    processDefinitionId: "feature",
    awaitCompletion: false,
    variables: {
      featureKey: "octo/cat#1",
      readinessProbes: [{ kind: "capability", target: "github-releases:octo/up", onTimeout: "escalate", poll: { timeoutMs: 10 * MINUTE } }],
      probeTimeout: "P3D",
      probePollEvery: "PT1M",
      gateKey: "feature-readiness:octo/cat#1",
      resolvedArtifacts: null,
      escalationAssignee: null,
    },
  });
  return engine;
}

/** Advance the fake clock minute by minute so timers re-armed inside the window fire too. */
async function advance(engine: WasmEngineClient, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= MINUTE) await engine.advanceTime(Math.min(MINUTE, left));
}

/** Escalate on the probe's 10-minute bound, then acknowledge. */
async function escalateAndAck(engine: WasmEngineClient): Promise<void> {
  await engine.advanceTime(11 * MINUTE);
  const first = await open(engine);
  assertEquals(first.length, 1, "the stalled probe escalates on its own bound");
  await engine.completeUserTask(first[0] ?? "", { resolution: "acknowledge" });
}

test("#1376: acknowledged — verification keeps the probe's own cadence, re-escalation stays at P1D", async () => {
  const state: Probe = { lastAttempts: 0, upstream: "open" };
  const engine = await startStalled(state);
  await escalateAndAck(engine);
  const before = state.lastAttempts;
  await advance(engine, HOUR);
  assertEquals((await open(engine)).length, 0, "verification never re-escalates inside the window");
  assertEquals(state.lastAttempts - before >= 5, true, `verifyCommand runs every probe bound (ran ${state.lastAttempts - before}x in an hour)`);
  await engine.advanceTime(23 * HOUR + 2 * MINUTE);
  assertEquals((await open(engine)).length, 1, "the separate re-escalation timer still fires after P1D");
});

test("#1376: acknowledged — an upstream closing without a matching release re-escalates at once", async () => {
  const state: Probe = { lastAttempts: 0, upstream: "open" };
  const engine = await startStalled(state);
  await escalateAndAck(engine);
  await engine.advanceTime(5 * MINUTE);
  assertEquals((await open(engine)).length, 0, "still parked while the upstream is open");
  state.upstream = "closed";
  await engine.advanceTime(2 * MINUTE);
  assertEquals((await open(engine)).length, 1, "the upstream closure re-escalates within a poll");
});

test("#1376: an upstream closure runs the final verifyCommand attempt before re-escalating; a passing fallback settles", async () => {
  const state: Probe = { lastAttempts: 0, upstream: "open", verifyMarkers: [] };
  const engine = await startStalled(state);
  await escalateAndAck(engine);
  await engine.advanceTime(5 * MINUTE);
  const before = state.lastAttempts;
  state.upstream = "closed";
  state.fallbackReady = true;
  await engine.advanceTime(2 * MINUTE);
  assertEquals(state.lastAttempts - before, 1, "the closure routes through the last-attempt probe");
  assertEquals(state.verifyMarkers?.at(-1), false, "a closure-driven last attempt is a real escalation check, not a silent verify");
  assertEquals((await open(engine)).length, 0, "a passing verifyCommand fallback never re-escalates");
  await advance(engine, 30 * MINUTE);
  assertEquals((await open(engine)).length, 0, "the preflight settled; nothing re-escalates later");
});

test("#1376: an upstream ALREADY closed when acknowledged does not re-escalate immediately", async () => {
  const state: Probe = { lastAttempts: 0, upstream: "closed" };
  const engine = await startStalled(state);
  await escalateAndAck(engine);
  await engine.advanceTime(HOUR);
  assertEquals((await open(engine)).length, 0, "the operator acknowledged the closed upstream; wait for the window");
  await engine.advanceTime(23 * HOUR + 2 * MINUTE);
  assertEquals((await open(engine)).length, 1, "the re-escalation window still bounds it");
});

test("#1376: an upstream that closed WHILE the escalation task was open re-escalates on the first acknowledged poll", async () => {
  const state: Probe = { lastAttempts: 0, upstream: "open" };
  const engine = await startStalled(state);
  await engine.advanceTime(11 * MINUTE);
  const first = await open(engine);
  assertEquals(first.length, 1, "the stalled probe escalates with the upstream observed open");
  state.upstream = "closed";
  await engine.completeUserTask(first[0] ?? "", { resolution: "acknowledge" });
  await engine.advanceTime(2 * MINUTE);
  assertEquals((await open(engine)).length, 1, "the baseline is the escalating probe's fresh read, so the closure is new");
});

test("#1376: an upstream reopened and closed again after the acknowledgement re-escalates", async () => {
  const state: Probe = { lastAttempts: 0, upstream: "closed" };
  const engine = await startStalled(state);
  await escalateAndAck(engine);
  await engine.advanceTime(5 * MINUTE);
  assertEquals((await open(engine)).length, 0, "the acknowledged closure stays quiet");
  state.upstream = "open";
  await engine.advanceTime(2 * MINUTE);
  assertEquals((await open(engine)).length, 0, "reopened: still parked");
  state.upstream = "closed";
  await engine.advanceTime(2 * MINUTE);
  assertEquals((await open(engine)).length, 1, "the NEW closure re-escalates within a poll");
});

test("#1376: a FAILED upstream read keeps the acknowledged closure baseline (closed → unknown → closed stays quiet)", async () => {
  const state: Probe = { lastAttempts: 0, upstream: "closed" };
  const engine = await startStalled(state);
  await escalateAndAck(engine);
  await engine.advanceTime(3 * MINUTE);
  state.upstream = "";
  await engine.advanceTime(2 * MINUTE);
  assertEquals((await open(engine)).length, 0, "an unreadable upstream is not an observed reopening");
  state.upstream = "closed";
  await engine.advanceTime(3 * MINUTE);
  assertEquals((await open(engine)).length, 0, "the same acknowledged closure must not re-escalate");
});

test("#1376: acknowledging after an escalation recheck keeps the confirmed closed baseline", async () => {
  const state: Probe = { lastAttempts: 0, upstream: "closed", realGating: true };
  const engine = await startStalled(state);
  await engine.advanceTime(11 * MINUTE);
  const first = await open(engine);
  assertEquals(first.length, 1, "escalated with the upstream observed closed");
  await advance(engine, 12 * MINUTE);
  const tasks = await open(engine);
  await engine.completeUserTask(tasks[0] ?? "", { resolution: "acknowledge" });
  await engine.advanceTime(5 * MINUTE);
  assertEquals((await open(engine)).length, 0, "a skipped recheck read must not overwrite the confirmed closed state");
});

// Review on #1750: the closure flags must be LOCAL to each preflight MI child. With two prerequisites,
// an open sibling's poll must never clear another child's acknowledged-closure baseline.
test("#1376: two prerequisites — an open sibling never clears another child's acknowledged closure", async () => {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "feature.bpmn", content: MODEL, contentType: "text/xml" }]);
  const upstream: Record<string, "open" | "closed"> = { "octo/up": "closed", "octo/other": "open" };
  await engine.registerWorker("pr.readiness-probe", (job) => {
    const probe = job.variables.probe;
    const target = typeof probe === "object" && probe !== null && "target" in probe ? String(probe.target) : "";
    const repo = target.replace("github-releases:", "");
    return { ready: false, upstreamState: upstream[repo] ?? "" };
  });
  const probe = (repo: string) => ({ kind: "capability", target: `github-releases:${repo}`, onTimeout: "escalate", poll: { timeoutMs: 10 * MINUTE } });
  await engine.createInstance({
    processDefinitionId: "feature",
    awaitCompletion: false,
    variables: {
      featureKey: "octo/cat#1",
      readinessProbes: [probe("octo/up"), probe("octo/other")],
      probeTimeout: "P3D",
      probePollEvery: "PT1M",
      gateKey: "feature-readiness:octo/cat#1",
      resolvedArtifacts: null,
      escalationAssignee: null,
    },
  });
  await engine.advanceTime(11 * MINUTE);
  const tasks = await open(engine);
  assertEquals(tasks.length, 2, "both prerequisites escalate");
  for (const key of tasks) await engine.completeUserTask(key, { resolution: "acknowledge" });
  await advance(engine, 30 * MINUTE);
  assertEquals((await open(engine)).length, 0, "the acknowledged closed upstream stays quiet despite the open sibling");
  upstream["octo/other"] = "closed";
  await advance(engine, 3 * MINUTE);
  assertEquals((await open(engine)).length, 1, "the sibling's own new closure re-escalates only that child");
});

// Review on #1750: a FAILED initial read is unknown, not confirmed open. Acknowledging over an unknown
// state must not baseline it as open, or the first successful `closed` read re-escalates an existing
// closure and bypasses the quiet window.
test("#1376: a failed initial read acknowledged then read closed stays quiet (unknown is not open)", async () => {
  const state: Probe = { lastAttempts: 0, upstream: "" };
  const engine = await startStalled(state);
  await escalateAndAck(engine);
  await engine.advanceTime(3 * MINUTE);
  state.upstream = "closed";
  await engine.advanceTime(3 * MINUTE);
  assertEquals((await open(engine)).length, 0, "the first confirmed read is closed: no observed open → closed transition");
  state.upstream = "open";
  await engine.advanceTime(2 * MINUTE);
  state.upstream = "closed";
  await engine.advanceTime(2 * MINUTE);
  assertEquals((await open(engine)).length, 1, "a confirmed open → closed transition still re-escalates");
});
