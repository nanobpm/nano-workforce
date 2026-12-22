// Tests for app/gatePasses.ts — split out of app/service.test.ts (issue #1473).

import { withTrackingViews } from "../test/trackingViews.ts";
import { pollCapabilityGatesImpl, pollWaveGatesImpl } from "./gatePasses.ts";
import { assertEquals } from "#test-assert";
import { test } from "node:test";
import { ambiguousSubscriptionFetch, capsDataLayer, capsEngine, capsProbeExec, capsSubscriptionFetch, closedMemberFetch, memOpen, memTable, subscriptionFetch, withGithubOff } from "../test/serviceHarness.ts";


test("pollWaveGatesImpl is level-triggered: PRs merged before the token arrives never lose the wave-merged signal (#262)", async () => {
  await withGithubOff(async () => {
    const PLAN_KEY = "owner/repo#67";
    const PI = "PI-13794";
    // Wave 1 opened two PRs; both are already MERGED (tracked rows → isDepMerged resolves from DB).
    const plan = {
      plan_key: PLAN_KEY,
      process_key: PI,
      gate_wave: 1 as number | null,
      updated_at: "t0",
    };
    const stores: Record<string, { rows: unknown[]; key: string }> = {
      plans: { rows: [plan], key: "plan_key" },
      plan_tasks: {
        rows: [
          { id: "owner/repo#67:a", plan_key: PLAN_KEY, wave: 1, status: "opened", pr_key: "owner/repo#68" },
          { id: "owner/repo#67:b", plan_key: PLAN_KEY, wave: 1, status: "opened", pr_key: "owner/repo#69" },
        ],
        key: "id",
      },
      pull_requests: {
        rows: [
          { pr_key: "owner/repo#68", status: "merged" },
          { pr_key: "owner/repo#69", status: "merged" },
        ],
        key: "pr_key",
      },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
    } as any;

    const published: { name: string; correlationKey?: string }[] = [];
    const engine = {
      publishMessage: (input: { name: string; correlationKey?: string }) => {
        published.push(input);
        return Promise.resolve();
      },
    } as any;
    const headers = { "content-type": "application/json" };

    const openSubs = new Set<string>(); // token still upstream of wait-wave-merged → NO open subscription
    const prevFetch = globalThis.fetch;

    // Pass 1 — the losing ordering: wave 1's PRs are all merged, but the token is parked upstream on
    // the slow `trial-merge` job, so there is no open `wait-wave-merged` subscription yet. The old
    // single-shot barrier would publish-into-the-void and CLEAR `gate_wave`, stranding the epic.
    globalThis.fetch = subscriptionFetch(openSubs) as typeof fetch;
    try {
      await pollWaveGatesImpl(data, engine, "", "http://engine/v2", headers);
    } finally {
      globalThis.fetch = prevFetch;
    }
    // The signal must NOT have been fired into the void, and the gate must remain armed (not stranded).
    assertEquals(published.length, 0, "must not publish wave-merged with no open subscription");
    assertEquals(plan.gate_wave, 1, "gate_wave must stay armed until the barrier is actually released");

    // Pass 2 — the token has now advanced to `wait-wave-merged`, opening the subscription. The
    // level-triggered barrier re-publishes and correlates, releasing the token into wave 2.
    openSubs.add(PI);
    globalThis.fetch = subscriptionFetch(openSubs) as typeof fetch;
    try {
      await pollWaveGatesImpl(data, engine, "", "http://engine/v2", headers);
    } finally {
      globalThis.fetch = prevFetch;
    }
    assertEquals(published.length, 1, "must publish wave-merged once the subscription is open");
    assertEquals(published[0]?.name, "wave-merged");
    assertEquals(published[0]?.correlationKey, PLAN_KEY);
  });
});

test("pollWaveGatesImpl never releases the barrier on an unverifiable subscription item (missing/null/mismatched fields)", async () => {
  await withGithubOff(async () => {
    const PLAN_KEY = "owner/repo#67";
    const PI = "PI-13794";
    const plan = {
      plan_key: PLAN_KEY,
      process_key: PI,
      gate_wave: 1 as number | null,
      updated_at: "t0",
    };
    const stores: Record<string, { rows: unknown[]; key: string }> = {
      plans: { rows: [plan], key: "plan_key" },
      plan_tasks: {
        rows: [
          { id: "owner/repo#67:a", plan_key: PLAN_KEY, wave: 1, status: "opened", pr_key: "owner/repo#68" },
          { id: "owner/repo#67:b", plan_key: PLAN_KEY, wave: 1, status: "opened", pr_key: "owner/repo#69" },
        ],
        key: "id",
      },
      pull_requests: {
        rows: [
          { pr_key: "owner/repo#68", status: "merged" },
          { pr_key: "owner/repo#69", status: "merged" },
        ],
        key: "pr_key",
      },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
    } as any;

    const published: { name: string; correlationKey?: string }[] = [];
    const engine = {
      publishMessage: (input: { name: string; correlationKey?: string }) => {
        published.push(input);
        return Promise.resolve();
      },
    } as any;
    const headers = { "content-type": "application/json" };
    const prevFetch = globalThis.fetch;

    // Each of these items is ambiguous — it omits or mismatches a field the barrier requires. None
    // may be treated as an OPEN subscription for THIS plan, so none may release wave 1's gate.
    const ambiguousItems: unknown[][] = [
      [{}], // empty item — no fields at all
      [{ messageName: "wave-merged", correlationKey: PLAN_KEY }], // missing state
      [{ messageName: "wave-merged", correlationKey: PLAN_KEY, messageSubscriptionState: null }], // null state
      [{ correlationKey: PLAN_KEY, messageSubscriptionState: "CREATED" }], // missing messageName
      [{ messageName: "some-other-message", correlationKey: PLAN_KEY, messageSubscriptionState: "CREATED" }],
      [{ messageName: "wave-merged", messageSubscriptionState: "CREATED" }], // missing correlationKey
      [{ messageName: "wave-merged", correlationKey: "owner/repo#999", messageSubscriptionState: "CREATED" }],
    ];
    for (const items of ambiguousItems) {
      globalThis.fetch = ambiguousSubscriptionFetch(items) as typeof fetch;
      try {
        await pollWaveGatesImpl(data, engine, "", "http://engine/v2", headers);
      } finally {
        globalThis.fetch = prevFetch;
      }
    }
    assertEquals(published.length, 0, "must not publish wave-merged on an unverifiable subscription item");
    assertEquals(plan.gate_wave, 1, "gate_wave must stay armed while no OPEN subscription is confirmed");
  });
});

test("pollWaveGatesImpl releases the wave when a member PR is closed-unmerged and reconciles it terminal (#352)", async () => {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "test-token"; // token present → fetchPrState hits the stubbed REST GET
  try {
    const PLAN_KEY = "owner/repo#67";
    const PI = "PI-13794";
    const plan = { plan_key: PLAN_KEY, process_key: PI, gate_wave: 2 as number | null, updated_at: "t0" };
    const stores: Record<string, { rows: any[]; key: string }> = {
      plans: { rows: [plan], key: "plan_key" },
      plan_tasks: {
        rows: [
          // A surviving MERGED member (tracked row → no network) and a member whose PR was CLOSED
          // on GitHub without merging while its task was still `opened` (never reached merge stage).
          { id: "owner/repo#67:a", plan_key: PLAN_KEY, wave: 2, status: "opened", pr_key: "owner/repo#68" },
          { id: "owner/repo#67:b", plan_key: PLAN_KEY, wave: 2, status: "opened", pr_key: "owner/repo#70" },
        ],
        key: "id",
      },
      pull_requests: {
        rows: [
          { pr_key: "owner/repo#68", status: "merged" },
          { pr_key: "owner/repo#70", status: "converging" }, // not merged in the DB → falls to live GitHub read
        ],
        key: "pr_key",
      },
      merges: { rows: [], key: "id" },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
    } as any;

    const published: { name: string; correlationKey?: string }[] = [];
    const engine = {
      publishMessage: (input: { name: string; correlationKey?: string }) => {
        published.push(input);
        return Promise.resolve();
      },
    } as any;
    const headers = { "content-type": "application/json" };
    const prevFetch = globalThis.fetch;

    globalThis.fetch = closedMemberFetch(new Set([PI]), new Set([70])) as typeof fetch;
    try {
      await pollWaveGatesImpl(data, engine, "test-token", "http://engine/v2", headers);
    } finally {
      globalThis.fetch = prevFetch;
    }

    // The barrier RELEASES — the closed-unmerged member no longer wedges the wave.
    assertEquals(published.length, 1, "must publish wave-merged once the closed member is treated non-blocking");
    assertEquals(published[0]?.name, "wave-merged");
    assertEquals(published[0]?.correlationKey, PLAN_KEY);

    // The closed member is reconciled terminal: PR row + its plan_tasks row flip to `abandoned`,
    // and a terminal `merges` audit row is recorded (the canonical abandon writer).
    const prRow = stores.pull_requests.rows.find((r) => r.pr_key === "owner/repo#70");
    assertEquals(prRow?.status, "abandoned");
    const taskRow = stores.plan_tasks.rows.find((r) => r.id === "owner/repo#67:b");
    assertEquals(taskRow?.status, "abandoned");
    assertEquals(stores.merges.rows.length, 1);
    assertEquals((stores.merges.rows[0] as any).outcome, "abandoned");
    assertEquals((stores.merges.rows[0] as any).method, "pr-closed");
    // The surviving merged member is untouched.
    assertEquals(stores.plan_tasks.rows.find((r) => r.id === "owner/repo#67:a")?.status, "opened");
  } finally {
    if (prevMode !== undefined) process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    else delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    if (prevTok !== undefined) process.env["GITHUB_TOKEN"] = prevTok;
    else delete process.env["GITHUB_TOKEN"];
  }
});

test("pollCapabilityGatesImpl: releases a task once every need ships, starting the gate + publishing the resolved brief (#289)", async () => {
  const PLAN_KEY = "owner/repo#7";
  const PI = "PI-289";
  const TASK = "gap-a";
  const barrierKey = `${PLAN_KEY}:${TASK}`;
  const stores: Record<string, { rows: any[]; key: string }> = {
    plans: { rows: [{ plan_key: PLAN_KEY, process_key: PI }], key: "plan_key" },
    plan_task_needs: {
      rows: [
        {
          plan_key: PLAN_KEY,
          task_id: TASK,
          capability_ref: "nanobpm/nano-ide#274",
          package: "@nanobpm/urban",
          verify_command: null,
        },
      ],
      key: "plan_key",
    },
    capability_gates: { rows: [], key: "gate_key" },
  };
  const data = capsDataLayer(stores);
  const { engine, created, published } = capsEngine();
  const { exec, calls } = capsProbeExec(true);
  const headers = { "content-type": "application/json" };
  const open = new Set<string>([`${PI}|${barrierKey}`]);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = capsSubscriptionFetch(open) as typeof fetch;
  try {
    await pollCapabilityGatesImpl(data, engine, "http://engine/v2", headers, exec, {});
  } finally {
    globalThis.fetch = prevFetch;
  }

  // The durable readiness-gate was started exactly once, its instance key persisted.
  assertEquals(created.length, 1, "readiness-gate started exactly once");
  assertEquals(created[0]?.processDefinitionId, "readiness-gate");
  assertEquals(stores.capability_gates.rows.length, 1);
  assertEquals(stores.capability_gates.rows[0]?.process_key, "RG-1");
  assertEquals(stores.capability_gates.rows[0]?.status, "resolved");
  assertEquals(stores.capability_gates.rows[0]?.resolved_artifact, "@nanobpm/urban@0.54.0");

  // The barrier was released once with the late-bound brief pinning the LOWEST capability-bearing version.
  assertEquals(published.length, 1, "caps-resolved published once");
  assertEquals(published[0]?.name, "caps-resolved");
  assertEquals(published[0]?.correlationKey, barrierKey);
  const brief = String(published[0]?.variables?.["resolvedDepsBrief"] ?? "");
  assertEquals(brief.includes("@nanobpm/urban@0.54.0"), true, "brief pins the resolved artifact");
  assertEquals(brief.includes("nanobpm/nano-ide#274"), true, "brief names the capability ref");
  assertEquals(calls.length, 1, "one deterministic provenance lookup");
});

test("pollCapabilityGatesImpl: an unresolved need starts the gate but never releases the barrier (#289)", async () => {
  const PLAN_KEY = "owner/repo#8";
  const PI = "PI-290";
  const TASK = "gap-b";
  const barrierKey = `${PLAN_KEY}:${TASK}`;
  const stores: Record<string, { rows: any[]; key: string }> = {
    plans: { rows: [{ plan_key: PLAN_KEY, process_key: PI }], key: "plan_key" },
    plan_task_needs: {
      rows: [
        {
          plan_key: PLAN_KEY,
          task_id: TASK,
          capability_ref: "nanobpm/nano-ide#274",
          package: "@nanobpm/urban",
          verify_command: null,
        },
      ],
      key: "plan_key",
    },
    capability_gates: { rows: [], key: "gate_key" },
  };
  const data = capsDataLayer(stores);
  const { engine, created, published } = capsEngine();
  const { exec } = capsProbeExec(false); // capability not published yet
  const headers = { "content-type": "application/json" };
  const open = new Set<string>([`${PI}|${barrierKey}`]);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = capsSubscriptionFetch(open) as typeof fetch;
  try {
    await pollCapabilityGatesImpl(data, engine, "http://engine/v2", headers, exec, {});
  } finally {
    globalThis.fetch = prevFetch;
  }

  // The gate is still started (bounded/durable wait + operator escalation) but no release.
  assertEquals(created.length, 1, "gate started even while unresolved");
  assertEquals(stores.capability_gates.rows[0]?.status, "pending");
  assertEquals(stores.capability_gates.rows[0]?.resolved_artifact, null);
  assertEquals(published.length, 0, "barrier NOT released until the capability ships");
});

test("pollCapabilityGatesImpl: level-triggered — no publish and no re-probe when the barrier subscription is not open (#289)", async () => {
  const PLAN_KEY = "owner/repo#9";
  const PI = "PI-291";
  const TASK = "gap-c";
  const stores: Record<string, { rows: any[]; key: string }> = {
    plans: { rows: [{ plan_key: PLAN_KEY, process_key: PI }], key: "plan_key" },
    plan_task_needs: {
      rows: [
        {
          plan_key: PLAN_KEY,
          task_id: TASK,
          capability_ref: "nanobpm/nano-ide#274",
          package: "@nanobpm/urban",
          verify_command: null,
        },
      ],
      key: "plan_key",
    },
    capability_gates: { rows: [], key: "gate_key" },
  };
  const data = capsDataLayer(stores);
  const { engine, created, published } = capsEngine();
  const { exec, calls } = capsProbeExec(true);
  const headers = { "content-type": "application/json" };
  const prevFetch = globalThis.fetch;
  globalThis.fetch = capsSubscriptionFetch(new Set<string>()) as typeof fetch; // barrier not parked
  try {
    await pollCapabilityGatesImpl(data, engine, "http://engine/v2", headers, exec, {});
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(published.length, 0, "no publish into a subscription that is not open");
  assertEquals(created.length, 0, "no gate work until the task is parked at the barrier");
  assertEquals(calls.length, 0, "no provenance probe until the task is parked at the barrier");
});

test("pollCapabilityGatesImpl: idempotent — a resolved gate is reused without a re-probe or a second publish (#289)", async () => {
  const PLAN_KEY = "owner/repo#10";
  const PI = "PI-292";
  const TASK = "gap-d";
  const barrierKey = `${PLAN_KEY}:${TASK}`;
  const gateKey = `${PLAN_KEY}:${TASK}:nanobpm/nano-ide#274:@nanobpm/urban`;
  const stores: Record<string, { rows: any[]; key: string }> = {
    plans: { rows: [{ plan_key: PLAN_KEY, process_key: PI }], key: "plan_key" },
    plan_task_needs: {
      rows: [
        {
          plan_key: PLAN_KEY,
          task_id: TASK,
          capability_ref: "nanobpm/nano-ide#274",
          package: "@nanobpm/urban",
          verify_command: null,
        },
      ],
      key: "plan_key",
    },
    capability_gates: {
      rows: [
        {
          gate_key: gateKey,
          plan_key: PLAN_KEY,
          task_id: TASK,
          capability_ref: "nanobpm/nano-ide#274",
          package: "@nanobpm/urban",
          status: "resolved",
          resolved_artifact: "@nanobpm/urban@0.54.0",
          process_key: "RG-EXISTING",
          created_at: "t0",
          updated_at: "t0",
        },
      ],
      key: "gate_key",
    },
  };
  const data = capsDataLayer(stores);
  const { engine, created, published } = capsEngine();
  const { exec, calls } = capsProbeExec(true);
  const headers = { "content-type": "application/json" };
  const open = new Set<string>([`${PI}|${barrierKey}`]);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = capsSubscriptionFetch(open) as typeof fetch;
  try {
    await pollCapabilityGatesImpl(data, engine, "http://engine/v2", headers, exec, {});
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(created.length, 0, "already-started gate is never re-started");
  assertEquals(calls.length, 0, "already-resolved need is never re-probed");
  assertEquals(published.length, 1, "the still-parked barrier is released from the pinned artifact");
  assertEquals(published[0]?.correlationKey, barrierKey);
});

test("pollCapabilityGatesImpl: two needs sharing a capabilityRef across packages get distinct gate rows (#290)", async () => {
  // Regression for the gate_key collision: `capabilityGateKey` folds `package` into the key, so a task
  // that declares the SAME `capabilityRef` for two different packages tracks each `(capabilityRef,
  // package)` edge on its OWN gate row and starts its OWN readiness-gate. With the old package-blind key
  // the second need would alias the first row, only one gate would ever start, and the second package
  // could never resolve — wedging the barrier forever.
  const PLAN_KEY = "owner/repo#12";
  const PI = "PI-294";
  const TASK = "gap-f";
  const barrierKey = `${PLAN_KEY}:${TASK}`;
  const stores: Record<string, { rows: any[]; key: string }> = {
    plans: { rows: [{ plan_key: PLAN_KEY, process_key: PI }], key: "plan_key" },
    plan_task_needs: {
      rows: [
        { plan_key: PLAN_KEY, task_id: TASK, capability_ref: "nanobpm/nano-ide#274", package: "@nanobpm/urban", verify_command: null },
        { plan_key: PLAN_KEY, task_id: TASK, capability_ref: "nanobpm/nano-ide#274", package: "@nanobpm/urban-testkit", verify_command: null },
      ],
      key: "plan_key",
    },
    capability_gates: { rows: [], key: "gate_key" },
  };
  const data = capsDataLayer(stores);
  const { engine, created, published } = capsEngine();
  const { exec } = capsProbeExec(false); // neither capability published yet — both stay pending
  const headers = { "content-type": "application/json" };
  const open = new Set<string>([`${PI}|${barrierKey}`]);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = capsSubscriptionFetch(open) as typeof fetch;
  try {
    await pollCapabilityGatesImpl(data, engine, "http://engine/v2", headers, exec, {});
  } finally {
    globalThis.fetch = prevFetch;
  }

  // Two distinct gate rows (one per package) — no collision, no aliasing.
  assertEquals(stores.capability_gates.rows.length, 2, "one gate row per (capabilityRef, package) need");
  const gateKeys = stores.capability_gates.rows.map((r) => r.gate_key).sort();
  assertEquals(gateKeys, [
    `${PLAN_KEY}:${TASK}:nanobpm/nano-ide#274:@nanobpm/urban`,
    `${PLAN_KEY}:${TASK}:nanobpm/nano-ide#274:@nanobpm/urban-testkit`,
  ]);
  assertEquals(created.length, 2, "each need starts its own readiness-gate");
  assertEquals(published.length, 0, "barrier NOT released while either need is unresolved");
});

test("pollCapabilityGatesImpl: a permanent probe failure on one need still reconciles the remaining needs (#1141)", async () => {
  const PLAN_KEY = "owner/repo#13";
  const PI = "PI-1141";
  const TASK = "gap-g";
  const barrierKey = `${PLAN_KEY}:${TASK}`;
  const stores: Record<string, { rows: any[]; key: string }> = {
    plans: { rows: [{ plan_key: PLAN_KEY, process_key: PI }], key: "plan_key" },
    plan_task_needs: {
      rows: [
        { plan_key: PLAN_KEY, task_id: TASK, capability_ref: "nanobpm/nano-ide#274", package: "@nanobpm/urban-testkit", verify_command: null },
        { plan_key: PLAN_KEY, task_id: TASK, capability_ref: "nanobpm/nano-ide#274", package: "@nanobpm/urban", verify_command: null },
      ],
      key: "plan_key",
    },
    capability_gates: { rows: [], key: "gate_key" },
  };
  const data = capsDataLayer(stores);
  const { engine, created, published } = capsEngine();
  const ok = capsProbeExec(true).exec;
  let n = 0;
  const exec = {
    httpGet: ok.httpGet,
    run: (command: string) =>
      n++ === 0 ? Promise.resolve({ code: 1, stdout: "", stderr: "HTTP 404: Not Found" }) : ok.run(command),
  };
  const headers = { "content-type": "application/json" };
  const open = new Set<string>([`${PI}|${barrierKey}`]);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = capsSubscriptionFetch(open) as typeof fetch;
  try {
    await pollCapabilityGatesImpl(data, engine, "http://engine/v2", headers, exec, {});
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(created.length, 2, "the second need's readiness-gate is still started");
  const second = stores.capability_gates.rows.find((r) => r.gate_key.endsWith(":@nanobpm/urban"));
  assertEquals(second?.status, "resolved", "the second need is still probed");
  assertEquals(published.length, 0, "barrier NOT released while the first need is unobservable");
});

test("pollCapabilityGatesImpl: scopes the barrier subscription search server-side by correlationKey (#290)", async () => {
  // Regression for the page-limit false negative: the capability barrier opens ONE subscription per
  // task, so a plan with many parked siblings can overflow a process+message-only search page and omit
  // THIS task's subscription — wedging its gate forever. The reconciler must therefore scope the search
  // by `correlationKey`. This stub emulates an engine that HONOURS the server-side `correlationKey`
  // filter: it returns the open item only when the request carries the matching key (as the real engine
  // does), so the old process+message-only filter would come back empty and never release the barrier.
  const PLAN_KEY = "owner/repo#11";
  const PI = "PI-293";
  const TASK = "gap-e";
  const barrierKey = `${PLAN_KEY}:${TASK}`;
  const stores: Record<string, { rows: any[]; key: string }> = {
    plans: { rows: [{ plan_key: PLAN_KEY, process_key: PI }], key: "plan_key" },
    plan_task_needs: {
      rows: [
        {
          plan_key: PLAN_KEY,
          task_id: TASK,
          capability_ref: "nanobpm/nano-ide#274",
          package: "@nanobpm/urban",
          verify_command: null,
        },
      ],
      key: "plan_key",
    },
    capability_gates: { rows: [], key: "gate_key" },
  };
  const data = capsDataLayer(stores);
  const { engine, published } = capsEngine();
  const { exec } = capsProbeExec(true);
  const headers = { "content-type": "application/json" };
  const seenFilters: Array<Record<string, unknown>> = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = typeof url === "string" ? url : url.toString();
    if (!u.endsWith("/message-subscriptions/search")) throw new Error(`unexpected fetch: ${u}`);
    const filter = (JSON.parse(String(init?.body ?? "{}")) as { filter?: Record<string, unknown> }).filter ?? {};
    seenFilters.push(filter);
    // Engine honours the server-side correlationKey filter: only the exactly-scoped query sees the item.
    const items =
      filter.correlationKey === barrierKey
        ? [{ messageName: "caps-resolved", correlationKey: barrierKey, messageSubscriptionState: "CREATED" }]
        : [];
    return Promise.resolve(
      new Response(JSON.stringify({ items }), { status: 200, headers: { "content-type": "application/json" } }),
    );
  }) as typeof fetch;
  try {
    await pollCapabilityGatesImpl(data, engine, "http://engine/v2", headers, exec, {});
  } finally {
    globalThis.fetch = prevFetch;
  }
  assertEquals(seenFilters[0]?.correlationKey, barrierKey, "search is scoped server-side by the barrier key");
  assertEquals(published.length, 1, "the scoped search still finds THIS task's subscription and releases it");
  assertEquals(published[0]?.correlationKey, barrierKey);
});

test("pollWaveGatesImpl keeps the wave pending when a resubmission replaced the closed member's owner (PR #1791 review)", async () => {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "test-token";
  try {
    const PLAN_KEY = "owner/repo#67";
    const PI = "PI-13794";
    const member = { pr_key: "owner/repo#70", status: "converging", process_key: "p1" };
    const task = { id: "owner/repo#67:b", plan_key: PLAN_KEY, wave: 2, status: "opened", pr_key: "owner/repo#70" };
    const stores: Record<string, { rows: any[]; key: string }> = {
      plans: { rows: [{ plan_key: PLAN_KEY, process_key: PI, gate_wave: 2, updated_at: "t0" }], key: "plan_key" },
      plan_tasks: { rows: [task], key: "id" },
      pull_requests: { rows: [member], key: "pr_key" },
      merges: { rows: [], key: "id" },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
      open: () => memOpen(stores),
    } as any;
    const published: unknown[] = [];
    const engine = { publishMessage: (m: unknown) => { published.push(m); return Promise.resolve(); } } as any;
    const prevFetch = globalThis.fetch;
    const inner = closedMemberFetch(new Set([PI]), new Set([70]));
    // The closed observation is taken for p1; a resubmission re-points the row to p2 right after it.
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      const res = await inner(...args);
      if (String(args[0]).includes("/pulls/70")) member.process_key = "p2";
      return res;
    }) as typeof fetch;
    try {
      await pollWaveGatesImpl(data, engine, "test-token", "http://engine/v2", { "content-type": "application/json" });
    } finally {
      globalThis.fetch = prevFetch;
    }
    assertEquals(published.length, 0, "a replaced (live) member keeps the wave barrier armed");
    assertEquals(member.status, "converging");
    assertEquals(task.status, "opened");
    assertEquals(stores.merges.rows.length, 0);
  } finally {
    if (prevMode !== undefined) process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    else delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    if (prevTok !== undefined) process.env["GITHUB_TOKEN"] = prevTok;
    else delete process.env["GITHUB_TOKEN"];
  }
});
