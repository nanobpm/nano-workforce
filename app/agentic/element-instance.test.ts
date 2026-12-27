// Acceptance test for the #544 element-instance resolver (app/agentic/element-instance.ts).
//
// The load-bearing case is the one the issue names: correlation must resolve the CORRECT element
// instance across a RETRIED / LOOPING job — where the same static BPMN `elementId` occupies several
// distinct element instances, each with its own jobKey. Keying on `elementId` would be ambiguous;
// keying on `jobKey` (engine-unique per activation) is not. These tests drive the resolver against a
// fake wait-state reader and assert each jobKey resolves to its own occupancy's `elementInstanceKey`.
import { test } from "node:test";
import type { ElementInstanceWaitState, ElementInstanceWaitStateFilter } from "@nanobpm/urban";
import { assertEquals, assertRejects } from "#test-assert";
import {
  type ElementInstanceWaitStateReader,
  firstProcessInstanceOf,
  jobProcessInstanceFromEngine,
  makeElementInstanceResolver,
  resolveElementInstanceKey,
  resolveJobPlacement,
  UnscopedJobLookupError,
} from "./element-instance.ts";

/** A fake engine wait-state read model: returns the configured parks, honouring the filter. */
function fakeReader(
  parks: readonly ElementInstanceWaitState[],
): ElementInstanceWaitStateReader & { calls: ElementInstanceWaitStateFilter[] } {
  const calls: ElementInstanceWaitStateFilter[] = [];
  return {
    calls,
    searchElementInstanceWaitStates: (filter: ElementInstanceWaitStateFilter = {}) => {
      calls.push(filter);
      const matched = parks.filter((p) => {
        if (filter.waitStateType !== undefined && p.waitStateType !== filter.waitStateType) return false;
        if (filter.processInstanceKey !== undefined && p.processInstanceKey !== filter.processInstanceKey) {
          return false;
        }
        if (filter.elementId !== undefined && p.elementId !== filter.elementId) return false;
        return true;
      });
      return Promise.resolve(matched);
    },
  };
}

/** Build a JOB wait-state park (a service task awaiting a worker). */
function jobPark(over: {
  elementInstanceKey: string;
  jobKey: string;
  processInstanceKey?: string;
  elementId?: string;
}): ElementInstanceWaitState {
  return {
    elementInstanceKey: over.elementInstanceKey,
    processInstanceKey: over.processInstanceKey ?? "pi-1",
    elementId: over.elementId ?? "agent",
    waitStateType: "JOB",
    jobType: "senior:feature",
    jobKey: over.jobKey,
  };
}

test("resolves the element instance whose JOB park carries the matching jobKey", async () => {
  const reader = fakeReader([jobPark({ elementInstanceKey: "ei-100", jobKey: "job-abc" })]);
  assertEquals(await resolveElementInstanceKey(reader, "job-abc", { processInstanceKey: "pi-1" }), "ei-100");
});

test("looping/retried job: same elementId across iterations resolves each jobKey to its own instance", async () => {
  // Three live parks for the SAME static element `agent` in the SAME process instance — the shape a
  // retried / looping activity produces: distinct element instances, distinct jobKeys, one elementId.
  const reader = fakeReader([
    jobPark({ elementInstanceKey: "ei-1", jobKey: "job-iter-1", elementId: "agent" }),
    jobPark({ elementInstanceKey: "ei-2", jobKey: "job-iter-2", elementId: "agent" }),
    jobPark({ elementInstanceKey: "ei-3", jobKey: "job-iter-3", elementId: "agent" }),
  ]);

  // Keying on elementId would be ambiguous (all three share `agent`); keying on jobKey is exact.
  assertEquals(await resolveElementInstanceKey(reader, "job-iter-1", { processInstanceKey: "pi-1" }), "ei-1");
  assertEquals(await resolveElementInstanceKey(reader, "job-iter-2", { processInstanceKey: "pi-1" }), "ei-2");
  assertEquals(await resolveElementInstanceKey(reader, "job-iter-3", { processInstanceKey: "pi-1" }), "ei-3");
});

test("scopes the engine search to JOB parks, and to the process instance when known", async () => {
  const reader = fakeReader([
    jobPark({ elementInstanceKey: "ei-a", jobKey: "job-a", processInstanceKey: "pi-1" }),
    jobPark({ elementInstanceKey: "ei-b", jobKey: "job-b", processInstanceKey: "pi-2" }),
  ]);
  assertEquals(await resolveElementInstanceKey(reader, "job-b", { processInstanceKey: "pi-2" }), "ei-b");
  assertEquals(reader.calls.length, 1);
  assertEquals(reader.calls[0].waitStateType, "JOB");
  assertEquals(reader.calls[0].processInstanceKey, "pi-2");
});

test("#1509 a lookup with no process instance is REFUSED — never an unscoped wait-state search", async () => {
  const reader = fakeReader([jobPark({ elementInstanceKey: "ei-b", jobKey: "job-b", processInstanceKey: "pi-2" })]);
  await assertRejects(() => resolveElementInstanceKey(reader, "job-b", { processInstanceKey: "" }), UnscopedJobLookupError);
  await assertRejects(() => resolveJobPlacement(reader, "job-b", { processInstanceKey: "  " }), UnscopedJobLookupError);
  assertEquals(reader.calls.length, 0, "no engine search was made");
});

test("returns undefined when the job is not parked (completed / released) or jobKey is empty", async () => {
  const reader = fakeReader([jobPark({ elementInstanceKey: "ei-1", jobKey: "job-live" })]);
  assertEquals(await resolveElementInstanceKey(reader, "job-gone", { processInstanceKey: "pi-1" }), undefined);
  assertEquals(await resolveElementInstanceKey(reader, "", { processInstanceKey: "pi-1" }), undefined);
});

test("ignores a non-JOB park that happens to share the process instance", async () => {
  const parks: ElementInstanceWaitState[] = [
    { elementInstanceKey: "ei-msg", processInstanceKey: "pi-1", elementId: "wait", waitStateType: "MESSAGE", messageName: "m" },
    jobPark({ elementInstanceKey: "ei-job", jobKey: "job-x", processInstanceKey: "pi-1" }),
  ];
  // Even if the engine ignored the JOB filter, only the JOB park's jobKey can match.
  const reader: ElementInstanceWaitStateReader = {
    searchElementInstanceWaitStates: () => Promise.resolve(parks),
  };
  assertEquals(await resolveElementInstanceKey(reader, "job-x", { processInstanceKey: "pi-1" }), "ei-job");
});

// ── #948: the full job placement (process instance + element + root) ────────────────────────────

test("#948 resolveJobPlacement returns the park's process instance and element alongside the element instance", async () => {
  const reader = fakeReader([
    jobPark({ elementInstanceKey: "ei-9", jobKey: "job-9", processInstanceKey: "pi-child", elementId: "implement" }),
  ]);
  assertEquals(await resolveJobPlacement(reader, "job-9", { processInstanceKey: "pi-child" }), {
    elementInstanceKey: "ei-9",
    processInstanceKey: "pi-child",
    elementId: "implement",
  });
  assertEquals(await resolveJobPlacement(reader, "job-gone", { processInstanceKey: "pi-child" }), undefined);
});

test("#948 resolveJobPlacement resolves the ROOT process instance of a callActivity child via the engine", async () => {
  const parks = [jobPark({ elementInstanceKey: "ei-9", jobKey: "job-9", processInstanceKey: "pi-child", elementId: "implement" })];
  const seen: unknown[] = [];
  const reader = {
    ...fakeReader(parks),
    searchProcessInstances: (filter?: { processInstanceKeys?: string[] }) => {
      seen.push(filter);
      return Promise.resolve([
        { processInstanceKey: "pi-child", rootProcessInstanceKey: "pi-root", parentProcessInstanceKey: "pi-root", state: "ACTIVE" },
      ] as never);
    },
  };
  const placement = await resolveJobPlacement(reader, "job-9", { processInstanceKey: "pi-child" });
  assertEquals(placement?.rootProcessInstanceKey, "pi-root");
  assertEquals(placement?.processInstanceKey, "pi-child");
  assertEquals(seen, [{ processInstanceKeys: ["pi-child"] }]);
});

test("#948 a failing root lookup is advisory — the placement still resolves without a root", async () => {
  const reader = {
    ...fakeReader([jobPark({ elementInstanceKey: "ei-9", jobKey: "job-9", processInstanceKey: "pi-child" })]),
    searchProcessInstances: () => Promise.reject(new Error("engine down")),
  };
  const placement = await resolveJobPlacement(reader, "job-9", { processInstanceKey: "pi-child" });
  assertEquals(placement?.processInstanceKey, "pi-child");
  assertEquals(placement?.rootProcessInstanceKey, undefined);
});

test("#948 makeElementInstanceResolver yields the placement", async () => {
  const resolve = makeElementInstanceResolver(
    fakeReader([jobPark({ elementInstanceKey: "ei-1", jobKey: "job-1", processInstanceKey: "pi-1", elementId: "agent" })]),
  );
  assertEquals(await resolve("job-1", { processInstanceKey: "pi-1" }), { elementInstanceKey: "ei-1", processInstanceKey: "pi-1", elementId: "agent" });
});

test("#948 the bound resolver caches an instance's (immutable) root — one engine read per process instance", async () => {
  let reads = 0;
  const reader = {
    ...fakeReader([jobPark({ elementInstanceKey: "ei-1", jobKey: "job-1", processInstanceKey: "pi-child" })]),
    searchProcessInstances: () => {
      reads++;
      return Promise.resolve([{ processInstanceKey: "pi-child", rootProcessInstanceKey: "pi-root", state: "ACTIVE" }] as never);
    },
  };
  const resolve = makeElementInstanceResolver(reader);
  assertEquals((await resolve("job-1", { processInstanceKey: "pi-child" }))?.rootProcessInstanceKey, "pi-root");
  assertEquals((await resolve("job-1", { processInstanceKey: "pi-child" }))?.rootProcessInstanceKey, "pi-root");
  assertEquals(reads, 1);
});

// ── #1509: every lookup is scoped; a known element instance short-circuits ───────────────────────

test("#1509 a known element instance + element id short-circuits the engine search", async () => {
  const reader = fakeReader([jobPark({ elementInstanceKey: "ei-1", jobKey: "job-1", processInstanceKey: "pi-1" })]);
  assertEquals(await resolveElementInstanceKey(reader, "job-1", { processInstanceKey: "pi-1", elementInstanceKey: "ei-known" }), "ei-known");
  const resolve = makeElementInstanceResolver(reader);
  assertEquals(await resolve("job-1", { processInstanceKey: "pi-1", elementInstanceKey: "ei-known", elementId: "agent" }), {
    elementInstanceKey: "ei-known",
    processInstanceKey: "pi-1",
    elementId: "agent",
  });
  assertEquals(reader.calls.length, 0, "no wait-state search when the job's placement is already known");
});

test("#1509 the bound resolver derives an unknown process instance from processInstanceOf, then searches SCOPED", async () => {
  const reader = fakeReader([jobPark({ elementInstanceKey: "ei-1", jobKey: "job-1", processInstanceKey: "pi-7" })]);
  const looked: string[] = [];
  const resolve = makeElementInstanceResolver(reader, {
    processInstanceOf: (jobKey) => {
      looked.push(jobKey);
      return Promise.resolve("pi-7");
    },
  });
  assertEquals((await resolve("job-1", { processInstanceKey: undefined }))?.elementInstanceKey, "ei-1");
  assertEquals(looked, ["job-1"]);
  assertEquals(reader.calls, [{ waitStateType: "JOB", processInstanceKey: "pi-7" }]);
});

test("#1509 every resolver call is scoped: an underivable process instance rejects without searching", async () => {
  const reader = fakeReader([jobPark({ elementInstanceKey: "ei-1", jobKey: "job-1" })]);
  const resolve = makeElementInstanceResolver(reader, { processInstanceOf: () => Promise.resolve(undefined) });
  await assertRejects(() => resolve("job-1", { processInstanceKey: undefined }), UnscopedJobLookupError);
  await assertRejects(() => makeElementInstanceResolver(reader)("job-1", { processInstanceKey: "" }), UnscopedJobLookupError);
  assertEquals(reader.calls.length, 0);
});

test("#1874 firstProcessInstanceOf: a ledger miss falls through to the next source; the first non-blank wins", async () => {
  const seen: string[] = [];
  const of = firstProcessInstanceOf(
    async (k) => {
      seen.push(`ledger:${k}`);
      return k === "ledgered" ? "pi-ledger" : null;
    },
    async (k) => {
      seen.push(`engine:${k}`);
      return " pi-engine ";
    },
  );
  assertEquals(await of("ledgered"), "pi-ledger");
  assertEquals(await of("fresh"), "pi-engine");
  assertEquals(seen, ["ledger:ledgered", "ledger:fresh", "engine:fresh"], "the engine is consulted only on a ledger miss");
});

test("#1874 jobProcessInstanceFromEngine is a KEYED jobs search by jobKey (never an unscoped wait-state scan)", async () => {
  const bodies: unknown[] = [];
  const urls: string[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    urls.push(String(url));
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ items: [{ jobKey: "j-1", processInstanceKey: "pi-7", state: "COMPLETED" }] }));
  };
  const lookup = jobProcessInstanceFromEngine({ restAddress: "http://localhost:8080/v2/" }, fetchImpl);
  assertEquals(await lookup("j-1"), "pi-7", "a completed job still resolves its process instance");
  assertEquals(urls, ["http://localhost:8080/v2/jobs/search"]);
  assertEquals(bodies, [{ filter: { jobKey: "j-1" }, page: { limit: 1 } }]);
  assertEquals(await lookup("other"), undefined, "a row for a different job is never trusted");
  const failing = jobProcessInstanceFromEngine({ restAddress: "http://localhost:8080/v2" }, async () => new Response("", { status: 503 }));
  await assertRejects(() => failing("j-1"), Error);
});

test("#1874 a stream registered before its ledger row resolves SCOPED through the jobKey lookup", async () => {
  const reader = fakeReader([jobPark({ elementInstanceKey: "ei-1", jobKey: "job-1", processInstanceKey: "pi-1" })]);
  const resolve = makeElementInstanceResolver(reader, {
    processInstanceOf: firstProcessInstanceOf(
      async () => undefined,
      async () => "pi-1",
    ),
  });
  assertEquals((await resolve("job-1", { processInstanceKey: undefined }))?.elementInstanceKey, "ei-1");
  assertEquals(reader.calls, [{ waitStateType: "JOB", processInstanceKey: "pi-1" }]);
});
