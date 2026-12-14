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
