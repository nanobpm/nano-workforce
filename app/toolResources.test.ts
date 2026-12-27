import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentHistoryRecord } from "@nanobpm/urban";
import {
  effectiveCores,
  MIB_MS_PER_GIB_S,
  parseBashToolResources,
  parseMemorySample,
  parseToolResourcesObject,
  summariseToolResources,
  TOOL_RESOURCES_KIND_V1,
} from "./toolResources.ts";

// Wire-shaped synthetic fixtures: one Bash TOOL_RESULT history item as the engine returns it.
let seq = 0;
function result(content: AgentHistoryRecord["content"], toolName = "bash", role: AgentHistoryRecord["role"] = "TOOL_RESULT"): AgentHistoryRecord {
  seq += 1;
  return {
    historyItemKey: `h${seq}`,
    agentInstanceKey: "A1",
    loopIteration: 1,
    role,
    content,
    toolCalls: [{ toolCallId: `c${seq}`, toolName, arguments: {} }],
    commitStatus: "COMMITTED",
  };
}
const text = (t: string) => ({ contentType: "TEXT" as const, text: t });
const obj = (o: unknown) => ({ contentType: "OBJECT" as const, object: o });
const v1 = (extra: Record<string, unknown> = {}) =>
  obj({ kind: TOOL_RESOURCES_KIND_V1, wallUs: 2_000_000, userUs: 2_500_000, systemUs: 500_000, maxRssBytes: 104_857_600, ...extra });

test("a successful Bash result yields allowlisted counters with cpu = user + system", () => {
  const p = parseBashToolResources(result([text("ok"), v1({ command: "npm test", env: { SECRET: "x" } })]));
  assert.deepEqual(p, {
    status: "measured",
    measurement: { wallUs: 2_000_000, userUs: 2_500_000, systemUs: 500_000, maxRssBytes: 104_857_600, cpuUs: 3_000_000, memory: { state: "none" } },
  });
  if (p.status === "measured") assert.equal(effectiveCores(p.measurement), 1.5);
});

test("a failed command is still measured", () => {
  const p = parseBashToolResources(result([text("Error: exit code 1"), v1()]));
  assert.equal(p.status, "measured");
});

test("valid zeros are measured, and effective cores never divides by zero", () => {
  const p = parseBashToolResources(result([text(""), v1({ wallUs: 0, userUs: 0, systemUs: 0, maxRssBytes: 0 })]));
  assert.equal(p.status, "measured");
  if (p.status === "measured") {
    assert.equal(p.measurement.cpuUs, 0);
    assert.equal(effectiveCores(p.measurement), null);
  }
});

test("an old worker (no block) is unmeasured: absent, not zero", () => {
  assert.deepEqual(parseBashToolResources(result([text("ok")])), { status: "unmeasured", reason: "absent" });
  assert.deepEqual(parseBashToolResources(result([])), { status: "unmeasured", reason: "absent" });
});

test("unrelated objects are ignored; only the terminal block counts", () => {
  assert.deepEqual(parseBashToolResources(result([text("ok"), obj({ kind: "other" })])), { status: "unmeasured", reason: "absent" });
  assert.deepEqual(parseBashToolResources(result([v1(), text("trailing")])), { status: "unmeasured", reason: "absent" });
  assert.equal(parseToolResourcesObject({ kind: "other" }), null);
  assert.equal(parseToolResourcesObject("nano.toolResources.v1"), null);
});

test("an unknown version is distinct from absent", () => {
  assert.deepEqual(parseBashToolResources(result([obj({ kind: "nano.toolResources.v2", wallUs: 1 })])), {
    status: "unmeasured",
    reason: "unknown_version",
  });
});

test("malformed numbers are unmeasured: malformed", () => {
  for (const bad of [-1, 1.5, "10", null, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
    assert.deepEqual(parseBashToolResources(result([v1({ userUs: bad })])), { status: "unmeasured", reason: "malformed" }, String(bad));
  }
  const { maxRssBytes: _drop, ...missing } = { kind: TOOL_RESOURCES_KIND_V1, wallUs: 1, userUs: 1, systemUs: 1, maxRssBytes: 1 };
  assert.deepEqual(parseBashToolResources(result([obj(missing)])), { status: "unmeasured", reason: "malformed" });
  // user + system overflowing a safe integer cannot be represented exactly.
  const huge = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(parseBashToolResources(result([v1({ userUs: huge, systemUs: huge })])), { status: "unmeasured", reason: "malformed" });
});

test("non-Bash results and non-TOOL_RESULT items are not applicable", () => {
  assert.deepEqual(parseBashToolResources(result([v1()], "read_file")), { status: "not_applicable" });
  assert.deepEqual(parseBashToolResources(result([v1()], "bash", "ASSISTANT")), { status: "not_applicable" });
  assert.equal(parseBashToolResources(result([v1()], "Bash")).status, "measured");
});

test("summaries add CPU, take the max RSS peak and keep coverage separate", () => {
  const recs = [
    result([v1({ wallUs: 10, userUs: 3, systemUs: 1, maxRssBytes: 100 })]),
    result([v1({ wallUs: 20, userUs: 5, systemUs: 2, maxRssBytes: 300 })]),
    result([text("old worker")]),
    result([obj({ kind: "nano.toolResources.v9" })]),
    result([v1({ wallUs: "x" })]),
    result([v1()], "grep"),
  ];
  assert.deepEqual(summariseToolResources(recs.map(parseBashToolResources)), {
    measured: 2,
    unmeasured: { absent: 1, unknown_version: 1, malformed: 1 },
    wallUs: 30,
    cpuUs: 11,
    peakMaxRssBytes: 300,
  });
  assert.equal(summariseToolResources([]).peakMaxRssBytes, null);
});

// Issue #1825: the optional memorySample of nano-coder #601.
const SAMPLE = { version: 1, rssMiBMs: 2_048_000, coveredMs: 2000, sampleCount: 20, intervalMs: 100, scope: "process-tree", partial: false };

test("a valid memory sample yields only allowlisted counters", () => {
  const p = parseBashToolResources(result([v1({ memorySample: { ...SAMPLE, samples: [1, 2, 3], pids: [42] } })]));
  assert.equal(p.status, "measured");
  if (p.status !== "measured") return;
  assert.deepEqual(p.measurement.memory, { state: "sampled", sample: { rssMiBMs: 2_048_000, coveredMs: 2000, sampleCount: 20, intervalMs: 100, partial: false } });
  assert.equal(2_048_000 / MIB_MS_PER_GIB_S, 2); // 2 GiB·s
});

test("a partial sample is kept and labelled partial", () => {
  assert.equal(parseMemorySample({ ...SAMPLE, partial: true }).state, "partial");
});

test("an invalid or unknown-version sample never invalidates CPU/RSS", () => {
  const bad = [
    { ...SAMPLE, rssMiBMs: -1 },
    { ...SAMPLE, rssMiBMs: 1.5 },
    { ...SAMPLE, intervalMs: 0 },
    { ...SAMPLE, coveredMs: 0 },
    { ...SAMPLE, sampleCount: 0 },
    { ...SAMPLE, rssMiBMs: 0, coveredMs: 0, sampleCount: 0 },
    { ...SAMPLE, rssMiBMs: 0, coveredMs: 0, sampleCount: 0, partial: true },
    { ...SAMPLE, scope: "host" },
    { ...SAMPLE, partial: "no" },
    { ...SAMPLE, version: "1" },
    "nope",
  ];
  for (const memorySample of bad) {
    const p = parseBashToolResources(result([v1({ memorySample })]));
    assert.equal(p.status, "measured");
    if (p.status === "measured") {
      assert.equal(p.measurement.memory.state, "malformed");
      assert.equal(p.measurement.cpuUs, 3_000_000);
      assert.equal(p.measurement.maxRssBytes, 104_857_600);
    }
  }
  assert.equal(parseMemorySample({ ...SAMPLE, version: 2 }).state, "unknown_version");
  assert.equal(parseMemorySample(undefined).state, "none");
  assert.equal(parseMemorySample(null).state, "none");
});
