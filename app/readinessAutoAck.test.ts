// Issue #1637: the readiness auto-acknowledge never submits anything but `acknowledge`, and only on a passing probe.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { hasSelfRecheckLoop, isReadinessAutoAckEligible, READINESS_ESCALATION_WAIT_ELEMENT, READINESS_AUTO_ACK_RESOLUTION, readEscalatedProbe } from "./readinessAutoAck.ts";
import { isDestructiveOption, isStewardAnswerableElement } from "./escalationSteward.ts";

test("readiness auto-ack: the only resolution is acknowledge, never abandon; the agent still cannot answer it", () => {
  assertEquals(READINESS_AUTO_ACK_RESOLUTION, "acknowledge");
  assertEquals(isDestructiveOption(READINESS_AUTO_ACK_RESOLUTION), false);
  assertEquals(isStewardAnswerableElement("readiness-escalation-pf"), false);
});

test("readiness auto-ack eligibility: opt-in, element, age and claim", () => {
  const at = Date.parse("2026-12-20T00:10:00Z");
  const row = { user_task_key: "U", element_id: "readiness-escalation-pf", created_at: "2026-12-20T00:00:00Z" };
  const base = { optedIn: true, minAgeMs: 60_000, claimedUserTaskKeys: new Set<string>(), at };
  assertEquals(isReadinessAutoAckEligible(row, base), true);
  assertEquals(isReadinessAutoAckEligible(row, { ...base, optedIn: false }), false);
  assertEquals(isReadinessAutoAckEligible({ ...row, element_id: "readiness-escalation" }, base), false);
  assertEquals(isReadinessAutoAckEligible(row, { ...base, minAgeMs: 3_600_000 }), false);
  assertEquals(isReadinessAutoAckEligible(row, { ...base, claimedUserTaskKeys: new Set(["U"]) }), false);
});

test("readEscalatedProbe: prefers escalatedProbe, falls back to probe, reads clipped values in full", async () => {
  const vars: Record<string, { value: string; isTruncated: boolean }> = { probe: { value: "", isTruncated: true } };
  const engine = {
    searchVariables: (q: { name?: string }) => {
      const v = q.name ? vars[q.name] : undefined;
      return Promise.resolve(v ? [{ variableKey: `k-${q.name}`, name: q.name ?? "", value: v.value, isTruncated: v.isTruncated, scopeKey: "s", processInstanceKey: "P" }] : []);
    },
  };
  const row = { user_task_key: "U", process_key: "P" };
  assertEquals(await readEscalatedProbe(engine as never, row, () => Promise.resolve('{"kind":"issue"}')), { kind: "issue" });
  vars.escalatedProbe = { value: '{"kind":"pr"}', isTruncated: false };
  assertEquals(await readEscalatedProbe(engine as never, row, () => Promise.resolve(undefined)), { kind: "pr" });
  assertEquals(await readEscalatedProbe(engine as never, { ...row, process_key: null }, () => Promise.resolve(undefined)), undefined);
});

test("hasSelfRecheckLoop: true only when the run has an ACTIVE readiness-escalation-wait (issue #1431)", async () => {
  const calls: unknown[] = [];
  const engine = (hits: number) => ({
    searchElementInstances: (q: unknown) => {
      calls.push(q);
      return Promise.resolve(Array.from({ length: hits }, () => ({})));
    },
  });
  assertEquals(await hasSelfRecheckLoop(engine(1) as never, { process_key: "PI" }), true);
  assertEquals(calls[0], { processInstanceKey: "PI", elementId: READINESS_ESCALATION_WAIT_ELEMENT, state: "ACTIVE" });
  assertEquals(await hasSelfRecheckLoop(engine(0) as never, { process_key: "PI" }), false, "an older pinned definition");
  assertEquals(await hasSelfRecheckLoop(engine(1) as never, { process_key: " " }), false, "no run key");
});
