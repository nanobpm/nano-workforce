import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { AGENT_RESULT_ATTEMPT_VAR, AGENT_RESULT_ENVELOPE, PUSH_EVIDENCE_ATTEMPT_VAR, bridgeAgentResult, bridgedSupervisorPushed, pushEvidenceMatchesHead, withAgentResult, type PushEvidenceEngine } from "./supervisorPushBridge.ts";

test("issue #1323: push evidence counts only for a run-authored head equal to the remote branch head", () => {
  const pushed = { pushed: true, headSha: "ABC", commits: ["abc"] };
  assert(pushEvidenceMatchesHead([pushed], "abc"));
  assert(!pushEvidenceMatchesHead([pushed], "def"), "another branch's head is not this cell's evidence");
  assert(!pushEvidenceMatchesHead([pushed], null), "no remote branch, no evidence");
  assert(!pushEvidenceMatchesHead([{ pushed: false, headSha: "abc", commits: ["abc"] }], "abc"));
  assert(!pushEvidenceMatchesHead([{ pushed: true, headSha: "abc", commits: [] }], "abc"), "a re-push of a pre-existing head is not run-bound");
  assert(!pushEvidenceMatchesHead(["junk", null], "abc"));
});

type Row = { name: string; value: string; isTruncated: boolean; scopeKey: string; variableKey?: string };
const env = (scopeKey: string, o: unknown): Row => ({ name: AGENT_RESULT_ENVELOPE, value: JSON.stringify(o), isTruncated: false, scopeKey });
// A fake engine: `attempts` maps a scope key to its `<el>#<n>` tag; a variable search honours name/value/scopeKey.
const engineOf = (attempts: Record<string, string>, rows: Row[]): PushEvidenceEngine => ({
  searchVariables: async (f) => {
    const q = f as { name?: string; value?: string; scopeKey?: string };
    if (q.name === PUSH_EVIDENCE_ATTEMPT_VAR) {
      return Object.entries(attempts)
        .map(([scopeKey, tag]) => ({ name: PUSH_EVIDENCE_ATTEMPT_VAR, value: JSON.stringify(tag), isTruncated: false, scopeKey }))
        .filter((r) => r.value === q.value) as never;
    }
    return rows.filter((r) => r.scopeKey === q.scopeKey && r.name === q.name) as never;
  },
});
const run = (engine: PushEvidenceEngine, attempt: unknown, head: () => Promise<string | null>) =>
  bridgedSupervisorPushed({ engine, processInstanceKey: "1", attempt, remoteHead: head });

test("issue #1323: the bridge reads the current attempt's envelope and fails closed", async () => {
  const rows = [env("7", { pushed: true, headSha: "abc", commits: ["abc"] }), env("9", { pushed: true, headSha: "other", commits: ["other"] })];
  const engine = engineOf({ "7": "n#1", "8": "n#2" }, rows);
  assertEquals(await run(engine, "n#1", async () => "abc"), true);
  assertEquals(await run(engine, "n#1", async () => "zzz"), false);
  assertEquals(await run(engine, "n#2", async () => "abc"), false, "an attempt without an envelope is no evidence");
  assertEquals(await run(engine, undefined, async () => "abc"), false, "a job without an attempt tag has no evidence");
  assertEquals(await run(engineOf({ "7": "n#1", "9": "n#1" }, rows), "n#1", async () => "abc"), false, "an ambiguous attempt is no evidence");
  const failing: PushEvidenceEngine = { searchVariables: async () => { throw new Error("down"); } };
  assertEquals(await run(failing, "n#1", async () => "abc"), false);
  assertEquals(await run(engine, "n#1", async () => { throw new Error("gh"); }), false);
});

test("issue #1323 review: a Retry whose push failed does not reuse the earlier attempt's push evidence", async () => {
  // Attempt 1 pushed abc; Retry attempt 2 authored def but its push failed, so the remote is still abc.
  const rows = [env("7", { pushed: true, headSha: "abc", commits: ["abc"] }), env("12", { pushed: false, headSha: "def", commits: ["def"] })];
  assertEquals(await run(engineOf({ "7": "n#1", "12": "n#2" }, rows), "n#2", async () => "abc"), false);
});

test("issue #1323 review: a lagging search that shows only the earlier attempt is no evidence for the current one", async () => {
  const rows = [env("7", { pushed: true, headSha: "abc", commits: ["abc"] })];
  assertEquals(await run(engineOf({ "7": "n#1" }, rows), "n#2", async () => "abc"), false, "the current attempt's tag is not visible yet");
  assertEquals(await run(engineOf({ "7": "n#1", "12": "n#2" }, rows), "n#2", async () => "abc"), false, "nor when only its envelope lags");
});

test("issue #1323 review: the current attempt is found however many other attempts and envelopes exist", async () => {
  const attempts: Record<string, string> = { "5000": "n#301" };
  const rows = [env("5000", { pushed: true, headSha: "abc", commits: ["abc"] })];
  for (let i = 1; i <= 300; i++) {
    attempts[String(1000 + i)] = `n#${i}`;
    rows.push(env(String(1000 + i), { pushed: true, headSha: `x${i}`, commits: [`x${i}`] }));
  }
  assertEquals(await run(engineOf(attempts, rows), "n#301", async () => "abc"), true);
});

test("issue #890: bridgeAgentResult injects exactly the settled attempt's envelope, or none", async () => {
  const engine = engineOf({ "7": "review-round#0", "8": "fix-ci#1" }, [env("7", { headSha: "abc" }), env("8", { headSha: "def" })]);
  const get = async (vars: Record<string, unknown>, e: PushEvidenceEngine | undefined = engine) =>
    (await bridgeAgentResult(e, "1", vars, 0))[AGENT_RESULT_ENVELOPE];
  assertEquals(await get({ [AGENT_RESULT_ATTEMPT_VAR]: "fix-ci#1" }), { headSha: "def" });
  const stale = { [AGENT_RESULT_ENVELOPE]: { headSha: "old" } };
  assertEquals(await get({ ...stale, [AGENT_RESULT_ATTEMPT_VAR]: "fix-ci#2" }), undefined, "an unseen attempt never falls back to a leftover");
  assertEquals(await get(stale), { headSha: "old" }, "an untagged job (older definition) is left as-is");
  const failing: PushEvidenceEngine = { searchVariables: async () => { throw new Error("down"); } };
  assertEquals(await get({ [AGENT_RESULT_ATTEMPT_VAR]: "fix-ci#1" }, failing), undefined, "a failed read does not fail the job");
});

test("issue #890: bridgeAgentResult waits only while the read model lags", async () => {
  const marker = (v: string): Row => ({ name: AGENT_RESULT_ATTEMPT_VAR, value: JSON.stringify(v), isTruncated: false, scopeKey: "1" });
  const served = (tag: Record<string, string>, rows: Row[], visibleFrom: number) => {
    const ready = engineOf(tag, rows);
    let polls = 0;
    const engine: PushEvidenceEngine = {
      searchVariables: async (f) => {
        const isMarker = (f as { name?: string }).name === AGENT_RESULT_ATTEMPT_VAR;
        if (isMarker) polls++;
        if (polls < visibleFrom) return [];
        return isMarker ? ([marker("n#1")] as never) : ready.searchVariables(f);
      },
    };
    return { engine, polls: () => polls };
  };
  const vars: Record<string, unknown> = { [AGENT_RESULT_ATTEMPT_VAR]: "n#1" };
  const lagging = served({ "7": "n#1" }, [env("7", { headSha: "abc" })], 2);
  assertEquals((await bridgeAgentResult(lagging.engine, "1", vars, 0))[AGENT_RESULT_ENVELOPE], { headSha: "abc" });
  assertEquals(lagging.polls(), 2);
  // The marker is written after the envelope, so once it is visible an absent envelope is final: no wait.
  const none = served({ "7": "n#1" }, [], 1);
  assertEquals((await bridgeAgentResult(none.engine, "1", vars, 0))[AGENT_RESULT_ENVELOPE], undefined);
  assertEquals(none.polls(), 1);
});

test("issue #890 review: an envelope the search clipped is re-read in full, and a preview is never decoded", async () => {
  const envelope = { pushed: true, headSha: "abc", commits: ["abc"], branch: "retro/o-r-1", output: "x".repeat(20_000) };
  const row = env("7", envelope);
  // `0` is valid JSON, so a decoded preview would be visible as a wrong envelope rather than as none.
  for (const preview of [row.value.slice(0, 8191), "0"]) {
    const engine = engineOf({ "7": "n#1" }, [{ ...row, value: preview, isTruncated: true, variableKey: "vk-7" }]);
    const full = async (key: string) => (key === "vk-7" ? row.value : undefined);
    const vars: Record<string, unknown> = { [AGENT_RESULT_ATTEMPT_VAR]: "n#1" };
    assertEquals((await bridgeAgentResult(engine, "1", vars, 0, full))[AGENT_RESULT_ENVELOPE], envelope);
    assertEquals((await bridgeAgentResult(engine, "1", vars, 0, async () => undefined))[AGENT_RESULT_ENVELOPE], undefined);
    const pushed = (fetchFull: (key: string) => Promise<string | undefined>) =>
      bridgedSupervisorPushed({ engine, processInstanceKey: "1", attempt: "n#1", remoteHead: async () => "abc", fetchFull });
    assertEquals(await pushed(full), true);
    assertEquals(await pushed(async () => undefined), false, "an unreadable envelope fails closed");
  }
});

test("issue #890 review: one failed read does not drop a recorded envelope, and the retries are bounded", async (t) => {
  const row = env("7", { headSha: "abc", output: "x".repeat(20_000) });
  const vars: Record<string, unknown> = { [AGENT_RESULT_ATTEMPT_VAR]: "n#1" };
  const marker: Row = { name: AGENT_RESULT_ATTEMPT_VAR, value: JSON.stringify("n#1"), isTruncated: false, scopeKey: "1" };
  // The marker is visible throughout, so only the failure itself can justify another try.
  const engineFailing = (failures: number, envelope: Row): PushEvidenceEngine => {
    const ready = engineOf({ "7": "n#1" }, [envelope]);
    return {
      searchVariables: async (f) => {
        if ((f as { name?: string }).name === AGENT_RESULT_ATTEMPT_VAR) return [marker] as never;
        if (failures-- > 0) throw new Error("down");
        return ready.searchVariables(f);
      },
    };
  };
  const clipped = { ...row, value: row.value.slice(0, 8191), isTruncated: true, variableKey: "vk-7" };
  for (const [failures, expected, tries] of [[1, JSON.parse(row.value), 2], [Number.POSITIVE_INFINITY, undefined, 3]] as const) {
    let reads = 0;
    const full = async () => (++reads > failures ? row.value : undefined);
    assertEquals((await bridgeAgentResult(engineFailing(0, clipped), "1", vars, 0, full))[AGENT_RESULT_ENVELOPE], expected, "full-value read");
    assertEquals(reads, tries);
    assertEquals((await bridgeAgentResult(engineFailing(failures, row), "1", vars, 0))[AGENT_RESULT_ENVELOPE], expected, "search");
  }
  // A read that fails only after a long timeout is not repeated: the job's lock must outlive the bridge.
  let now = 0;
  let slowReads = 0;
  t.mock.method(Date, "now", () => now);
  const slow = async () => {
    slowReads++;
    now += 10_000;
    return undefined;
  };
  assertEquals((await bridgeAgentResult(engineFailing(0, clipped), "1", vars, 0, slow))[AGENT_RESULT_ENVELOPE], undefined);
  assertEquals(slowReads, 1);
});

test("issue #890 review: withAgentResult reads a clipped envelope from the engine's single-variable endpoint", async (t) => {
  const row = env("7", { branch: "retro/o-r-1", output: "x".repeat(20_000) });
  const engine = engineOf({ "7": "n#1" }, [{ ...row, value: row.value.slice(0, 8191), isTruncated: true, variableKey: "vk-7" }]);
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ value: row.value }), { status: 200 });
  });
  let seen: unknown;
  const worker = withAgentResult(async (job: { variables: Record<string, unknown> }) => {
    seen = job.variables[AGENT_RESULT_ENVELOPE];
    return {};
  });
  await worker({ processInstanceKey: "1", variables: { [AGENT_RESULT_ATTEMPT_VAR]: "n#1" } } as never, { engine } as never);
  assertEquals(seen, JSON.parse(row.value));
  assert(urls.length > 0 && urls.every((u) => u.endsWith("/variables/vk-7")), `got ${urls}`);
});
