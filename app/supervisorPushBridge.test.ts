import { test } from "node:test";
import { emptySearchPageInfo } from "@nanobpm/urban";
import { assert, assertEquals } from "#test-assert";
import { AGENT_RESULT_ATTEMPT_VAR, AGENT_RESULT_ENVELOPE, PR_RECONCILE_ATTEMPT_VAR, PUSH_EVIDENCE_ATTEMPT_VAR, bridgeAgentResult, bridgedSupervisorPushed, pushEvidenceMatchesHead, withAgentResult, type PushEvidenceEngine } from "./supervisorPushBridge.ts";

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
const MARKERS: readonly string[] = [AGENT_RESULT_ATTEMPT_VAR, PR_RECONCILE_ATTEMPT_VAR];
const row = (name: string, tag: string, scopeKey: string): Row => ({ name, value: JSON.stringify(tag), isTruncated: false, scopeKey });
// A fake engine: `attempts` maps an agent scope key to the tag it carries NOW, `rows` holds envelopes and
// forged rows. A marker search answers with an engine-written row (scope "1") for every tag in `markers`.
const engineOf = (attempts: Record<string, string>, rows: Row[], o: { markers?: (tag: string) => boolean; owners?: Record<string, string>; pageSize?: number } = {}): PushEvidenceEngine => {
  const tagRows = Object.entries(attempts).map(([scopeKey, tag]) => row(PUSH_EVIDENCE_ATTEMPT_VAR, tag, scopeKey));
  return {
    searchVariables: async (f) => {
      const q = f as { name: string; value?: string; scopeKey?: string };
      const engineWritten = MARKERS.includes(q.name) && (o.markers?.(JSON.parse(q.value ?? '""')) ?? true) ? [row(q.name, JSON.parse(q.value ?? '""'), "1")] : [];
      return [...engineWritten, ...tagRows, ...rows].filter((r) => r.name === q.name && (q.value === undefined || r.value === q.value) && (q.scopeKey === undefined || r.scopeKey === q.scopeKey)) as never;
    },
    searchVariablesPage: async (q) => {
      const { filter, page } = q as { filter: { name: string }; page?: { after?: string } };
      assertEquals(filter.name, PUSH_EVIDENCE_ATTEMPT_VAR);
      const from = Number(page?.after ?? 0);
      const to = from + (o.pageSize ?? 100);
      return { items: tagRows.slice(from, to), page: { ...emptySearchPageInfo(), endCursor: to < tagRows.length ? String(to) : null } } as never;
    },
    // Without explicit `owners`, each scope belongs to the element its tag names.
    getElementInstance: async (key) => {
      const elementId = o.owners ? o.owners[key] : attempts[key]?.split("#")[0];
      return elementId === undefined ? null : ({ elementInstanceKey: key, elementId } as never);
    },
  };
};
const down = async (): Promise<never> => {
  throw new Error("down");
};
const failing: PushEvidenceEngine = { searchVariables: down, searchVariablesPage: down, getElementInstance: down };
const run = (engine: PushEvidenceEngine, attempt: unknown, head: () => Promise<string | null>) =>
  bridgedSupervisorPushed({ engine, processInstanceKey: "1", attempt, remoteHead: head, waitMs: 0 });

test("issue #1323: the bridge reads the current attempt's envelope and fails closed", async () => {
  const rows = [env("7", { pushed: true, headSha: "abc", commits: ["abc"] }), env("9", { pushed: true, headSha: "other", commits: ["other"] })];
  const engine = engineOf({ "7": "n#1" }, rows);
  assertEquals(await run(engine, "n#1", async () => "abc"), true);
  assertEquals(await run(engine, "n#1", async () => "zzz"), false);
  assertEquals(await run(engineOf({ "7": "n#1", "8": "n#2" }, rows), "n#2", async () => "abc"), false, "an attempt without an envelope is no evidence");
  assertEquals(await run(engine, undefined, async () => "abc"), false, "a job without an attempt tag has no evidence");
  assertEquals(await run(engineOf({ "7": "n#1", "9": "n#1" }, rows), "n#1", async () => "abc"), false, "an ambiguous attempt is no evidence");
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
  assertEquals(await get({ [AGENT_RESULT_ATTEMPT_VAR]: "fix-ci#1" }, failing), undefined, "a failed read does not fail the job");
});

test("issue #890: bridgeAgentResult waits only while the read model lags", async () => {
  const served = (tag: Record<string, string>, rows: Row[], visibleFrom: number) => {
    let polls = 0;
    const engine = engineOf(tag, rows, { markers: () => ++polls >= visibleFrom });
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
  const recorded = env("7", envelope);
  // `0` is valid JSON, so a decoded preview would be visible as a wrong envelope rather than as none.
  for (const preview of [recorded.value.slice(0, 8191), "0"]) {
    const engine = engineOf({ "7": "n#1" }, [{ ...recorded, value: preview, isTruncated: true, variableKey: "vk-7" }]);
    const full = async (key: string) => (key === "vk-7" ? recorded.value : undefined);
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
  const recorded = env("7", { headSha: "abc", output: "x".repeat(20_000) });
  const vars: Record<string, unknown> = { [AGENT_RESULT_ATTEMPT_VAR]: "n#1" };
  // The marker is visible throughout, so only the failure itself can justify another try.
  const engineFailing = (failures: number, envelope: Row): PushEvidenceEngine => {
    const ready = engineOf({ "7": "n#1" }, [envelope]);
    return {
      ...ready,
      searchVariables: async (f) => {
        if ((f as { name?: string }).name === AGENT_RESULT_ENVELOPE && failures-- > 0) throw new Error("down");
        return ready.searchVariables(f);
      },
    };
  };
  const clipped = { ...recorded, value: recorded.value.slice(0, 8191), isTruncated: true, variableKey: "vk-7" };
  for (const [failures, expected, tries] of [[1, JSON.parse(recorded.value), 2], [Number.POSITIVE_INFINITY, undefined, 3]] as const) {
    let reads = 0;
    const full = async () => (++reads > failures ? recorded.value : undefined);
    assertEquals((await bridgeAgentResult(engineFailing(0, clipped), "1", vars, 0, full))[AGENT_RESULT_ENVELOPE], expected, "full-value read");
    assertEquals(reads, tries);
    assertEquals((await bridgeAgentResult(engineFailing(failures, recorded), "1", vars, 0))[AGENT_RESULT_ENVELOPE], expected, "search");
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
  const recorded = env("7", { branch: "retro/o-r-1", output: "x".repeat(20_000) });
  const engine = engineOf({ "7": "n#1" }, [{ ...recorded, value: recorded.value.slice(0, 8191), isTruncated: true, variableKey: "vk-7" }]);
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ value: recorded.value }), { status: 200 });
  });
  let seen: unknown;
  const worker = withAgentResult(async (job: { variables: Record<string, unknown> }) => {
    seen = job.variables[AGENT_RESULT_ENVELOPE];
    return {};
  });
  await worker({ processInstanceKey: "1", variables: { [AGENT_RESULT_ATTEMPT_VAR]: "n#1" } } as never, { engine } as never);
  assertEquals(seen, JSON.parse(recorded.value));
  assert(urls.length > 0 && urls.every((u) => u.endsWith("/variables/vk-7")), `got ${urls}`);
});

// The tag is an input on the agent's own scope, and the completion is merged into that scope.
test("issue #890 review: an agent that overwrites its attempt tag never selects another attempt's evidence", async () => {
  const stale = env("7", { pushed: true, headSha: "abc", commits: ["abc"] });
  const failed = env("12", { pushed: false, headSha: "def", commits: ["def"] });
  const both = async (engine: PushEvidenceEngine) => [
    await run(engine, "n#1", async () => "abc"),
    (await bridgeAgentResult(engine, "1", { [AGENT_RESULT_ATTEMPT_VAR]: "n#1" } as Record<string, unknown>, 0))[AGENT_RESULT_ENVELOPE],
  ];
  const none = [false, undefined];
  // Attempt 0 (scope 7) took attempt 1's tag; attempt 1 (scope 12) hid or renamed its own.
  for (const own of ["hidden", "n#0", "other#9"]) {
    for (const owners of [{}, { "7": "n", "12": "n" }]) {
      assertEquals(await both(engineOf({ "7": "n#1", "12": own }, [stale, failed], { owners })), none, `${own} ${JSON.stringify(owners)}`);
    }
  }
  assertEquals(await both(engineOf({ "7": "n#1", "12": "n#1" }, [stale, failed])), none, "a duplicated tag is ambiguous");
  // Attempt 1 is not indexed yet: only the engine's own marker proves the read model caught up.
  const lagging = (forged: Row[]) => engineOf({ "7": "n#1" }, [stale, ...forged], { markers: () => false });
  assertEquals(await both(lagging([])), none);
  assertEquals(await both(lagging(MARKERS.map((m) => row(m, "n#1", "7")))), none, "a marker the agent wrote in its own scope proves nothing");
});

test("issue #890 review: scope keys order numerically, and a newer run of another element is not this cell's", async () => {
  const mine = env("9", { pushed: true, headSha: "abc", commits: ["abc"] });
  const owners = { "9": "n", "10": "m" };
  assertEquals(await run(engineOf({ "9": "n#1", "10": "m#1" }, [mine], { owners }), "n#1", async () => "abc"), true);
  assertEquals(await run(engineOf({ "9": "n#1", "10": "hidden" }, [mine], { owners: { "9": "n", "10": "n" } }), "n#1", async () => "abc"), false);
  // The other cell forged this cell's tag: its run is never this cell's evidence.
  assertEquals(await run(engineOf({ "9": "hidden", "10": "n#1" }, [env("10", { pushed: true, headSha: "abc", commits: ["abc"] })], { owners }), "n#1", async () => "abc"), false);
});

test("issue #890 review: a run whose owning element is unknown is never evidence, and the lookup is retried", async () => {
  const forged = env("10", { pushed: true, headSha: "abc", commits: ["abc"] });
  const vars: Record<string, unknown> = { [AGENT_RESULT_ATTEMPT_VAR]: "n#1" };
  const bridged = async (engine: PushEvidenceEngine) => (await bridgeAgentResult(engine, "1", vars, 0))[AGENT_RESULT_ENVELOPE];
  // Parallel cell `m` (scope 10) took cell `n`'s tag, and `n` (scope 9) hid its own.
  for (const owners of [{}, { "9": "n" }]) {
    const engine = engineOf({ "9": "hidden", "10": "n#1" }, [forged], { owners });
    assertEquals(await run(engine, "n#1", async () => "abc"), false, JSON.stringify(owners));
    assertEquals(await bridged(engine), undefined, JSON.stringify(owners));
  }
  // An owner that is merely not indexed yet does not cost the settled run its envelope.
  const ready = engineOf({ "9": "n#1" }, [env("9", { headSha: "abc" })]);
  let lookups = 0;
  const lagging: PushEvidenceEngine = { ...ready, getElementInstance: async (key) => (++lookups === 1 ? null : ready.getElementInstance(key)) };
  assertEquals(await bridged(lagging), { headSha: "abc" });
  assertEquals(lookups, 2);
});
