// Tests for app/activationPasses.ts — split out of app/service.test.ts (issue #1473).

import { withTrackingViews } from "../test/trackingViews.ts";
import { fetchActiveDeliveryIncident, latestLeasedJob, pollFeatureJobActivationImpl, pollIncidentsImpl, pollJobActivationImpl } from "./activationPasses.ts";
import { assertEquals } from "#test-assert";
import { test } from "node:test";
import { featureActivationFetch, featureLeaseFixture, incidentFetch, jobActivationData, jobActivationFetch, memOpen, memTable } from "../test/serviceHarness.ts";


test("pollIncidents mirrors an ACTIVE incident onto the PR row, then clears it, leaving status untouched", async () => {
  const row = {
    pr_key: "owner/repo#7",
    repo: "owner/repo",
    number: 7,
    status: "converging",
    process_key: "PI-7",
    incident_key: null as string | null,
    incident_message: null as string | null,
    updated_at: "t0",
  };
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [row], key: "pr_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const headers = { "content-type": "application/json" };

  const prevFetch = globalThis.fetch;

  // Red-ish: with an ACTIVE incident on the instance, the pass must surface it (before this
  // feature the columns stayed null and the incident was invisible).
  globalThis.fetch = incidentFetch({
    "PI-7": [{ incidentKey: "INC-1", errorMessage: "boom: unhandled error", state: "ACTIVE", creationTime: "2024-01-01T00:00:00Z" }],
  }) as typeof fetch;
  try {
    await pollIncidentsImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(row.incident_key, "INC-1");
  assertEquals(row.incident_message, "boom: unhandled error");
  assertEquals(row.status, "converging"); // orthogonal: status is never touched

  // Green: once the engine reports no active incident, the columns clear idempotently.
  globalThis.fetch = incidentFetch({ "PI-7": [] }) as typeof fetch;
  try {
    await pollIncidentsImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(row.incident_key, null);
  assertEquals(row.incident_message, null);
  assertEquals(row.status, "converging");
});

test("pollIncidents never queries a PR with no live instance and clears any stale incident", async () => {
  const noKey = {
    pr_key: "owner/repo#8",
    status: "converging",
    process_key: null as string | null,
    incident_key: "STALE-A",
    incident_message: "left over",
    updated_at: "t0",
  };
  const terminal = {
    pr_key: "owner/repo#9",
    status: "merged",
    process_key: "PI-9",
    incident_key: "STALE-B",
    incident_message: "left over",
    updated_at: "t0",
  };
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [noKey, terminal], key: "pr_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const headers = { "content-type": "application/json" };

  const prevFetch = globalThis.fetch;
  // Any fetch here is a bug — neither PR has a live instance to inspect.
  globalThis.fetch = (() => {
    throw new Error("pollIncidents must not query a PR with no live instance");
  }) as typeof fetch;
  try {
    await pollIncidentsImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(noKey.incident_key, null);
  assertEquals(noKey.incident_message, null);
  assertEquals(terminal.incident_key, null);
  assertEquals(terminal.incident_message, null);
});

test("pollIncidents picks the oldest incident by creationTime, sorting a missing timestamp last", async () => {
  const row = {
    pr_key: "owner/repo#11",
    status: "converging",
    process_key: "PI-11",
    incident_key: null as string | null,
    incident_message: null as string | null,
    updated_at: "t0",
  };
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [row], key: "pr_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const headers = { "content-type": "application/json" };

  const prevFetch = globalThis.fetch;
  // A no-`creationTime` incident must not masquerade as the oldest (empty-string sort bug): the
  // real earliest ISO timestamp wins even when a timestamp-less incident is returned first.
  globalThis.fetch = incidentFetch({
    "PI-11": [
      { incidentKey: "INC-NOTS", errorMessage: "no timestamp", state: "ACTIVE" },
      { incidentKey: "INC-OLD", errorMessage: "the first fault", state: "ACTIVE", creationTime: "2024-01-01T00:00:00Z" },
      { incidentKey: "INC-NEW", errorMessage: "a later fault", state: "ACTIVE", creationTime: "2024-06-01T00:00:00Z" },
    ],
  }) as typeof fetch;
  try {
    await pollIncidentsImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(row.incident_key, "INC-OLD");
  assertEquals(row.incident_message, "the first fault");
});

// Issue #931: the mirror must carry the incident's `errorType` and `creationTime` (not just key +
// message) so `/status` can show WHAT broke and SINCE WHEN, and it must cover a delivery-graph
// run's instance too — a delivery parked on an engine incident was just as invisible as a PR.
test("pollIncidents mirrors errorType + creationTime alongside the key/message, and clears them with the incident", async () => {
  const row = {
    pr_key: "owner/repo#12",
    status: "converging",
    process_key: "PI-12",
    incident_key: null as string | null,
    incident_type: null as string | null,
    incident_message: null as string | null,
    incident_since: null as string | null,
    updated_at: "t0",
  };
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [row], key: "pr_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const headers = { "content-type": "application/json" };

  const prevFetch = globalThis.fetch;
  globalThis.fetch = incidentFetch({
    "PI-12": [{
      incidentKey: "598235",
      errorType: "JOB_NO_RETRIES",
      errorMessage: 'agent "nano-coder" failed: no output and no subtree progress for >= 300000ms (idle)',
      state: "ACTIVE",
      creationTime: "2026-11-09T01:00:00.000Z",
    }],
  }) as typeof fetch;
  try {
    await pollIncidentsImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(row.incident_key, "598235");
  assertEquals(row.incident_type, "JOB_NO_RETRIES");
  assertEquals(row.incident_message, 'agent "nano-coder" failed: no output and no subtree progress for >= 300000ms (idle)');
  assertEquals(row.incident_since, "2026-11-09T01:00:00.000Z");
  assertEquals(row.status, "converging"); // orthogonal: the workflow transient is never touched

  // Once resolved, ALL FOUR columns clear idempotently — a stale `incident_since` must not linger.
  globalThis.fetch = incidentFetch({ "PI-12": [] }) as typeof fetch;
  try {
    await pollIncidentsImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(row.incident_key, null);
  assertEquals(row.incident_type, null);
  assertEquals(row.incident_message, null);
  assertEquals(row.incident_since, null);
});

test("pollIncidents mirrors an ACTIVE incident onto a delivery-graph run row, and skips a terminal run", async () => {
  const running = {
    run_key: "dg-1",
    status: "running",
    process_key: "PI-DG-1",
    incident_key: null as string | null,
    incident_type: null as string | null,
    incident_message: null as string | null,
    incident_since: null as string | null,
    updated_at: "t0",
  };
  const done = {
    run_key: "dg-2",
    status: "done",
    process_key: "PI-DG-2",
    incident_key: "STALE-DG",
    incident_type: "JOB_NO_RETRIES",
    incident_message: "left over",
    incident_since: "2026-11-08T00:00:00.000Z",
    updated_at: "t0",
  };
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    delivery_graph_runs: { rows: [running, done], key: "run_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const headers = { "content-type": "application/json" };

  const prevFetch = globalThis.fetch;
  globalThis.fetch = incidentFetch({
    "PI-DG-1": [{
      incidentKey: "INC-DG-1",
      errorType: "JOB_NO_RETRIES",
      errorMessage: "delivery node job exhausted retries",
      state: "ACTIVE",
      creationTime: "2026-11-09T03:00:00.000Z",
    }],
    // A terminal run's instance is gone — the pass must never query it (the stub would serve an
    // incident, so a query would wrongly overwrite the clearing below).
    "PI-DG-2": [{ incidentKey: "INC-DG-2", errorMessage: "ghost", state: "ACTIVE", creationTime: "2026-11-09T04:00:00.000Z" }],
  }) as typeof fetch;
  try {
    await pollIncidentsImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(running.incident_key, "INC-DG-1");
  assertEquals(running.incident_type, "JOB_NO_RETRIES");
  assertEquals(running.incident_message, "delivery node job exhausted retries");
  assertEquals(running.incident_since, "2026-11-09T03:00:00.000Z");
  assertEquals(running.status, "running"); // orthogonal: status untouched
  // Terminal run: the stale incident is cleared without ever consulting the engine.
  assertEquals(done.incident_key, null);
  assertEquals(done.incident_type, null);
  assertEquals(done.incident_message, null);
  assertEquals(done.incident_since, null);
});

test("pollJobActivation surfaces an activated adversarial-review agent (not just senior:pr-review)", async () => {
  const row = {
    pr_key: "owner/repo#20",
    status: "converging",
    process_key: "PI-20",
    active_worker: null as string | null,
    lease_until: null as string | null,
    updated_at: "t0",
  };
  const data = jobActivationData([row]);
  const headers = { "content-type": "application/json" };

  const prevFetch = globalThis.fetch;
  // The PR is mid adversarial pass: the only open job is `senior:adversarial-review`, leased by a
  // worker. Before the fix the pass filtered on `senior:pr-review` alone, found nothing, and left
  // `active_worker` null — the grid showed "queued" while this agent was actively working.
  globalThis.fetch = jobActivationFetch({
    "PI-20": [
      { type: "senior:adversarial-review", worker: "agent-adv", deadline: "2024-01-01T00:15:00Z", state: "CREATED" },
    ],
  }) as typeof fetch;
  try {
    await pollJobActivationImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(row.active_worker, "agent-adv");
  assertEquals(row.lease_until, "2024-01-01T00:15:00Z");
});

test("pollJobActivation keeps a live worker visible across the review-round ↔ adversarial handoff", async () => {
  const row = {
    pr_key: "owner/repo#21",
    status: "converging",
    process_key: "PI-21",
    active_worker: null as string | null,
    lease_until: null as string | null,
    updated_at: "t0",
  };
  const data = jobActivationData([row]);
  const headers = { "content-type": "application/json" };

  const prevFetch = globalThis.fetch;
  try {
    // Leg 1: the review-round agent (`senior:pr-review`) is working.
    globalThis.fetch = jobActivationFetch({
      "PI-21": [
        { type: "senior:pr-review", worker: "agent-review", deadline: "2024-01-01T00:10:00Z", state: "CREATED" },
      ],
    }) as typeof fetch;
    await pollJobActivationImpl(data, "http://engine/v2", headers);
    assertEquals(row.active_worker, "agent-review");

    // Leg 2: the loop handed off to the adversarial pass (`senior:adversarial-review`) — same
    // `converging` status, different job type. The grid must keep showing "agent working", not
    // flash "queued".
    globalThis.fetch = jobActivationFetch({
      "PI-21": [
        { type: "senior:adversarial-review", worker: "agent-adv", deadline: "2024-01-01T00:20:00Z", state: "CREATED" },
      ],
    }) as typeof fetch;
    await pollJobActivationImpl(data, "http://engine/v2", headers);
    assertEquals(row.active_worker, "agent-adv");
    assertEquals(row.lease_until, "2024-01-01T00:20:00Z");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("pollJobActivation excludes a non-agent job and reports an unactivated agent job as queued", async () => {
  const row = {
    pr_key: "owner/repo#22",
    status: "converging",
    process_key: "PI-22",
    active_worker: "stale-worker" as string | null,
    lease_until: "2024-01-01T00:05:00Z" as string | null,
    updated_at: "t0",
  };
  const data = jobActivationData([row]);
  const headers = { "content-type": "application/json" };

  const prevFetch = globalThis.fetch;
  try {
    // An internal `pr.*` worker job is open and "leased" — but it is not a convergence agent, so it
    // must NOT keep `active_worker` lit even if the engine ignores the wire `$in` type filter. Pass
    // `ignoreTypeFilter` so the mock returns the non-agent item UNFILTERED (an engine that ignores
    // `$in`): the defensive client-side `.includes(j.type)` re-filter in `pollJobActivationImpl` is
    // then what excludes it — so the assertion genuinely guards that branch (a wire-filtered stub
    // would pass even if the defensive check were deleted).
    globalThis.fetch = jobActivationFetch(
      {
        "PI-22": [
          { type: "pr.capture-head", worker: "host-internal", deadline: "2024-01-01T00:30:00Z", state: "CREATED" },
        ],
      },
      { ignoreTypeFilter: true },
    ) as typeof fetch;
    await pollJobActivationImpl(data, "http://engine/v2", headers);
    assertEquals(row.active_worker, null);
    assertEquals(row.lease_until, null);

    // A merely-created (queued) agent job carries no worker yet → still "queued" (lease null).
    globalThis.fetch = jobActivationFetch({
      "PI-22": [{ type: "senior:adversarial-review", state: "CREATED" }],
    }) as typeof fetch;
    await pollJobActivationImpl(data, "http://engine/v2", headers);
    assertEquals(row.active_worker, null);
    assertEquals(row.lease_until, null);
  } finally {
    globalThis.fetch = prevFetch;
  }
});


// Red/green regression (nano-workforce#102 review): the engine can hand back a numeric
// `processInstanceKey`, but the OpenAPI `SubmitResult.processKey` contract is `string | null`, so
// under api `validateResponses:"dev"` a raw number fails response validation. Stringifying at the
// source also keeps the returned key aligned with the DB-persisted `String(...)` value and dodges
// JS 53-bit precision limits for large 64-bit keys (which is why keys travel as strings in
// practice). `submitPr` must stringify it both in the returned body and the persisted row.
// Issue #971: a PR in `merging` must surface the merge-loop agent (fix-ci / rebase) that holds
// its job, and clear it when the job completes — not report `activeWorker: null` (looks wedged).
for (const jobType of ["senior:fix-ci", "senior:rebase"]) {
  test(`pollJobActivation surfaces a leased ${jobType} merge agent on a merging PR and clears it on completion`, async () => {
    const row = {
      pr_key: "owner/repo#30",
      status: "merging",
      process_key: "PI-30",
      active_worker: null as string | null,
      lease_until: null as string | null,
      updated_at: "t0",
    };
    const data = jobActivationData([row]);
    const headers = { "content-type": "application/json" };
    const prevFetch = globalThis.fetch;
    try {
      globalThis.fetch = jobActivationFetch({
        "PI-30": [{ type: jobType, worker: "agent-m", deadline: "2024-01-01T00:20:00Z", state: "CREATED" }],
      }) as typeof fetch;
      await pollJobActivationImpl(data, "http://engine/v2", headers);
      assertEquals(row.active_worker, "agent-m");
      assertEquals(row.lease_until, "2024-01-01T00:20:00Z");
      // Job completes: no open job left → lease clears.
      globalThis.fetch = jobActivationFetch({ "PI-30": [] }) as typeof fetch;
      await pollJobActivationImpl(data, "http://engine/v2", headers);
      assertEquals(row.active_worker, null);
      assertEquals(row.lease_until, null);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
}

test("pollJobActivation does not let a convergence-agent job masquerade on a merging PR", async () => {
  const row = {
    pr_key: "owner/repo#31",
    status: "merging",
    process_key: "PI-31",
    active_worker: null as string | null,
    lease_until: null as string | null,
    updated_at: "t0",
  };
  const data = jobActivationData([row]);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = jobActivationFetch(
    { "PI-31": [{ type: "senior:pr-review", worker: "stale", deadline: "x", state: "CREATED" }] },
    { ignoreTypeFilter: true },
  ) as typeof fetch;
  try {
    await pollJobActivationImpl(data, "http://engine/v2", { "content-type": "application/json" });
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(row.active_worker, null);
});

test("pollFeatureJobActivation surfaces the implement-cell agent lease on a running feature (issue #1071)", async () => {
  const run = { feature_key: "o/r#1", status: "running", process_key: "F-1", active_worker: null as string | null, lease_until: null as string | null, updated_at: "t0" };
  const stopped = { feature_key: "o/r#2", status: "opened", process_key: "F-2", active_worker: "stale", lease_until: "x", updated_at: "t0" };
  const stores: Record<string, { rows: unknown[]; key: string }> = { feature_runs: { rows: [run, stopped], key: "feature_key" } };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const prevFetch = globalThis.fetch;
  globalThis.fetch = featureActivationFetch(
    { "F-1": ["CELL-1"] },
    { "CELL-1": [{ type: "senior:feature", worker: "agent-impl", deadline: "2024-01-01T02:00:00Z", state: "CREATED" }] },
  ) as typeof fetch;
  try {
    await pollFeatureJobActivationImpl(data, "http://engine/v2", { "content-type": "application/json" });
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(run.active_worker, "agent-impl");
  assertEquals(run.lease_until, "2024-01-01T02:00:00Z");
  assertEquals(stopped.active_worker, null);
  assertEquals(stopped.lease_until, null);
});

test("pollFeatureJobActivation never publishes an old instance's lease onto a re-seeded run (issue #1071 review)", async () => {
  const run = { feature_key: "o/r#1", status: "running", process_key: "F-1", active_worker: null as string | null, lease_until: null as string | null, updated_at: "t0" };
  const stores: Record<string, { rows: unknown[]; key: string }> = { feature_runs: { rows: [run], key: "feature_key" } };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const inner = featureActivationFetch(
    { "F-1": ["CELL-1"] },
    { "CELL-1": [{ type: "senior:feature", worker: "old-agent", deadline: "2024-01-01T02:00:00Z", state: "CREATED" }] },
  );
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    // startFeature re-seeds the row mid-walk: the old key is replaced.
    run.process_key = "F-NEW";
    return inner(url, init);
  }) as typeof fetch;
  try {
    await pollFeatureJobActivationImpl(data, "http://engine/v2", { "content-type": "application/json" });
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(run.active_worker, null, "the replaced run must not inherit the old agent");
  assertEquals(run.lease_until, null);
});

test("pollFeatureJobActivation keeps the last-known lease when an incomplete walk only finds a queued job (issue #1071 review)", async () => {
  const run = { feature_key: "o/r#1", status: "running", process_key: "F-1", active_worker: "agent-impl" as string | null, lease_until: "2024-01-01T02:00:00Z" as string | null, updated_at: "t0" };
  const stores: Record<string, { rows: unknown[]; key: string }> = { feature_runs: { rows: [run], key: "feature_key" } };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const jobs = jobActivationFetch({ "F-1": [{ type: "senior:feature", state: "CREATED" }] });
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url.toString();
    // The descendant search fails → the walk is incomplete (the leased cell is unvisited).
    if (u.endsWith("/process-instances/search")) return new Response("boom", { status: 500 });
    return jobs(url, init);
  }) as typeof fetch;
  try {
    await pollFeatureJobActivationImpl(data, "http://engine/v2", { "content-type": "application/json" });
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(run.active_worker, "agent-impl", "a queued job in a partial walk must not clear the lease");
  assertEquals(run.lease_until, "2024-01-01T02:00:00Z");
});

// Issue #1071 review: lease precedence among several open jobs — latest deadline (as an instant) wins
// in EVERY input ordering; unleased/foreign-type jobs never win.
test("latestLeasedJob: latest deadline wins regardless of order, compared as instants", () => {
  const a = { type: "senior:feature", worker: "a", deadline: "2024-01-01T02:00:00Z" };
  const b = { type: "senior:feature", worker: "b", deadline: "2024-01-01T03:00:00.5Z" };
  const c = { type: "senior:feature", worker: "c", deadline: "2024-01-01T04:30:00+02:00" }; // = 02:30Z
  for (const order of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) {
    assertEquals(latestLeasedJob(order, ["senior:feature"])?.worker, "b", JSON.stringify(order.map((j) => j.worker)));
  }
});

test("latestLeasedJob: a queued job or a foreign type never wins; an undated lease ranks below a dated one", () => {
  const queued = { type: "senior:feature", worker: "", deadline: "2099-01-01T00:00:00Z" };
  const foreign = { type: "pr.slice-branch", worker: "w", deadline: "2099-01-01T00:00:00Z" };
  const undated = { type: "senior:feature", worker: "undated" };
  const dated = { type: "senior:feature", worker: "dated", deadline: "2024-01-01T00:00:00Z" };
  assertEquals(latestLeasedJob([queued, foreign, undated, dated], ["senior:feature"])?.worker, "dated");
  assertEquals(latestLeasedJob([dated, undated, foreign, queued], ["senior:feature"])?.worker, "dated");
  assertEquals(latestLeasedJob([undated, queued], ["senior:feature"])?.worker, "undated");
  assertEquals(latestLeasedJob([queued, foreign], ["senior:feature"]), undefined);
});

test("pollFeatureJobActivation: the latest-deadline lease across root + child instances wins (issue #1071 review)", async () => {
  for (const [rootDl, cellDl, want] of [["2024-01-01T05:00:00Z", "2024-01-01T02:00:00Z", "root-agent"], ["2024-01-01T01:00:00Z", "2024-01-01T02:00:00Z", "cell-agent"]] as const) {
    const run = { feature_key: "o/r#1", status: "running", process_key: "F-1", active_worker: null, lease_until: null, updated_at: "t0" };
    const data = featureLeaseFixture(run);
    const prevFetch = globalThis.fetch;
    globalThis.fetch = featureActivationFetch(
      { "F-1": ["CELL-1"] },
      {
        "F-1": [{ type: "senior:feature", worker: "root-agent", deadline: rootDl, state: "CREATED" }],
        "CELL-1": [{ type: "senior:feature", worker: "cell-agent", deadline: cellDl, state: "CREATED" }],
      },
    ) as typeof fetch;
    try {
      await pollFeatureJobActivationImpl(data, "http://engine/v2", { "content-type": "application/json" });
    } finally {
      globalThis.fetch = prevFetch;
    }
    assertEquals(run.active_worker, want);
  }
});

test("pollFeatureJobActivation: a failing job search (non-ok or throw) keeps the last-known lease (issue #1071 review)", async () => {
  for (const mode of ["status", "throw"] as const) {
    const run = { feature_key: "o/r#1", status: "running", process_key: "F-1", active_worker: "agent-impl", lease_until: "2024-01-01T02:00:00Z", updated_at: "t0" };
    const data = featureLeaseFixture(run);
    const inner = featureActivationFetch({ "F-1": ["CELL-1"] }, { "F-1": [] });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.endsWith("/jobs/search") && JSON.parse(String(init?.body)).filter.processInstanceKey === "CELL-1") {
        if (mode === "throw") throw new Error("ECONNRESET");
        return new Response("boom", { status: 503 });
      }
      return inner(url, init);
    }) as typeof fetch;
    const prevErr = console.error;
    console.error = () => {};
    try {
      await pollFeatureJobActivationImpl(data, "http://engine/v2", { "content-type": "application/json" });
    } finally {
      globalThis.fetch = prevFetch;
      console.error = prevErr;
    }
    assertEquals(run.active_worker, "agent-impl", mode);
    assertEquals(run.lease_until, "2024-01-01T02:00:00Z", mode);
  }
});

test("pollFeatureJobActivation: a complete walk with no leased job clears the lease (issue #1071 review)", async () => {
  const run = { feature_key: "o/r#1", status: "running", process_key: "F-1", active_worker: "agent-impl", lease_until: "2024-01-01T02:00:00Z", updated_at: "t0" };
  const data = featureLeaseFixture(run);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = featureActivationFetch({ "F-1": ["CELL-1"] }, { "CELL-1": [{ type: "senior:feature", state: "CREATED" }] }) as typeof fetch;
  try {
    await pollFeatureJobActivationImpl(data, "http://engine/v2", { "content-type": "application/json" });
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(run.active_worker, null);
  assertEquals(run.lease_until, null);
});

// PR #1839 review: a delivery run's wait-probe jobs run in CHILD `wait-probe` instances, so a failed
// last attempt parks its incident on the child — the run's mirror must still surface it.
test("pollIncidents mirrors a delivery run's wait-probe CHILD incident onto the run row", async () => {
  const running = {
    run_key: "dg-1",
    status: "running",
    process_key: "PI-DG-1",
    incident_key: null as string | null,
    incident_type: null as string | null,
    incident_message: null as string | null,
    incident_since: null as string | null,
    updated_at: "t0",
  };
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    delivery_graph_runs: { rows: [running], key: "run_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const prevFetch = globalThis.fetch;
  globalThis.fetch = incidentFetch(
    {
      "PI-DG-1": [],
      "PI-PROBE-1": [{ incidentKey: "INC-PROBE", errorType: "JOB_NO_RETRIES", errorMessage: "probe failed", state: "ACTIVE", creationTime: "2026-11-09T05:00:00.000Z" }],
    },
    { "PI-DG-1": ["PI-PROBE-1"] },
  ) as typeof fetch;
  try {
    await pollIncidentsImpl(data, "http://engine/v2", { "content-type": "application/json" });
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(running.incident_key, "INC-PROBE");
  assertEquals(running.incident_message, "probe failed");
});

// Issue #1814: an agent node's work-SLA check runs in a CHILD `agent-work-sla` instance; a check that
// exhausts its retries parks its incident there — the run's mirror must still surface it.
test("pollIncidents mirrors a delivery run's agent-work-sla CHILD incident onto the run row", async () => {
  const running = {
    run_key: "dg-1",
    status: "running",
    process_key: "PI-DG-1",
    incident_key: null as string | null,
    incident_type: null as string | null,
    incident_message: null as string | null,
    incident_since: null as string | null,
    updated_at: "t0",
  };
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    delivery_graph_runs: { rows: [running], key: "run_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const prevFetch = globalThis.fetch;
  globalThis.fetch = incidentFetch(
    {
      "PI-DG-1": [],
      "PI-SLA-1": [{ incidentKey: "INC-SLA", errorType: "JOB_NO_RETRIES", errorMessage: "sla check failed", state: "ACTIVE", creationTime: "2026-11-09T05:00:00.000Z" }],
    },
    {},
    { "PI-DG-1": ["PI-SLA-1"] },
  ) as typeof fetch;
  try {
    await pollIncidentsImpl(data, "http://engine/v2", { "content-type": "application/json" });
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(running.incident_key, "INC-SLA");
  assertEquals(running.incident_message, "sla check failed");
});

// PR #1907 review: enrollment runs in a CHILD `converge-cell` instance; an exhausted enrollment parks
// its incident there — the run's mirror (and the retry door, same reader) must still surface it.
test("pollIncidents mirrors a delivery run's converge-cell CHILD incident onto the run row", async () => {
  const running = {
    run_key: "dg-1",
    status: "running",
    process_key: "PI-DG-1",
    incident_key: null as string | null,
    incident_type: null as string | null,
    incident_message: null as string | null,
    incident_since: null as string | null,
    updated_at: "t0",
  };
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    delivery_graph_runs: { rows: [running], key: "run_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const prevFetch = globalThis.fetch;
  globalThis.fetch = incidentFetch(
    {
      "PI-DG-1": [],
      "PI-CELL-1": [{ incidentKey: "INC-ENROLL", errorType: "JOB_NO_RETRIES", errorMessage: "enroll failed", state: "ACTIVE", creationTime: "2026-11-09T05:00:00.000Z" }],
    },
    {},
    {},
    { "PI-DG-1": ["PI-CELL-1"] },
  ) as typeof fetch;
  try {
    await pollIncidentsImpl(data, "http://engine/v2", { "content-type": "application/json" });
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(running.incident_key, "INC-ENROLL");
  assertEquals(running.incident_message, "enroll failed");
});

test("fetchActiveDeliveryIncident walks every delivery child process (converge-cell and delivery-connector included)", async () => {
  const seen: string[] = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (String(url).endsWith("/process-instances/search")) seen.push(body.filter.processDefinitionId);
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  }) as typeof fetch;
  try {
    assertEquals(await fetchActiveDeliveryIncident("http://engine/v2", { "content-type": "application/json" }, "PI-X"), null);
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(seen, ["wait-probe", "agent-work-sla", "converge-cell", "delivery-connector"]);
});

// PR #1839 closer-look: the wait-probe child lookup must page past the first 100 ACTIVE children.
test("pollIncidents mirrors a wait-probe child incident that sits on the SECOND page of children", async () => {
  const running = {
    run_key: "dg-2",
    status: "running",
    process_key: "PI-DG-2",
    incident_key: null as string | null,
    incident_type: null as string | null,
    incident_message: null as string | null,
    incident_since: null as string | null,
    updated_at: "t0",
  };
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    delivery_graph_runs: { rows: [running], key: "run_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const firstPage = Array.from({ length: 100 }, (_, i) => `PI-CLEAN-${i}`);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = incidentFetch(
    {
      "PI-DG-2": [],
      "PI-PROBE-LATE": [{ incidentKey: "INC-LATE", errorType: "JOB_NO_RETRIES", errorMessage: "late probe failed", state: "ACTIVE", creationTime: "2026-11-09T05:00:00.000Z" }],
    },
    { "PI-DG-2": [...firstPage, "PI-PROBE-LATE"] },
  ) as typeof fetch;
  try {
    await pollIncidentsImpl(data, "http://engine/v2", { "content-type": "application/json" });
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(running.incident_key, "INC-LATE");
  assertEquals(running.incident_message, "late probe failed");
});
