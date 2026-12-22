import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { MAX_REVIVALS, decideRevival, pollGithubTransientIncidents, resetIncidentRevivalForTests } from "./githubIncidentRevival.ts";
import { recordGithubQuota, resetGithubBudgetForTests } from "./githubTransient.ts";

const RATE =
  "[capture-head] o/r#1 head branch unresolved — refusing to dispatch a review without a workspace (refs read failed: GraphQL: API rate limit already exceeded for user ID 1325943.)";

const inc = (over: Record<string, unknown> = {}) => ({
  incidentKey: "i1",
  processInstanceKey: "p1",
  jobKey: "j1",
  errorType: "JOB_NO_RETRIES",
  errorMessage: RATE,
  state: "ACTIVE" as const,
  ...over,
});

function fakeEngine(incidents: ReturnType<typeof inc>[]) {
  const calls: string[] = [];
  return {
    calls,
    engine: {
      searchIncidents: async () => incidents,
      searchProcessInstances: async () => [],
      updateJobRetries: async (i: { jobKey: string; retries: number }) => {
        calls.push(`retries ${i.jobKey}=${i.retries}`);
      },
      resolveIncident: async (i: { incidentKey: string }) => {
        calls.push(`resolve ${i.incidentKey}`);
      },
    },
  };
}

beforeEach(() => {
  resetIncidentRevivalForTests();
  resetGithubBudgetForTests();
});

const OWN = () => ["p1"];
const t0 = new Date("2026-12-15T00:00:00Z");
const later = (mins: number) => new Date(t0.getTime() + mins * 60_000);

test("revival: a rate-limit incident is revived (retries 1 + resolve) after backoff once the quota has reset (#1252)", async () => {
  const { engine, calls } = fakeEngine([inc()]);
  assert.deepEqual(await pollGithubTransientIncidents(engine, t0, () => 0.5, OWN), [], "first sight only starts the backoff");
  assert.deepEqual(await pollGithubTransientIncidents(engine, later(5), () => 0.5, OWN), ["i1"]);
  assert.deepEqual(calls, ["retries j1=1", "resolve i1"]);
});

test("revival: never revives before the advertised reset (#1252)", async () => {
  const reset = later(60);
  const h = new Map([
    ["x-ratelimit-resource", "graphql"],
    ["x-ratelimit-remaining", "0"],
    ["x-ratelimit-limit", "5000"],
    ["x-ratelimit-reset", String(Math.floor(reset.getTime() / 1000))],
  ]);
  recordGithubQuota({ get: (k: string) => h.get(k) ?? null }, t0);
  decideRevival(inc(), t0);
  const d = decideRevival(inc({ errorMessage: `${RATE} resets at ${Math.floor(reset.getTime() / 1000)}` }), later(30));
  assert.deepEqual(d, { revive: false, reason: "waiting" });
  assert.equal(decideRevival(inc({ errorMessage: `${RATE} resets at ${Math.floor(reset.getTime() / 1000)}` }), later(61)).revive, true);
});

test("revival: ignores non-GitHub and permanent failures (#1252)", () => {
  assert.deepEqual(decideRevival(inc({ errorMessage: "boom: database is locked" }), t0), { revive: false, reason: "not-github" });
  assert.deepEqual(decideRevival(inc({ errorMessage: "refs read failed: HTTP 401 bad credentials github" }), t0), { revive: false, reason: "permanent" });
  assert.deepEqual(decideRevival(inc({ jobKey: undefined }), t0), { revive: false, reason: "not-github" });
});

test("revival: bounded per job — a persistently failing job is left for a human after MAX_REVIVALS (#1252)", async () => {
  let minute = 0;
  let revivals = 0;
  for (let i = 0; i < MAX_REVIVALS + 3; i++) {
    const { engine } = fakeEngine([inc({ incidentKey: `i${i}` })]);
    minute += 120;
    revivals += (await pollGithubTransientIncidents(engine, later(minute), () => 0.5, OWN)).length;
  }
  assert.equal(revivals, MAX_REVIVALS);
  assert.deepEqual(decideRevival(inc({ incidentKey: "late" }), later(minute + 500)), { revive: false, reason: "exhausted" });
});

test("revival: a failed engine write throttles but does NOT consume the budget (#1252)", async () => {
  let fail = true;
  const engine = {
    searchIncidents: async () => [inc()],
    searchProcessInstances: async () => [],
    updateJobRetries: async () => {
      if (fail) throw new Error("engine down");
    },
    resolveIncident: async () => {},
  };
  let minute = 0;
  for (let i = 0; i < MAX_REVIVALS + 2; i++) {
    minute += 120;
    assert.deepEqual(await pollGithubTransientIncidents(engine, later(minute), () => 0.5, OWN), []);
  }
  fail = false;
  assert.deepEqual(await pollGithubTransientIncidents(engine, later(minute + 120), () => 0.5, OWN), ["i1"]);
});

test("revival: a full unfiltered incident page also scans tracked instances so it cannot starve them (#1252)", async () => {
  const filler = Array.from({ length: 100 }, (_, n) => inc({ incidentKey: `f${n}`, jobKey: `fj${n}`, processInstanceKey: `fp${n}`, errorMessage: "boom: unrelated" }));
  const seen: unknown[] = [];
  const engine = {
    searchIncidents: async (f?: { processInstanceKey?: string }) => {
      seen.push(f);
      return f?.processInstanceKey === "p1" ? [inc()] : filler;
    },
    searchProcessInstances: async () => [],
    updateJobRetries: async () => {},
    resolveIncident: async () => {},
  };
  await pollGithubTransientIncidents(engine, t0, () => 0.5, () => ["p1"]);
  assert.deepEqual(await pollGithubTransientIncidents(engine, later(5), () => 0.5, () => ["p1"]), ["i1"]);
});

test("revival: a confirmed primary limit with a positive cached sample waits for that sample's window reset (#1252)", () => {
  // The classifier reads the quota cache against the wall clock, so anchor this test to it.
  const n0 = new Date();
  const at = (mins: number) => new Date(n0.getTime() + mins * 60_000);
  const reset = at(50);
  const h = new Map([
    ["x-ratelimit-resource", "graphql"],
    ["x-ratelimit-remaining", "1200"],
    ["x-ratelimit-limit", "5000"],
    ["x-ratelimit-reset", String(Math.floor(reset.getTime() / 1000))],
  ]);
  recordGithubQuota({ get: (k: string) => h.get(k) ?? null }, n0);
  decideRevival(inc(), n0);
  assert.deepEqual(decideRevival(inc(), at(30)), { revive: false, reason: "waiting" });
});

test("revival: a fresh healthy-window sample after the reset does not re-extend the pinned deadline (#1252)", () => {
  const n0 = new Date();
  const at = (mins: number) => new Date(n0.getTime() + mins * 60_000);
  const sample = (remaining: number, reset: Date, now: Date) => {
    const h = new Map([
      ["x-ratelimit-resource", "graphql"],
      ["x-ratelimit-remaining", String(remaining)],
      ["x-ratelimit-limit", "5000"],
      ["x-ratelimit-reset", String(Math.floor(reset.getTime() / 1000))],
    ]);
    recordGithubQuota({ get: (k: string) => h.get(k) ?? null }, now);
  };
  sample(1200, at(10), n0);
  decideRevival(inc(), n0);
  assert.deepEqual(decideRevival(inc(), at(5)), { revive: false, reason: "waiting" });
  // Quota reset; the next healthy window's sample must not be attached to the old failure.
  sample(4900, at(70), at(11));
  assert.equal(decideRevival(inc(), at(12)).revive, true);
});

test("revival: a currently exhausted pool still holds revival past the pinned deadline (#1252)", () => {
  const n0 = new Date();
  const at = (mins: number) => new Date(n0.getTime() + mins * 60_000);
  decideRevival(inc(), n0);
  const h = new Map([
    ["x-ratelimit-resource", "graphql"],
    ["x-ratelimit-remaining", "0"],
    ["x-ratelimit-limit", "5000"],
    ["x-ratelimit-reset", String(Math.floor(at(60).getTime() / 1000))],
  ]);
  recordGithubQuota({ get: (k: string) => h.get(k) ?? null }, at(1));
  assert.deepEqual(decideRevival(inc(), at(10)), { revive: false, reason: "waiting" });
});

test("revival: never revives another application's incident on a shared broker (#1252)", async () => {
  const foreign = inc({ incidentKey: "x1", jobKey: "xj", processInstanceKey: "other" });
  const { engine, calls } = fakeEngine([foreign]);
  await pollGithubTransientIncidents(engine, t0, () => 0.5, OWN);
  assert.deepEqual(await pollGithubTransientIncidents(engine, later(5), () => 0.5, OWN), []);
  assert.deepEqual(await pollGithubTransientIncidents(engine, later(10), () => 0.5, () => []), [], "no tracked instances → nothing owned");
  assert.deepEqual(calls, []);
});

test("revival: a native child of a tracked instance is owned; an unrelated hierarchy is not (#1252)", async () => {
  const child = inc({ incidentKey: "c1", jobKey: "cj", processInstanceKey: "child" });
  const stranger = inc({ incidentKey: "s1", jobKey: "sj", processInstanceKey: "stranger" });
  const { engine, calls } = fakeEngine([child, stranger]);
  const full = {
    ...engine,
    searchProcessInstances: async () => [
      { processInstanceKey: "child", state: "ACTIVE" as const, parentProcessInstanceKey: "mid", rootProcessInstanceKey: "p1" },
      { processInstanceKey: "stranger", state: "ACTIVE" as const, rootProcessInstanceKey: "elsewhere" },
    ],
  };
  await pollGithubTransientIncidents(full, t0, () => 0.5, OWN);
  assert.deepEqual(await pollGithubTransientIncidents(full, later(5), () => 0.5, OWN), ["c1"]);
  assert.deepEqual(calls, ["retries cj=1", "resolve c1"]);
});

test("revival: a full global incident page still finds an owned NATIVE-CHILD incident behind it (#1260)", async () => {
  // More than one page of unrelated incidents sits ahead of the owned child's incident.
  const filler = Array.from({ length: 250 }, (_, n) => inc({ incidentKey: `f${n}`, jobKey: `fj${n}`, processInstanceKey: `fp${n}`, errorMessage: "boom: unrelated" }));
  const child = inc({ incidentKey: "c1", jobKey: "cj", processInstanceKey: "child" });
  const calls: string[] = [];
  const engine = {
    searchIncidents: async (f?: { processInstanceKey?: string }) => {
      if (f?.processInstanceKey === "child") return [child];
      if (f?.processInstanceKey) return [];
      return filler.slice(0, 100); // one capped server page; the child's incident is not on it
    },
    searchProcessInstances: async (f?: { processInstanceKeys?: string[]; rootProcessInstanceKey?: string; parentProcessInstanceKey?: string }) => {
      const childSnap = { processInstanceKey: "child", state: "ACTIVE" as const, parentProcessInstanceKey: "p1", rootProcessInstanceKey: "p1" };
      if (f?.rootProcessInstanceKey === "p1" || f?.parentProcessInstanceKey === "p1") return [childSnap];
      if (f?.processInstanceKeys?.includes("child")) return [childSnap];
      return [];
    },
    updateJobRetries: async (i: { jobKey: string }) => {
      calls.push(`retries ${i.jobKey}`);
    },
    resolveIncident: async (i: { incidentKey: string }) => {
      calls.push(`resolve ${i.incidentKey}`);
    },
  };
  await pollGithubTransientIncidents(engine, t0, () => 0.5, OWN);
  assert.deepEqual(await pollGithubTransientIncidents(engine, later(5), () => 0.5, OWN), ["c1"]);
  assert.deepEqual(calls, ["retries cj", "resolve c1"]);
});

test("revival: descendant discovery walks past a full root-filter page of process instances (#1260)", async () => {
  // p1 -> m1, m2; each has 60 active children: 122 descendants, more than one capped page.
  const filler = Array.from({ length: 100 }, (_, n) => inc({ incidentKey: `f${n}`, jobKey: `fj${n}`, processInstanceKey: `fp${n}`, errorMessage: "boom: unrelated" }));
  const snap = (k: string, parent: string) => ({ processInstanceKey: k, state: "ACTIVE" as const, parentProcessInstanceKey: parent, rootProcessInstanceKey: "p1" });
  const mids = [snap("m1", "p1"), snap("m2", "p1")];
  const leaves = (m: string) => Array.from({ length: 60 }, (_, n) => snap(`${m}-c${n}`, m));
  const all = [...mids, ...leaves("m1"), ...leaves("m2")];
  const target = "m2-c59"; // past the first 100 of the root-filter read
  const child = inc({ incidentKey: "c1", jobKey: "cj", processInstanceKey: target });
  const calls: string[] = [];
  const engine = {
    searchIncidents: async (f?: { processInstanceKey?: string }) => {
      if (f?.processInstanceKey === target) return [child];
      if (f?.processInstanceKey) return [];
      return filler;
    },
    searchProcessInstances: async (f?: { processInstanceKeys?: string[]; rootProcessInstanceKey?: string; parentProcessInstanceKey?: string }) => {
      if (f?.rootProcessInstanceKey === "p1") return all.slice(0, 100);
      if (f?.parentProcessInstanceKey) return all.filter((s) => s.parentProcessInstanceKey === f.parentProcessInstanceKey).slice(0, 100);
      if (f?.processInstanceKeys) return all.filter((s) => f.processInstanceKeys?.includes(s.processInstanceKey));
      return [];
    },
    updateJobRetries: async (i: { jobKey: string }) => {
      calls.push(`retries ${i.jobKey}`);
    },
    resolveIncident: async (i: { incidentKey: string }) => {
      calls.push(`resolve ${i.incidentKey}`);
    },
  };
  await pollGithubTransientIncidents(engine, t0, () => 0.5, OWN);
  assert.deepEqual(await pollGithubTransientIncidents(engine, later(5), () => 0.5, OWN), ["c1"]);
  assert.deepEqual(calls, ["retries cj", "resolve c1"]);
});

test("revival (#1527 review): an unreadable-GitHub-response incident from either settle worker is revived, bounded", async () => {
  const { runDeliveredIssueCheck } = await import("../workers/delivered-issue-check/worker.ts");
  const { runDeliveredIssueSettle } = await import("../workers/delivered-issue-settle/worker.ts");
  const thrown = [
    await runDeliveredIssueCheck(async () => null, { repo: "o/r", issueNumber: 7, prKey: "o/r#9" }).then(() => null, (e: unknown) => e),
    await runDeliveredIssueSettle({ rest: async () => null, recordQuestion: async () => {}, stillOwns: async () => true }, { repo: "o/r", issueNumber: 7, deliveredPrs: "https://github.com/o/r/pull/9", issueDeliveryComplete: true }).then(() => null, (e: unknown) => e),
  ];
  for (const [i, err] of thrown.entries()) {
    assert.ok(err instanceof Error, `handler ${i} threw`);
    resetIncidentRevivalForTests();
    const incident = inc({ errorMessage: err.message });
    assert.deepEqual(decideRevival(incident, t0), { revive: false, reason: "waiting" }, `handler ${i}: transient, not permanent`);
    assert.equal(decideRevival(incident, later(10)).revive, true, `handler ${i}`);
  }
});
