// Issue #1259 review: every dispatch-loop probe is bounded, so one hung probe never stalls its siblings.
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "#test-assert";
import { type DispatchCandidate, runFollowUpDispatches } from "./followUpDispatch.ts";

const cand = (issueRef: string): DispatchCandidate => ({ issueRef, label: issueRef, baseBranch: "main", autoMerge: false, converge: true, attempts: 0, lastAttemptAt: null, claimedAt: null });

for (const which of ["eligible", "skip"] as const) {
  test(`#1259 a hung ${which} probe times out, is recorded as failed, and the loop moves on`, async () => {
    const started: string[] = [];
    const failed: Array<[string, string]> = [];
    const hang = (c: DispatchCandidate) => c.issueRef === "o/r#1";
    const n = await runFollowUpDispatches([cand("o/r#1"), cand("o/r#2")], {
      async start(ref) {
        started.push(ref);
      },
      log: () => {},
    }, {
      now: new Date(),
      probeTimeoutMs: 30,
      ...(which === "eligible"
        ? { eligible: (c: DispatchCandidate) => (hang(c) ? new Promise<boolean>(() => {}) : Promise.resolve(true)) }
        : { skip: (c: DispatchCandidate) => (hang(c) ? new Promise<string | null>(() => {}) : Promise.resolve(null)) }),
      claim: () => {},
      done: () => {},
      failed: (c, msg) => failed.push([c.issueRef, msg]),
    });
    assertEquals([n, started], [1, ["o/r#2"]]);
    assertEquals(failed.length, 1);
    assertEquals(failed[0]?.[0], "o/r#1");
    assertStringIncludes(failed[0]?.[1] ?? "", "timed out");
  });
}

test("#1259 a hung launchedSince probe times out and the loop moves on", async () => {
  const started: string[] = [];
  const failed: string[] = [];
  const n = await runFollowUpDispatches([{ ...cand("o/r#1"), claimedAt: "2026-01-01T00:00:00Z" }, cand("o/r#2")], {
    async start(ref) {
      started.push(ref);
    },
    launchedSince: () => new Promise<boolean>(() => {}),
    log: () => {},
  }, { now: new Date(), probeTimeoutMs: 30, claim: () => {}, done: () => {}, failed: (c) => failed.push(c.issueRef) });
  assertEquals([n, started, failed], [1, ["o/r#2"], ["o/r#1"]]);
});

for (const ref of ["", "#12", "not a ref"]) {
  test(`#1259 a sibling with no issue reference (${JSON.stringify(ref)}) is retired via skipped and never blocks valid siblings`, async () => {
    const started: string[] = [];
    const skipped: Array<[string, string]> = [];
    const n = await runFollowUpDispatches([cand(ref), cand("o/r#2")], {
      async start(r) {
        started.push(r);
      },
      log: () => {},
    }, { now: new Date(), claim: () => {}, done: () => {}, skipped: (c, why) => skipped.push([c.issueRef, why]), failed: () => assertEquals("failed", "never") });
    assertEquals([n, started, skipped], [1, ["o/r#2"], [[ref, "no issue reference"]]]);
  });
}

test("#1259 without a skipped hook, a missing reference is flagged once and never retried", async () => {
  const failed: string[] = [];
  const ops = { now: new Date(), claim: () => {}, done: () => {}, failed: (_c: DispatchCandidate, m: string) => failed.push(m) };
  const deps = { async start() {}, log: () => {} };
  await runFollowUpDispatches([cand("")], deps, ops);
  await runFollowUpDispatches([{ ...cand(""), attempts: 1, lastAttemptAt: "2020-01-01T00:00:00Z" }], deps, ops);
  assertEquals(failed, ["no issue reference"]);
});
