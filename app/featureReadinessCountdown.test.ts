// Issue #1386: a feature parked on its readiness gate shows the time LEFT before the bound fires
// (`times out in 2d 23h`), not just the configured bound. feature.bpmn stamps `probeDueAt` on the
// probe loop each time it is entered; `readinessDueAt` reads it back. Process test on the WASM
// engine's fake clock.
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "#test-assert";
import { parseFeatureReadiness } from "./featureReadiness.ts";
import { readinessDueAt, readinessWaitLabel, unmetWaitTimeout } from "./runLookup.ts";

const MODEL = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function parked(probeTimeout: string, input: Record<string, unknown> = {}): Promise<{ engine: WasmEngineClient; pik: string; startedAt: number }> {
  const readiness = parseFeatureReadiness({ blockedOn: ["octo/cat#7"], probeTimeout, ...input }, {});
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "feature.bpmn", content: MODEL, contentType: "text/xml" }]);
  await engine.registerWorker("pr.readiness-probe", () => ({ ready: false }));
  const startedAt = engine.now;
  const created = await engine.createInstance({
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
  return { engine, pik: String(created.processInstanceKey), startedAt };
}

test("#1386: a run parked 1h into a P3D bound reads `times out in 2d 23h` on the engine clock", async () => {
  const { engine, pik, startedAt } = await parked("P3D");
  const due = await readinessDueAt(engine, pik);
  assert(due !== null, "the probe loop stamps its due time");
  // Checked against the engine's OWN clock, not derived from the stamp: the stamp must equal the
  // P3D timer bound from when the loop was entered.
  assertEquals(Date.parse(due), startedAt + 3 * DAY, "the stamp is the P3D bound from loop entry");
  await engine.advanceTime(HOUR);
  assertEquals(await readinessDueAt(engine, pik), due, "the due time is fixed while the loop runs");
  assertEquals(readinessWaitLabel(["octo/cat#7"], "P3D", due, engine.now), "waiting on octo/cat#7 · times out in 2d 23h");
});

test("#1386: mixed bounds — the countdown is to the EARLIEST pending timeout", async () => {
  const { engine, pik, startedAt } = await parked("P3D", {
    readiness: [{ kind: "http", target: "https://example.com/health", poll: { timeoutMs: 60_000 } }],
  });
  const due = await readinessDueAt(engine, pik);
  assert(due !== null, "both probe loops stamp a due time");
  assertEquals(Date.parse(due), startedAt + 60_000, "the 60s http probe escalates first");
});

test("#1386: an incomplete observation falls back to null (the configured-bound label)", async () => {
  const loop = (k: string) => ({ elementId: "preflight-probe-loop", elementInstanceKey: k });
  const stamped = (k: string, value: string) => [{ name: "probeDueAt", scopeKey: k, value }];
  const fake = (rows: unknown[], vars: (k: string) => unknown) =>
    ({
      searchElementInstances: async () => rows,
      searchVariables: async ({ scopeKey }: { scopeKey: string }) => vars(scopeKey),
    }) as unknown as Parameters<typeof readinessDueAt>[0];
  const ok = JSON.stringify("2026-01-01T00:00:00.000Z");
  assertEquals(await readinessDueAt(fake([loop("1")], (k) => stamped(k, ok)), "9"), "2026-01-01T00:00:00.000Z");
  // one loop unstamped
  assertEquals(await readinessDueAt(fake([loop("1"), loop("2")], (k) => (k === "1" ? stamped(k, ok) : [])), "9"), null);
  // one loop's stamp unparseable
  assertEquals(await readinessDueAt(fake([loop("1"), loop("2")], (k) => stamped(k, k === "1" ? ok : '"nope"')), "9"), null);
  // one variable read fails
  assertEquals(
    await readinessDueAt(
      fake([loop("1"), loop("2")], (k) => {
        if (k === "2") throw new Error("boom");
        return stamped(k, ok);
      }),
      "9",
    ),
    null,
  );
  // a full (possibly truncated) element page
  const page = Array.from({ length: 100 }, (_, i) => loop(String(i)));
  assertEquals(await readinessDueAt(fake(page, (k) => stamped(k, ok)), "9"), null);
});

test("#1386: after an acknowledge re-park the countdown restarts", async () => {
  const { engine, pik } = await parked("PT2H");
  const first = await readinessDueAt(engine, pik);
  assert(first !== null, "the first loop stamps its due time");
  await engine.advanceTime(2 * HOUR + 60_000);
  const open = (await engine.openUserTasks()).filter((t) => t.elementId === "readiness-escalation-pf");
  assertEquals(open.length, 1, "the bound fired and escalated");
  await engine.completeUserTask(open[0]?.userTaskKey ?? "", { resolution: "acknowledge" });
  const second = await readinessDueAt(engine, pik);
  assert(second !== null, "the re-parked loop stamps a new due time");
  assertEquals(Date.parse(second) - Date.parse(first), 2 * HOUR + 60_000, "the countdown restarts from the re-park");
});

test("#1386: readinessWaitLabel — countdown, elapsed, and the bound fallback", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  assertEquals(readinessWaitLabel(["o/r#1"], "P3D", "2026-01-01T00:30:00Z", now), "waiting on o/r#1 · times out in 30m");
  assertEquals(readinessWaitLabel(["o/r#1"], "P3D", "2025-12-31T23:00:00Z", now), "waiting on o/r#1 · timing out now");
  assertEquals(readinessWaitLabel(["o/r#1"], "P3D", null, now), "waiting on o/r#1 · times out after 3d");
  assertEquals(readinessWaitLabel(null, "P3D", "2026-01-01T00:30:00Z", now), null);
});

test("#1403: the fallback bound is the EARLIEST unmet probe's own timeout, not the longest", () => {
  const slow = { kind: "command", poll: { timeoutMs: 3 * 86_400_000 } };
  const fast = { kind: "http", poll: { timeoutMs: 60_000 } };
    assertEquals(readinessWaitLabel(["o/a#1", "o/b#2"], unmetWaitTimeout([slow, fast], "P3D"), null), "waiting on o/a#1, o/b#2 · times out after 1m");
  assertEquals(unmetWaitTimeout([slow, { kind: "http" }], "P3D"), "P3D");
  assertEquals(unmetWaitTimeout(null, "P3D"), "P3D");
});
