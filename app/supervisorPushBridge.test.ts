import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { AGENT_RESULT_ENVELOPE, PUSH_EVIDENCE_CELL_VAR, cellOfReconcileElement, bridgedSupervisorPushed, pushEvidenceMatchesHead, type PushEvidenceEngine } from "./supervisorPushBridge.ts";


test("issue #1323: push evidence counts only for a run-authored head equal to the remote branch head", () => {
  const pushed = { pushed: true, headSha: "ABC", commits: ["abc"] };
  assert(pushEvidenceMatchesHead([pushed], "abc"));
  assert(!pushEvidenceMatchesHead([pushed], "def"), "another branch's head is not this cell's evidence");
  assert(!pushEvidenceMatchesHead([pushed], null), "no remote branch, no evidence");
  assert(!pushEvidenceMatchesHead([{ pushed: false, headSha: "abc", commits: ["abc"] }], "abc"));
  assert(!pushEvidenceMatchesHead([{ pushed: true, headSha: "abc", commits: [] }], "abc"), "a re-push of a pre-existing head is not run-bound");
  assert(!pushEvidenceMatchesHead(["junk", null], "abc"));
});

type Row = { name: string; value: string; isTruncated: boolean; scopeKey: string };
const env = (scopeKey: string, o: unknown): Row => ({ name: AGENT_RESULT_ENVELOPE, value: JSON.stringify(o), isTruncated: false, scopeKey });
// A fake engine: `attempts` are the scopes tagged with this cell; a variable search honours name/value/scopeKey.
const engineOf = (attempts: string[], rows: Row[]): PushEvidenceEngine => ({
  searchVariables: async (f) => {
    const q = f as { name?: string; value?: string; scopeKey?: string };
    if (q.name === PUSH_EVIDENCE_CELL_VAR) {
      return (q.value === JSON.stringify("n") ? attempts.map((k) => ({ name: PUSH_EVIDENCE_CELL_VAR, value: q.value, isTruncated: false, scopeKey: k })) : []) as never;
    }
    return rows.filter((r) => r.scopeKey === q.scopeKey && r.name === q.name) as never;
  },
});
const run = (engine: PushEvidenceEngine, head: () => Promise<string | null>) =>
  bridgedSupervisorPushed({ engine, processInstanceKey: "1", cell: "n", remoteHead: head });

test("issue #1323: the bridge reads the current attempt's envelope and fails closed", async () => {
  const rows = [env("7", { pushed: true, headSha: "abc", commits: ["abc"] }), env("9", { pushed: true, headSha: "other", commits: ["other"] })];
  assertEquals(await run(engineOf(["7"], rows), async () => "abc"), true);
  assertEquals(await run(engineOf(["7"], rows), async () => "zzz"), false);
  assertEquals(await run(engineOf([], rows), async () => "abc"), false, "no attempt, no evidence");
  assertEquals(await run(engineOf(["8"], rows), async () => "abc"), false, "an attempt without an envelope is no evidence");
  assertEquals(await run(engineOf(["7"], [{ ...rows[0], isTruncated: true }]), async () => "abc"), false);
  const failing: PushEvidenceEngine = { ...engineOf(["7"], rows), searchVariables: async () => { throw new Error("down"); } };
  assertEquals(await run(failing, async () => "abc"), false);
  assertEquals(await run(engineOf(["7"], rows), async () => { throw new Error("gh"); }), false);
});

test("issue #1323 review: a Retry whose push failed does not reuse the earlier attempt's push evidence", async () => {
  // Attempt 7 pushed abc; Retry attempt 12 authored def but its push failed, so the remote is still abc.
  const rows = [env("7", { pushed: true, headSha: "abc", commits: ["abc"] }), env("12", { pushed: false, headSha: "def", commits: ["def"] })];
  assertEquals(await run(engineOf(["7", "12"], rows), async () => "abc"), false);
  assertEquals(await run(engineOf(["12"], []), async () => "abc"), false, "a current attempt with no envelope fails closed");
});

test("issue #1323 review: the current attempt's envelope is found however many other envelopes exist", async () => {
  const rows = Array.from({ length: 300 }, (_, i) => env(String(1000 + i), { pushed: true, headSha: `x${i}`, commits: [`x${i}`] }));
  rows.push(env("5000", { pushed: true, headSha: "abc", commits: ["abc"] }));
  assertEquals(await run(engineOf(["5000"], rows), async () => "abc"), true);
});

test("issue #1323 review: a full page of same-cell attempts fails closed (the newest may be off-page)", async () => {
  const attempts = Array.from({ length: 100 }, (_, i) => String(1 + i));
  const rows = [env("100", { pushed: true, headSha: "abc", commits: ["abc"] })];
  assertEquals(await run(engineOf(attempts, rows), async () => "abc"), false);
  assertEquals(await run(engineOf(attempts.slice(1), rows), async () => "abc"), true, "under a page still selects the newest");
});

test("issue #1323: the cell derives from the reconcile element", () => {
  assertEquals(cellOfReconcileElement("n_open_prr"), "n_open");
  assertEquals(cellOfReconcileElement("other"), undefined);
  assertEquals(cellOfReconcileElement(undefined), undefined);
});
