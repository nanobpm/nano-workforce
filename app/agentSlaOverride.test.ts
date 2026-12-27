// Issue #1160: per-run agent SLA override — precedence (explicit > label > default), validation and cap.
import { DEFAULT_AGENT_SLA_TIMEOUT } from "./agentSla.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_SLA_TIMEOUT,
  describeAgentSlaSource,
  InvalidAgentSlaOverrideError,
  MAX_AGENT_SLA_OVERRIDE,
  parseAgentSlaOverride,
  resolveAgentSla,
  SIZE_LABEL_AGENT_SLA,
} from "./agentSla.ts";
import { isoDurationToMs } from "./reviewWait.ts";

test("precedence: explicit beats a size label and the default", () => {
  assert.deepEqual(resolveAgentSla({ explicit: "PT6H", labels: ["size:large"] }), { timeout: "PT6H", source: "explicit" });
});

test("precedence: a size label beats the default when no explicit value is given", () => {
  assert.deepEqual(resolveAgentSla({ labels: ["bug", "Size:Large"] }), { timeout: "PT4H", source: "label:size:large" });
  assert.deepEqual(resolveAgentSla({ explicit: "  ", labels: ["size:large"] }), { timeout: "PT4H", source: "label:size:large" });
});

test("precedence: no explicit value and no size label ⇒ the global default", () => {
  assert.deepEqual(resolveAgentSla({ labels: ["bug"] }), { timeout: AGENT_SLA_TIMEOUT, source: "default" });
  assert.deepEqual(resolveAgentSla({}), { timeout: AGENT_SLA_TIMEOUT, source: "default" });
  assert.deepEqual(resolveAgentSla({ fallback: "PT1H", labels: null }), { timeout: "PT1H", source: "default" });
});

test("validation: absent/blank is no override; a valid duration is normalised", () => {
  assert.equal(parseAgentSlaOverride(undefined), null);
  assert.equal(parseAgentSlaOverride(null), null);
  assert.equal(parseAgentSlaOverride(""), null);
  assert.equal(parseAgentSlaOverride(" pt4h "), "PT4H");
  assert.equal(parseAgentSlaOverride("PT90M"), "PT90M");
});

test("validation: malformed, non-string and zero values are rejected", () => {
  for (const bad of ["4h", "PT", "garbage", "PT0S", 4, true]) {
    assert.throws(() => parseAgentSlaOverride(bad), InvalidAgentSlaOverrideError, String(bad));
  }
});

test("cap: the maximum is accepted, anything above it is rejected with a clear error", () => {
  assert.equal(parseAgentSlaOverride(MAX_AGENT_SLA_OVERRIDE), MAX_AGENT_SLA_OVERRIDE);
  assert.throws(() => parseAgentSlaOverride("PT8H1M"), /exceeds the maximum per-run agent SLA PT8H/);
  assert.throws(() => parseAgentSlaOverride("P1D"), InvalidAgentSlaOverrideError);
  assert.throws(() => resolveAgentSla({ explicit: "PT9H", labels: ["size:large"] }), InvalidAgentSlaOverrideError);
});

test("every size label maps to a valid duration within the cap", () => {
  for (const [label, timeout] of Object.entries(SIZE_LABEL_AGENT_SLA)) {
    assert.equal(parseAgentSlaOverride(timeout), timeout, label);
    assert.ok(isoDurationToMs(timeout, "PT0S") > isoDurationToMs(DEFAULT_AGENT_SLA_TIMEOUT, "PT0S"), label);
  }
});

test("describeAgentSlaSource names each source", () => {
  assert.equal(describeAgentSlaSource("explicit"), "set explicitly for this run");
  assert.equal(describeAgentSlaSource("label:size:large"), "from the size:large label");
  assert.equal(describeAgentSlaSource("default"), "the global default");
});

test("the SLA escalation text names the effective SLA's source", async () => {
  const { buildAgentSlaEscalationReason } = await import("./agentSlaEscalation.ts");
  const base = { jobType: "senior:feature", sla: "PT4H", activation: null, now: "2026-01-01T04:00:00Z", recovery: "Answer." };
  assert.match(buildAgentSlaEscalationReason({ ...base, source: "label:size:large" }), /\(SLA PT4H ≈ 4h, from the size:large label\)/);
  assert.match(buildAgentSlaEscalationReason({ ...base, source: "explicit" }), /\(SLA PT4H ≈ 4h, set explicitly for this run\)/);
  assert.match(buildAgentSlaEscalationReason(base), /\(SLA PT4H ≈ 4h\)/);
});

test("resolveRunAgentSla: shared door resolution — explicit skips labels, label applies, default is null", async () => {
  const { resolveRunAgentSla } = await import("./agentSla.ts");
  let fetched = 0;
  const labels = async () => { fetched++; return ["size:large"]; };
  assert.deepEqual(await resolveRunAgentSla("PT6H", labels), { timeout: "PT6H", source: "explicit" });
  assert.equal(fetched, 0);
  assert.deepEqual(await resolveRunAgentSla(undefined, labels), { timeout: "PT4H", source: "label:size:large" });
  assert.equal(await resolveRunAgentSla(undefined, async () => ["bug"]), null);
  await assert.rejects(resolveRunAgentSla("nope", labels));
});

test("resolveAgentSla ignores labels that name inherited Object properties (PR #1163 review)", () => {
  for (const label of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    assert.deepEqual(resolveAgentSla({ labels: [label], fallback: "PT2H" }), { timeout: "PT2H", source: "default" });
  }
  assert.deepEqual(resolveAgentSla({ labels: ["constructor", "size:large"] }), { timeout: "PT4H", source: "label:size:large" });
});

// Issue #1336: per-job-type default — explicit > label > per-type > global, and the cap.
test("per-type: senior:feature gets its own default; other job types keep the global one", async () => {
  const { agentSlaForJobType, DEFAULT_FEATURE_AGENT_SLA_TIMEOUT, featureAgentSlaTimeout } = await import("./agentSla.ts");
  const types = { "senior:feature": "PT3H" };
  assert.equal(DEFAULT_FEATURE_AGENT_SLA_TIMEOUT, "PT6H");
  assert.deepEqual(resolveAgentSla({ jobType: "senior:feature", typeDefaults: types }), { timeout: "PT3H", source: "type:senior:feature" });
  assert.deepEqual(resolveAgentSla({ jobType: "senior:review", typeDefaults: types }), { timeout: AGENT_SLA_TIMEOUT, source: "default" });
  assert.deepEqual(resolveAgentSla({ labels: ["size:large"], jobType: "senior:feature", typeDefaults: types }), { timeout: "PT4H", source: "label:size:large" });
  assert.deepEqual(resolveAgentSla({ explicit: "PT1H", jobType: "senior:feature", typeDefaults: types }), { timeout: "PT1H", source: "explicit" });
  // Prototype keys never resolve as a job type.
  assert.equal(resolveAgentSla({ jobType: "constructor", typeDefaults: types }).source, "default");
  // Deriving the implement budget from a resolved run.
  assert.deepEqual(agentSlaForJobType({ timeout: "PT2H", source: "default" }, "senior:feature", types), { timeout: "PT3H", source: "type:senior:feature" });
  assert.deepEqual(agentSlaForJobType({ timeout: "PT5H", source: "explicit" }, "senior:feature", types), { timeout: "PT5H", source: "explicit" });
  assert.deepEqual(agentSlaForJobType({ timeout: "PT4H", source: "label:size:large" }, "senior:feature", types), { timeout: "PT4H", source: "label:size:large" });
  assert.deepEqual(agentSlaForJobType({ timeout: "PT2H", source: "default" }, "senior:merge", types), { timeout: "PT2H", source: "default" });
  // Env validation: valid wins; malformed, zero and above-cap fall back to the default.
  assert.equal(featureAgentSlaTimeout(" pt5h "), "PT5H");
  for (const bad of [undefined, "", "garbage", "PT0S", "PT9H"]) assert.equal(featureAgentSlaTimeout(bad), "PT6H", String(bad));
  assert.match(describeAgentSlaSource("type:senior:feature"), /senior:feature job-type default \(type:senior:feature\)/);
});

// Issue #891: ceilings per job type; a size label only ever adds room.
test("#891 NANO_PR_AGENT_CEILINGS: valid entries apply, malformed ones are ignored", async () => {
  const { parseAgentCeilings } = await import("./agentSla.ts");
  assert.deepEqual({ ...parseAgentCeilings("senior:plan=PT3H, senior:pr-review=pt90m") }, { "senior:plan": "PT3H", "senior:pr-review": "PT90M" });
  assert.deepEqual({ ...parseAgentCeilings("senior:plan, =PT1H, a=soon, b=PT0S, c=PT9H, d=PT1H") }, { d: "PT1H" });
  assert.deepEqual({ ...parseAgentCeilings(undefined) }, {});
});

test("#891 a size label never shortens the job type's own ceiling; an explicit limit may", async () => {
  const { agentSlaForJobType } = await import("./agentSla.ts");
  const types = { "senior:feature": "PT6H" };
  const typed = { timeout: "PT6H", source: "type:senior:feature" };
  assert.deepEqual(resolveAgentSla({ labels: ["size:large"], jobType: "senior:feature", typeDefaults: types }), typed);
  assert.deepEqual(agentSlaForJobType({ timeout: "PT4H", source: "label:size:large" }, "senior:feature", types), typed);
  assert.deepEqual(agentSlaForJobType({ timeout: "PT4H", source: "explicit" }, "senior:feature", types), { timeout: "PT4H", source: "explicit" });
});

test("#891 a raised default reaches runs in flight; explicit and longer limits stand", async () => {
  const { currentCeiling, featureAgentSlaTimeout } = await import("./agentSla.ts");
  const live = featureAgentSlaTimeout(process.env.NANO_PR_AGENT_SLA_TIMEOUT_FEATURE);
  assert.equal(currentCeiling("PT1H", "type:senior:feature", "senior:feature"), live);
  assert.equal(currentCeiling("PT9H", "type:senior:feature", "senior:feature", { "senior:feature": "PT6H" }), "PT9H");
  assert.equal(currentCeiling("PT1H", "explicit", "senior:feature"), "PT1H");
  assert.equal(currentCeiling("PT1H", "label:size:large", "senior:feature"), "PT1H");
});

test("#891 a typed job on a frozen generic default gets its configured ceiling, shorter or longer", async () => {
  const { AGENT_SLA_TIMEOUT, currentCeiling } = await import("./agentSla.ts");
  // merge-loop maps the generic run value onto fix-ci: a shorter per-type ceiling still applies.
  assert.equal(currentCeiling("PT2H", "default", "senior:fix-ci", { "senior:fix-ci": "PT90M" }), "PT90M");
  assert.equal(currentCeiling("PT2H", "default", "senior:retro", { "senior:retro": "PT4H" }), "PT4H");
  // No per-type ceiling: the frozen default is never lowered under a running job.
  assert.equal(currentCeiling("PT9H", "default", "senior:retro", {}), "PT9H");
  // No provenance (a delivery node's own nodeTimeout) stands.
  assert.equal(currentCeiling("PT1H", null, "senior:feature", { "senior:feature": "PT6H" }), "PT1H");
  assert.equal(currentCeiling("PT0S", "default", "senior:retro", {}), AGENT_SLA_TIMEOUT);
});
