// Issue #1808: the ONE wake-key derivation shared by the probe loops and the merge-side publisher.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { DependencyStateBatcher } from "./dependencyStates.ts";
import { issueStateCommand } from "./readiness.ts";
import { NO_WAKE_KEY, READINESS_WAKE_MESSAGE, wakeDependents, wakeKeyOfHandle, wakeKeyOfProbe, wakeKeys, wakeOnMerge } from "./readinessWake.ts";

test("wakeKeyOfProbe: a blockedOn command, a pr and an issue probe key on their dependency handle", () => {
  assertEquals(wakeKeyOfProbe({ kind: "command", target: issueStateCommand("Octo/Cat", 7) }), "dependency:octo/cat#7");
  assertEquals(wakeKeyOfProbe({ kind: "pr", target: "octo/cat#9" }), "dependency:octo/cat#9");
  assertEquals(wakeKeyOfProbe({ kind: "pr", target: "https://github.com/octo/cat/pull/9" }), "dependency:octo/cat#9");
  assertEquals(wakeKeyOfProbe({ kind: "issue", target: "octo/cat#3" }), "dependency:octo/cat#3");
});

test("wakeKeyOfProbe: anything without a dependency handle never subscribes on a published key", () => {
  for (const probe of [null, "x", {}, { kind: "command", target: "./check.sh" }, { kind: "http", target: "https://example.com" }, { kind: "pr", target: null }]) {
    assertEquals(wakeKeyOfProbe(probe), NO_WAKE_KEY);
  }
});

function fakeEngine(fail = new Set<string>()) {
  const published: { name: string; correlationKey?: string }[] = [];
  return {
    published,
    async publishMessage(m: { name: string; correlationKey?: string }) {
      if (m.correlationKey && fail.has(m.correlationKey)) throw new Error("boom");
      published.push({ name: m.name, correlationKey: m.correlationKey });
    },
  };
}

test("wakeDependents: one wake per distinct dependency, matching the probe-side key; failures are best effort", async () => {
  const engine = fakeEngine(new Set([wakeKeyOfHandle("o/r", 2)]));
  const logs: string[] = [];
  const keys = await wakeDependents(engine, ["O/R#1", "https://github.com/o/r/pull/1", "o/r#2", "not a handle"], (m) => logs.push(m));
  assertEquals(keys, ["dependency:o/r#1"]);
  assertEquals(engine.published, [{ name: READINESS_WAKE_MESSAGE, correlationKey: "dependency:o/r#1" }]);
  assertEquals(logs.length, 1);
  assertEquals(await wakeKeys(engine, [NO_WAKE_KEY, ""]), []);
});

test("wakeOnMerge: wakes the merged PR and the issues its feature runs implement", async () => {
  const engine = fakeEngine();
  const data = {
    open: () => ({
      query: async (_sql: string, params?: unknown[]) => (params?.[0] === "o/r#50" ? [{ feature_key: "o/r#7" }] : []),
    }),
  };
  // biome-ignore lint/suspicious/noExplicitAny: a structural DataLayer stub with only `open().query`.
  const keys = await wakeOnMerge(data as any, engine, "o/r#50", () => {}, async () => [], () => {});
  assertEquals(keys, ["dependency:o/r#50", "dependency:o/r#7"]);
});

test("wakeKeyOfProbe: a desugared consumerPackage capability probe keys on its capabilityRef upstream", () => {
  assertEquals(wakeKeyOfProbe({ kind: "capability", target: "github-releases:octo/cat", match: { package: "p", capabilityRef: "octo/cat#7" } }), "dependency:octo/cat#7");
  assertEquals(wakeKeyOfProbe({ kind: "capability", target: "github-releases:octo/cat", match: { package: "p", capabilityRef: "#8" } }), "dependency:octo/cat#8");
  assertEquals(wakeKeyOfProbe({ kind: "capability", target: "github-releases:octo/cat", match: {} }), NO_WAKE_KEY);
});

const noRows = { open: () => ({ query: async () => [] }) };

test("wakeOnMerge: wakes every issue GitHub says the PR closes, with stored links as the fallback", async () => {
  const engine = fakeEngine();
  // biome-ignore lint/suspicious/noExplicitAny: a structural DataLayer stub with only `open().query`.
  const keys = await wakeOnMerge(noRows as any, engine, "o/r#50", () => {}, async () => [{ repo: "o/r", number: 8 }, { repo: "x/y", number: 9 }], () => {});
  assertEquals(keys, ["dependency:o/r#50", "dependency:o/r#8", "dependency:x/y#9"]);
  // biome-ignore lint/suspicious/noExplicitAny: as above.
  const fallback = await wakeOnMerge(noRows as any, engine, "o/r#51", () => {}, async () => { throw new Error("down"); }, () => {});
  assertEquals(fallback, ["dependency:o/r#51"]);
});

test("cached pending → merge → wake: the woken probe reads fresh state, not the stale pending", async () => {
  let state = "OPEN";
  let posts = 0;
  const batcher = new DependencyStateBatcher(async () => {
    posts++;
    return { data: { r0: { n1: { __typename: "Issue", state } } } };
  }, { windowMs: 0, ttlMs: 60_000, now: () => 0 });
  assertEquals(await batcher.lookup({ repo: "O/R", number: 1 }), "pending");
  state = "CLOSED";
  assertEquals(await batcher.lookup({ repo: "O/R", number: 1 }), "pending", "within TTL the cache answers");
  await wakeDependents(fakeEngine(), ["o/r#1"], () => {}, (r, n) => batcher.forget(r, n));
  assertEquals(await batcher.lookup({ repo: "O/R", number: 1 }), "closed");
  assertEquals(posts, 2);
});

test("a pre-merge read in flight when the wake lands is neither joined nor cached", async () => {
  let state = "OPEN";
  const gates: (() => void)[] = [];
  const batcher = new DependencyStateBatcher(async () => {
    const seen = state;
    await new Promise<void>((r) => gates.push(r));
    return { data: { r0: { n1: { __typename: "Issue", state: seen } } } };
  }, { windowMs: 0, ttlMs: 60_000, now: () => 0 });
  const early = batcher.lookup({ repo: "o/r", number: 1 });
  while (gates.length === 0) await new Promise((r) => setTimeout(r, 1));
  state = "CLOSED";
  batcher.forget("o/r", 1);
  const woken = batcher.lookup({ repo: "o/r", number: 1 });
  gates.shift()?.();
  assertEquals(await early, "pending");
  while (gates.length === 0) await new Promise((r) => setTimeout(r, 1));
  gates.shift()?.();
  assertEquals(await woken, "closed");
  assertEquals(await batcher.lookup({ repo: "o/r", number: 1 }), "closed");
});
