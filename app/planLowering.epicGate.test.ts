// Issue #1409: the epic dependency gate a follow-up joining an epic inherits.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { PlanDep } from "./plan.ts";
import { withEpicGate } from "./planLowering.ts";

const edge: PlanDep = { plan_key: "o/r#50", depends_on_plan_key: "p/q#40", package: "@p/pkg", capability_ref: "p/q#40", created_at: "t" };
const own = { probes: [], probeTimeout: null, probePollEvery: null };

test("#1409 withEpicGate: a root epic (no inbound edge) leaves the readiness untouched", () => {
  assertEquals(withEpicGate(own, "o/r#50", []), own);
});

test("#1409 withEpicGate: an epic's inbound edges become capability probes with a bound", () => {
  const r = withEpicGate(own, "o/r#50", [edge], {});
  assertEquals(r.probes.length, 1);
  assertEquals(r.probes[0]?.kind, "capability");
  assertEquals(r.probes[0]?.target, "github-releases:p/q");
  assertEquals(typeof r.probeTimeout, "string");
  assertEquals(typeof r.probePollEvery, "string");
});

test("#1409 withEpicGate: keeps the follow-up's own probes and the LONGER bound", () => {
  const mine = { kind: "command", target: "true" } as const;
  const r = withEpicGate({ probes: [mine], probeTimeout: "P400D", probePollEvery: "PT1S" }, "o/r#50", [edge], {});
  assertEquals(r.probes.length, 2);
  assertEquals(r.probeTimeout, "P400D");
  assertEquals(r.probePollEvery, "PT1S");
});

test("#1409 withEpicGate: compares week/month/year bounds through the canonical grammar (P1W outlasts P3D)", () => {
  const r = withEpicGate(own, "o/r#50", [edge], { NANO_READINESS_POLL_TIMEOUT: "P1W" });
  const gateTimeout = r.probeTimeout;
  const mixed = withEpicGate({ probes: [], probeTimeout: "P3D", probePollEvery: null }, "o/r#50", [edge], { NANO_READINESS_POLL_TIMEOUT: "P1W" });
  assertEquals(gateTimeout, "P1W");
  assertEquals(mixed.probeTimeout, "P1W");
  const own1Y = withEpicGate({ probes: [], probeTimeout: "P1Y", probePollEvery: null }, "o/r#50", [edge], { NANO_READINESS_POLL_TIMEOUT: "P1W" });
  assertEquals(own1Y.probeTimeout, "P365D");
});
