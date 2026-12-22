// Issue #1808: the ONE wake-key derivation shared by the probe loops and the merge-side publisher.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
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
  const keys = await wakeOnMerge(data as any, engine, "o/r#50");
  assertEquals(keys, ["dependency:o/r#50", "dependency:o/r#7"]);
});
