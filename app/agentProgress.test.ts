// Issue #891: what counts as progress of a relayed agent job.
import { test } from "node:test";
import { TRANSCRIPT_EVENT_MARKER, TRANSCRIPT_EVENT_VERSION } from "@nanobpm/agentic/transcript";
import { assertEquals } from "#test-assert";
import { LOOP_REPEAT_THRESHOLD } from "./agentBudgets.ts";
import { type AgentJobProgress, AgentProgressTracker, observedProgressAt } from "./agentProgress.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const call = (id: string, args: unknown) => JSON.stringify({ [TRANSCRIPT_EVENT_MARKER]: TRANSCRIPT_EVENT_VERSION, kind: "tool-call", callId: id, name: "bash", args });
const result = (id: string, content: string) => JSON.stringify({ [TRANSCRIPT_EVENT_MARKER]: TRANSCRIPT_EVENT_VERSION, kind: "tool-result", callId: id, ok: true, content });

test("#891 any transcript output is progress; lifecycle frames and blank chunks are not", () => {
  const t = new AgentProgressTracker();
  t.observe("w", "1", "thinking", at(1));
  t.observe("w", "1", JSON.stringify({ [TRANSCRIPT_EVENT_MARKER]: TRANSCRIPT_EVENT_VERSION, kind: "lifecycle", phase: "open" }), at(5));
  t.observe("w", "1", "\n", at(6));
  assertEquals(t.get("1")?.progressAt, at(1));
  t.observe("w", "1", "more", at(7));
  assertEquals(t.get("1")?.progressAt, at(7));
});

test("#891 repeating the same calls with the same results stops counting as progress", () => {
  const t = new AgentProgressTracker();
  // Two alternating calls: a period-2 loop, not only an immediate repeat.
  const step = (i: number) => {
    t.observe("w", "1", call(`c${i}`, { cmd: i % 2 ? "ls" : "pwd" }), at(i));
    t.observe("w", "1", result(`c${i}`, "same"), at(i));
  };
  for (let i = 0; i < 2 + LOOP_REPEAT_THRESHOLD - 1; i++) step(i);
  assertEquals(t.get("1")?.repeatedCall, null, "below the threshold the agent is not looping");
  step(LOOP_REPEAT_THRESHOLD + 1);
  assertEquals(t.get("1"), { instance: "w", progressAt: at(1), repeatCount: LOOP_REPEAT_THRESHOLD, repeatedCall: "bash", openCall: null });
  // A new result ends the loop.
  t.observe("w", "1", call("n", { cmd: "ls" }), at(50));
  t.observe("w", "1", result("n", "different"), at(50));
  assertEquals(t.get("1")?.progressAt, at(50));
  assertEquals(t.get("1")?.repeatedCall, null);
});

test("#891 fresh non-tool output ends a detected loop and is progress", () => {
  const t = new AgentProgressTracker();
  for (let i = 0; i <= LOOP_REPEAT_THRESHOLD; i++) {
    t.observe("w", "1", call(`c${i}`, { cmd: "ls" }), at(i));
    t.observe("w", "1", result(`c${i}`, "same"), at(i));
  }
  assertEquals(t.get("1")?.repeatedCall, "bash");
  assertEquals(t.get("1")?.progressAt, at(0));
  t.observe("w", "1", "implementation report: tests pass", at(25));
  assertEquals(t.get("1"), { instance: "w", progressAt: at(25), repeatCount: 0, repeatedCall: null, openCall: null });
});

test("#891 a new worker instance starts a fresh history; closed jobs are forgotten", () => {
  const t = new AgentProgressTracker();
  t.observe("a", "1", "x", at(1));
  t.observe("b", "1", "x", at(2));
  assertEquals(t.get("1")?.instance, "b");
  t.retain(new Set());
  assertEquals(t.get("1"), undefined);
});

test("#891 only a fresh, observable row is judged", () => {
  const row: AgentJobProgress = {
    job_key: "1", process_instance_key: "p", job_type: "t", element_instance_key: null, worker_instance: "w",
    observable: 1, progress_at: at(1), repeat_count: 0, repeated_call: null, open_call: null, open_call_at: null, updated_at: at(10),
  };
  assertEquals(observedProgressAt(row, at(11)), at(1));
  assertEquals(observedProgressAt(row, at(16)), null, "stale row");
  assertEquals(observedProgressAt({ ...row, observable: 0 }, at(11)), null);
  assertEquals(observedProgressAt(undefined, at(11)), null);
});

test("#891 the latest call is open until its result; new activity after a missing result closes it", () => {
  const t = new AgentProgressTracker();
  t.observe("w", "1", call("a", { cmd: "npm test" }), at(1));
  assertEquals(t.get("1")?.openCall, { name: "bash", startedAt: at(1) });
  t.observe("w", "1", result("a", "ok"), at(50));
  assertEquals(t.get("1")?.openCall, null);
  t.observe("w", "1", call("b", { cmd: "x" }), at(51));
  t.observe("w", "1", "the agent moved on", at(52)); // b's result never arrives
  assertEquals(t.get("1")?.openCall, null);
  t.observe("w", "1", call("c", { cmd: "y" }), at(53));
  t.observe("w", "1", result("b", "late"), at(54)); // a stale result does not close the latest call
  assertEquals(t.get("1")?.openCall, { name: "bash", startedAt: at(53) });
  t.observe("w2", "1", "new instance", at(55));
  assertEquals(t.get("1")?.openCall, null);
});

test("#891 a repeated call inside a detected loop does not renew the open-call exemption", () => {
  const t = new AgentProgressTracker();
  const step = (i: number) => {
    t.observe("w", "1", call(`c${i}`, { cmd: "ls" }), at(i));
    t.observe("w", "1", result(`c${i}`, "same"), at(i));
  };
  for (let i = 0; i <= LOOP_REPEAT_THRESHOLD; i++) step(i);
  assertEquals(t.get("1")?.repeatedCall, "bash");
  t.observe("w", "1", call("again", { cmd: "ls" }), at(40));
  assertEquals(t.get("1")?.openCall, null, "a known call in a loop is not a new long-running call");
  t.observe("w", "1", call("new", { cmd: "make" }), at(41));
  assertEquals(t.get("1")?.openCall, { name: "bash", startedAt: at(41) }, "a genuinely new call keeps its grace");
});
