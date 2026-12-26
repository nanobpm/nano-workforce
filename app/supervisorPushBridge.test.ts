import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { AGENT_RESULT_ENVELOPE, bridgedSupervisorPushed, pushEvidenceMatchesHead, type PushEvidenceEngine } from "./supervisorPushBridge.ts";

const env = (o: unknown) => ({ name: AGENT_RESULT_ENVELOPE, value: JSON.stringify(o), isTruncated: false });
const engineOf = (rows: unknown[]): PushEvidenceEngine => ({ searchVariables: async () => rows as never });

test("issue #1323: push evidence counts only for a run-authored head equal to the remote branch head", () => {
  const pushed = { pushed: true, headSha: "ABC", commits: ["abc"] };
  assert(pushEvidenceMatchesHead([pushed], "abc"));
  assert(!pushEvidenceMatchesHead([pushed], "def"), "another branch's head is not this cell's evidence");
  assert(!pushEvidenceMatchesHead([pushed], null), "no remote branch, no evidence");
  assert(!pushEvidenceMatchesHead([{ pushed: false, headSha: "abc", commits: ["abc"] }], "abc"));
  assert(!pushEvidenceMatchesHead([{ pushed: true, headSha: "abc", commits: [] }], "abc"), "a re-push of a pre-existing head is not run-bound");
  assert(!pushEvidenceMatchesHead(["junk", null], "abc"));
});

test("issue #1323: the bridge reads recorded envelopes from the engine and fails closed", async () => {
  const rows = [env({ pushed: true, headSha: "other", commits: ["other"] }), env({ pushed: true, headSha: "abc", commits: ["abc"] })];
  assertEquals(await bridgedSupervisorPushed({ engine: engineOf(rows), processInstanceKey: "1", remoteHead: async () => "abc" }), true);
  assertEquals(await bridgedSupervisorPushed({ engine: engineOf(rows), processInstanceKey: "1", remoteHead: async () => "zzz" }), false);
  assertEquals(await bridgedSupervisorPushed({ engine: engineOf([]), processInstanceKey: "1", remoteHead: async () => "abc" }), false);
  const truncated = [{ ...env({ pushed: true, headSha: "abc", commits: ["abc"] }), isTruncated: true }];
  assertEquals(await bridgedSupervisorPushed({ engine: engineOf(truncated), processInstanceKey: "1", remoteHead: async () => "abc" }), false);
  const failing: PushEvidenceEngine = { searchVariables: async () => { throw new Error("down"); } };
  assertEquals(await bridgedSupervisorPushed({ engine: failing, processInstanceKey: "1", remoteHead: async () => "abc" }), false);
  assertEquals(await bridgedSupervisorPushed({ engine: engineOf(rows), processInstanceKey: "1", remoteHead: async () => { throw new Error("gh"); } }), false);
});
