// Tests for GET /app/api/escalations operation `listEscalations` (epic #664, issue #666).
//
// The read tool that lists EVERY open native user-task escalation with its completable `userTaskKey`,
// so a tool-aware agent discovers keys on-tool instead of curling the un-projected `/tasks/api/tasks`
// inbox. It projects the ONE `user_tasks` read model (the same surface the Tasks inbox / Convergence
// page consume) via the pure `toEscalationView` derivation — no second source of truth.
//
// The headline round-trip test proves the acceptance criterion: an open escalation is listed by
// `listEscalations` with the EXACT `userTaskKey` that `completeUserTask` then resolves.
import { after, test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { AppApi } from "@nanobpm/urban";
import { engineOpenEscalationKeys, escalationEnrichmentTimeout } from "../app/escalationPasses.ts";
import { noopLog } from "../test/log.ts";
import completeHandler from "./completeUserTask.ts";
import listHandler from "./listEscalations.ts";

// Issue #1207: listEscalations runs the canonical engine open-set sweep over raw REST at read time.
// Stub `fetch` deterministically for the whole file: by default the engine is UNREACHABLE (the sweep is
// incomplete → rows returned unfiltered); a test may install an engine reporting a given open set.
const realFetch = globalThis.fetch;
let engineFetch: typeof fetch = async () => {
  throw new Error("engine unreachable (test default)");
};
globalThis.fetch = (input, init) => engineFetch(input, init);
after(() => {
  globalThis.fetch = realFetch;
});
function engineReporting(open: { userTaskKey: string; elementId: string }[]): typeof fetch {
  // Honours `page.from` like the real engine: the sweep reads until an EMPTY page (issue #940).
  return async (_url, init) => {
    const from: number = JSON.parse(String(init?.body ?? "{}"))?.page?.from ?? 0;
    const items = open.slice(from).map((t) => ({ ...t, state: "CREATED" }));
    return new Response(JSON.stringify({ items }), { status: 200 });
  };
}

// biome-ignore lint/suspicious/noExplicitAny: in-memory doubles, mirrors sibling op tests
function memApp(
  seedUserTasks: Record<string, unknown>[],
  openTasks: { userTaskKey: string; elementId?: string }[],
): {
  app: AppApi;
  // biome-ignore lint/suspicious/noExplicitAny: see above
  stores: Record<string, any[]>;
  completed: { userTaskKey: string; variables: Record<string, unknown> }[];
} {
  // biome-ignore lint/suspicious/noExplicitAny: see above
  const stores: Record<string, any[]> = { user_tasks: [...seedUserTasks] };
  const completed: { userTaskKey: string; variables: Record<string, unknown> }[] = [];
  function tbl(name: string, pk: string) {
    // biome-ignore lint/suspicious/noExplicitAny: see above
    const rows = (stores[name] ??= [] as any[]);
    return {
      // biome-ignore lint/suspicious/noExplicitAny: see above
      async insert(row: any) {
        rows.push({ ...row });
        return rows.length;
      },
      // biome-ignore lint/suspicious/noExplicitAny: see above
      async get(id: any) {
        return rows.find((r) => r[pk] === id);
      },
      async all() {
        return [...rows];
      },
      // biome-ignore lint/suspicious/noExplicitAny: see above
      async find(where: any = {}) {
        return rows.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v));
      },
      // biome-ignore lint/suspicious/noExplicitAny: see above
      async delete(id: any) {
        const i = rows.findIndex((r) => r[pk] === id);
        if (i >= 0) rows.splice(i, 1);
      },
      // biome-ignore lint/suspicious/noExplicitAny: see above
      async update(id: any, patch: any) {
        const r = rows.find((row) => row[pk] === id);
        if (r) Object.assign(r, patch);
      },
    };
  }
  const engine = {
    openUserTasks: async () => openTasks,
    searchUserTasks: async () => openTasks,
    completeUserTask: async (userTaskKey: string, variables: Record<string, unknown>) => {
      completed.push({ userTaskKey, variables });
    },
  };
  const app = {
    data: { table: (n: string, pk: string) => tbl(n, pk) },
    engine,
    log: noopLog(),
    // biome-ignore lint/suspicious/noExplicitAny: test harness cast, mirrors sibling op tests
  } as any as AppApi;
  return { app, stores, completed };
}

// biome-ignore lint/suspicious/noExplicitAny: test harness cast, mirrors sibling op tests
async function callList(app: AppApi): Promise<any> {
  // biome-ignore lint/suspicious/noExplicitAny: see above
  return (await listHandler({ req: { headers: new Headers() } as any, params: {}, query: {}, body: undefined } as any, app)) as any;
}

// biome-ignore lint/suspicious/noExplicitAny: test harness cast, mirrors sibling op tests
async function callComplete(app: AppApi, body: unknown): Promise<any> {
  // biome-ignore lint/suspicious/noExplicitAny: see above
  return (await completeHandler({ req: {} as any, params: {}, query: {}, body } as any, app)) as any;
}

function utRow(over: Record<string, unknown>): Record<string, unknown> {
  return {
    user_task_key: "ut-x",
    element_id: "wait-answer",
    kind_label: "PR review",
    subject_type: "pr",
    subject_key: "acme/repo#7",
    subject_title: "Add widget",
    subject_url: "https://github.com/acme/repo/pull/7",
    question: "Which API version?",
    process_key: "pi-1",
    form_key: "form-pr",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

test("listEscalations: round-trip — the listed userTaskKey is exactly what completeUserTask resolves", async () => {
  const { app, stores, completed } = memApp(
    [utRow({ user_task_key: "ut-answer", element_id: "wait-answer" })],
    [{ userTaskKey: "ut-answer", elementId: "wait-answer" }],
  );

  const listed = await callList(app);
  assertEquals(listed.status, 200);
  assertEquals(listed.body.page.totalItems, 1);
  const esc = listed.body.items[0];
  assertEquals(esc.userTaskKey, "ut-answer");
  assertEquals(esc.kind, "wait-answer");
  assertEquals(esc.prKey, "acme/repo#7");
  assertEquals(esc.question, "Which API version?");
  assertEquals(esc.formKey, "form-pr");

  // Answer the exact key the list handed back — it resolves via the canonical completer.
  const done = await callComplete(app, { userTaskKey: esc.userTaskKey, variables: { answer: "v2" } });
  assertEquals(done.status, 200);
  assertEquals(done.body.ok, true);
  assertEquals(done.body.elementId, "wait-answer");
  assertEquals(completed, [{ userTaskKey: "ut-answer", variables: { answer: "v2", completedUserTaskKey: "ut-answer", completedCompletionId: 1 } }]);
  // The answered task's read-model row is dropped, so a re-list no longer shows it.
  assertEquals(stores.user_tasks, []);
  const reListed = await callList(app);
  assertEquals(reListed.body.page.totalItems, 0);
});

test("listEscalations: lists across all four escalation kinds, newest-updated first", async () => {
  const { app } = memApp(
    [
      utRow({ user_task_key: "ut-pr", element_id: "wait-answer", updated_at: "2026-01-04T00:00:00.000Z" }),
      utRow({
        user_task_key: "ut-plan",
        element_id: "plan-review-decision",
        kind_label: "Plan review",
        subject_type: "plan",
        subject_key: "acme/repo#99",
        updated_at: "2026-01-03T00:00:00.000Z",
      }),
      utRow({
        user_task_key: "ut-trial",
        element_id: "trial-merge-decision",
        kind_label: "Trial merge",
        subject_type: "plan",
        subject_key: "acme/repo#99",
        updated_at: "2026-01-02T00:00:00.000Z",
      }),
      utRow({
        user_task_key: "ut-feat",
        element_id: "feature-escalation",
        kind_label: "Feature escalation",
        subject_type: "feature",
        subject_key: "acme/repo#42",
        updated_at: "2026-01-01T00:00:00.000Z",
      }),
    ],
    [],
  );

  const res = await callList(app);
  assertEquals(res.status, 200);
  assertEquals(res.body.page.totalItems, 4);
  assertEquals(
    res.body.items.map((e: { userTaskKey: string }) => e.userTaskKey),
    ["ut-pr", "ut-plan", "ut-trial", "ut-feat"],
  );
  // Non-PR subjects carry a null prKey; the PR subject carries the pr key.
  const byKey = Object.fromEntries(res.body.items.map((e: { userTaskKey: string }) => [e.userTaskKey, e]));
  assertEquals(byKey["ut-pr"].prKey, "acme/repo#7");
  assertEquals(byKey["ut-plan"].prKey, null);
  assertEquals(byKey["ut-feat"].subjectType, "feature");
});

test("listEscalations: empty when no open escalations", async () => {
  const { app } = memApp([], []);
  const res = await callList(app);
  assertEquals(res.status, 200);
  assertEquals(res.body, { items: [], page: { totalItems: 0 } });
});

// The optional shared-secret guard is captured at module load from NANO_PR_WEBHOOK_SECRET, so
// cache-bust re-import the handler with the env set to exercise both the rejected (401, missing
// header) and authorized (200, correct header) paths deterministically — mirrors the read-door
// guard tests on sibling ops (listActivePrs, listLibrary).
test("listEscalations: shared-secret guard — 401 without x-hook-secret, 200 with it", async () => {
  const prev = process.env["NANO_PR_WEBHOOK_SECRET"];
  process.env["NANO_PR_WEBHOOK_SECRET"] = "s3cr3t";
  try {
    const mod = await import(`./listEscalations.ts?guard=${Date.now()}`);
    const guarded = mod.default as typeof listHandler;
    const { app } = memApp([], []);
    // biome-ignore lint/suspicious/noExplicitAny: test harness cast, mirrors sibling op tests
    const bad = (await guarded({ req: { headers: new Headers() } as any, params: {}, query: {}, body: undefined } as any, app)) as any;
    assertEquals(bad.status, 401);
    const ok = (await guarded(
      // biome-ignore lint/suspicious/noExplicitAny: test harness cast, mirrors sibling op tests
      { req: { headers: new Headers({ "x-hook-secret": "s3cr3t" }) } as any, params: {}, query: {}, body: undefined } as any,
      app,
      // biome-ignore lint/suspicious/noExplicitAny: test harness cast, mirrors sibling op tests
    )) as any;
    assertEquals(ok.status, 200);
    assert("items" in ok.body);
  } finally {
    if (prev === undefined) delete process.env["NANO_PR_WEBHOOK_SECRET"];
    else process.env["NANO_PR_WEBHOOK_SECRET"] = prev;
  }
});

test("listEscalations: each escalation carries the expectedFields its .form takes (issue #989)", async () => {
  const { app } = memApp(
    [
      utRow({ user_task_key: "ut-pr", element_id: "wait-answer", updated_at: "2026-01-03T00:00:00.000Z" }),
      utRow({ user_task_key: "ut-feat", element_id: "feature-escalation", updated_at: "2026-01-02T00:00:00.000Z" }),
      utRow({ user_task_key: "ut-acp", element_id: "acp-permission", updated_at: "2026-01-01T00:00:00.000Z" }),
    ],
    [],
  );
  const listed = await callList(app);
  const [pr, feat, acp] = listed.body.items;
  assertEquals(pr.expectedFields.map((f: { name: string }) => f.name), ["answer"]);
  assertEquals(pr.expectedFields[0].required, true);
  const resolution = feat.expectedFields.find((f: { name: string }) => f.name === "resolution");
  assertEquals(resolution.required, true);
  assertEquals(resolution.enum, ["answer", "abandon"]);
  const answer = feat.expectedFields.find((f: { name: string }) => f.name === "answer");
  assertEquals(answer.required, false);
  assertEquals(answer.requiredWhen, 'resolution == "answer"');
  assert(Array.isArray(acp.expectedFields), "a kind with no form still lists an (empty) array");
});

// ── Issue #1060: server-side filters ────────────────────────────────────────────────────────────
// biome-ignore lint/suspicious/noExplicitAny: test harness cast, mirrors sibling op tests
async function callFiltered(app: AppApi, query: Record<string, unknown>): Promise<any> {
  // biome-ignore lint/suspicious/noExplicitAny: see above
  return (await listHandler({ req: { headers: new Headers() } as any, params: {}, query, body: undefined } as any, app)) as any;
}

test("filters /escalations by kind, repo and key with the filtered totalItems (issue #1060)", async () => {
  const { app } = memApp(
    [
      utRow({ user_task_key: "ut-pr", subject_type: "pr", subject_key: "acme/repo#7", updated_at: "2026-01-03" }),
      utRow({ user_task_key: "ut-feat", element_id: "feature-escalation", subject_type: "feature", subject_key: "other/repo#9", subject_url: "https://github.com/other/repo/issues/9", updated_at: "2026-01-02" }),
      utRow({ user_task_key: "ut-plan", element_id: "plan-review-decision", subject_type: "plan", subject_key: "plan-1", subject_url: "https://github.com/acme/repo/issues/1", updated_at: "2026-01-01" }),
    ],
    [],
  );
  const cases: [Record<string, unknown>, string[]][] = [
    [{}, ["ut-pr", "ut-feat", "ut-plan"]],
    [{ kind: ["feature"] }, ["ut-feat"]],
    [{ kind: ["epic"] }, ["ut-plan"]],
    [{ repo: ["acme/repo"] }, ["ut-pr", "ut-plan"]],
    [{ key: ["other/repo#9"] }, ["ut-feat"]],
    [{ repo: ["acme/repo"], kind: ["pr", "feature"] }, ["ut-pr"]],
    [{ repo: ["acme/repo"], key: ["other/repo#9"] }, []],
  ];
  for (const [query, expected] of cases) {
    const res = await callFiltered(app, query);
    assertEquals(res.status, 200, JSON.stringify(query));
    assertEquals(res.body.items.map((e: { userTaskKey: string }) => e.userTaskKey), expected, JSON.stringify(query));
    assertEquals(res.body.page.totalItems, expected.length);
  }
});

test("rejects unknown /escalations filter values with 400 (issue #1060)", async () => {
  const { app } = memApp([], []);
  for (const query of [{ kind: ["bogus"] }, { repo: ["nope"] }]) {
    const res = await callFiltered(app, query);
    assertEquals(res.status, 400, JSON.stringify(query));
  }
});

// Issue #1207: a task completed directly on the engine (not via completeUserTask) must be absent from
// the very next listEscalations call — no poll pass in between — and its stale row is deleted.
test("listEscalations: drops a task the engine no longer reports open (completed outside nwf)", async () => {
  const { app, stores } = memApp(
    [utRow({ user_task_key: "ut-open" }), utRow({ user_task_key: "ut-done-on-engine" })],
    [],
  );
  engineFetch = engineReporting([{ userTaskKey: "ut-open", elementId: "wait-answer" }]);
  try {
    const res = await callList(app);
    assertEquals(res.status, 200);
    assertEquals(
      res.body.items.map((e: { userTaskKey: string }) => e.userTaskKey),
      ["ut-open"],
    );
    assertEquals(res.body.page.totalItems, 1);
    assertEquals(
      stores.user_tasks.map((r: { user_task_key: string }) => r.user_task_key),
      ["ut-open"],
    );
  } finally {
    engineFetch = async () => {
      throw new Error("engine unreachable (test default)");
    };
  }
});

test("listEscalations: a failed or incomplete engine sweep returns persisted rows unfiltered", async () => {
  for (const failing of [
    async () => {
      throw new Error("ECONNREFUSED");
    },
    async () => new Response("unauthorized", { status: 401 }),
  ] satisfies (typeof fetch)[]) {
    const { app, stores } = memApp([utRow({ user_task_key: "ut-a" }), utRow({ user_task_key: "ut-b" })], []);
    engineFetch = failing;
    const res = await callList(app);
    assertEquals(res.status, 200);
    assertEquals(res.body.page.totalItems, 2);
    assertEquals(stores.user_tasks.length, 2);
  }
  engineFetch = async () => {
    throw new Error("engine unreachable (test default)");
  };
});

test("engineOpenEscalationKeys: a hung engine is bounded by the deadline → null (rows stay unfiltered)", async () => {
  // A fetch that never resolves and ignores the abort signal: only the deadline race can end the wait.
  engineFetch = () => new Promise<Response>(() => {});
  try {
    const t0 = Date.now();
    const open = await engineOpenEscalationKeys({ restAddress: "http://engine.invalid/v2" }, { timeoutMs: 50 });
    assertEquals(open, null);
    assert(Date.now() - t0 < 2000, "sweep must return promptly at the deadline");
    // The listing itself still returns the persisted rows when the sweep yields null.
    const { app } = memApp([utRow({ user_task_key: "ut-a" })], []);
    engineFetch = async () => {
      throw new Error("engine unreachable (test default)");
    };
    const res = await callList(app);
    assertEquals(res.body.page.totalItems, 1);
  } finally {
    engineFetch = async () => {
      throw new Error("engine unreachable (test default)");
    };
  }
});

// ── Issue #1479: the list must not drift BEHIND the engine ───────────────────────────────────────
function resetEngine() {
  engineFetch = async () => {
    throw new Error("engine unreachable (test default)");
  };
}
function engineReportingTasks(open: { userTaskKey: string; elementId: string; processInstanceKey: string }[]): typeof fetch {
  // Honours `page.from` like the real engine: the sweep reads until an EMPTY page (issue #940).
  return async (_url, init) => {
    const from: number = JSON.parse(String(init?.body ?? "{}"))?.page?.from ?? 0;
    return new Response(JSON.stringify({ items: open.slice(from).map((t) => ({ ...t, state: "CREATED" })) }), { status: 200 });
  };
}

test("listEscalations: an engine task created while ingestion failed appears after the reconcile (issue #1479)", async () => {
  // The read model knows ONE escalation; the engine holds two more the poller never ingested.
  const { app, stores } = memApp([utRow({ user_task_key: "ut-known", process_key: "pi-1" })], []);
  engineFetch = engineReportingTasks([
    { userTaskKey: "ut-known", elementId: "wait-answer", processInstanceKey: "pi-1" },
    { userTaskKey: "ut-missed-1", elementId: "wait-merge-answer", processInstanceKey: "pi-2" },
    { userTaskKey: "ut-missed-2", elementId: "feature-blocked", processInstanceKey: "pi-3" },
  ]);
  try {
    const res = await callList(app);
    assertEquals(res.status, 200);
    assertEquals(
      res.body.items.map((e: { userTaskKey: string }) => e.userTaskKey).sort(),
      ["ut-known", "ut-missed-1", "ut-missed-2"],
    );
    // Adopted into the ONE read model, not just echoed.
    assertEquals(stores.user_tasks.map((r: { user_task_key: string }) => r.user_task_key).sort(), ["ut-known", "ut-missed-1", "ut-missed-2"]);
  } finally {
    resetEngine();
  }
});

test("listEscalations: one task's failing enrichment never blocks ingesting the others (issue #1479)", async () => {
  const { app } = memApp([], []);
  // The PR-escalation audit read (wait-answer enrichment) throws; the task is still adopted bare.
  const base = app.data;
  const data = {
    table: (n: string, pk: string) => {
      const t = base.table(n, pk);
      if (n !== "escalations") return t;
      return {
        ...t,
        find: async () => {
          throw new Error("read model unavailable");
        },
      };
    },
  };
  // biome-ignore lint/suspicious/noExplicitAny: test harness cast, mirrors sibling op tests
  const faulty = { ...app, data } as any as AppApi;
  engineFetch = engineReportingTasks([
    { userTaskKey: "ut-a", elementId: "wait-answer", processInstanceKey: "pi-a" },
    { userTaskKey: "ut-b", elementId: "feature-blocked", processInstanceKey: "pi-b" },
  ]);
  try {
    const res = await callList(faulty);
    assertEquals(res.status, 200);
    // ut-b is ingested despite ut-a's failure. ut-a is a PR answer task: un-enriched, it might be a
    // human-only assessment, so it fails CLOSED (left unprojected) rather than projected bare.
    assertEquals(res.body.items.map((e: { userTaskKey: string }) => e.userTaskKey).sort(), ["ut-b"]);
  } finally {
    resetEngine();
  }
});

test("listEscalations: a STALLED enrichment is bounded and never applies late (issue #1479 review)", async () => {
  const { app, stores } = memApp([], []);
  const base = app.data;
  let release: (rows: unknown[]) => void = () => {};
  const stalled = new Promise<unknown[]>((resolve) => {
    release = resolve;
  });
  const data = {
    table: (n: string, pk: string) => {
      const t = base.table(n, pk);
      if (n !== "escalations") return t;
      return { ...t, find: () => stalled };
    },
  };
  // biome-ignore lint/suspicious/noExplicitAny: test harness cast, mirrors sibling op tests
  const faulty = { ...app, data } as any as AppApi;
  engineFetch = engineReportingTasks([
    { userTaskKey: "ut-stall", elementId: "wait-answer", processInstanceKey: "pi-s" },
    { userTaskKey: "ut-ok", elementId: "feature-blocked", processInstanceKey: "pi-o" },
  ]);
  const prev = escalationEnrichmentTimeout.ms;
  escalationEnrichmentTimeout.ms = 20;
  try {
    const res = await callList(faulty);
    assertEquals(res.status, 200);
    // The healthy task behind the stalled one is ingested; the stalled PR answer task fails closed.
    assertEquals(res.body.items.map((e: { userTaskKey: string }) => e.userTaskKey).sort(), ["ut-ok"]);
    // Releasing the stalled read later must not mutate the (already decided) projection.
    release([]);
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(stores.user_tasks.map((r: { user_task_key: string }) => r.user_task_key).sort(), ["ut-ok"]);
  } finally {
    escalationEnrichmentTimeout.ms = prev;
    resetEngine();
  }
});

test("listEscalations: failed enrichment preserves an already-enriched row (its human-only question survives) (issue #1479 review)", async () => {
  const question = "Needs a closer look: human assessment for head 68de21c0aaaa";
  const { app, stores } = memApp([utRow({ user_task_key: "ut-keep", process_key: "pi-k", element_id: "wait-answer", question })], []);
  const base = app.data;
  const data = {
    table: (n: string, pk: string) => {
      const t = base.table(n, pk);
      if (n !== "escalations") return t;
      return {
        ...t,
        find: async () => {
          throw new Error("read model unavailable");
        },
      };
    },
  };
  // biome-ignore lint/suspicious/noExplicitAny: test harness cast, mirrors sibling op tests
  const faulty = { ...app, data } as any as AppApi;
  engineFetch = engineReportingTasks([
    { userTaskKey: "ut-keep", elementId: "wait-answer", processInstanceKey: "pi-k" },
    { userTaskKey: "ut-new", elementId: "feature-blocked", processInstanceKey: "pi-n" },
  ]);
  try {
    const res = await callList(faulty);
    assertEquals(res.status, 200);
    const kept = stores.user_tasks.find((r: { user_task_key: string }) => r.user_task_key === "ut-keep");
    assertEquals(kept?.question, question);
  } finally {
    resetEngine();
  }
});

test("listEscalations: a task adopted after the open snapshot is kept, not hidden or deleted (issue #1479 review)", async () => {
  const { app, stores } = memApp([], []);
  const first = engineReportingTasks([{ userTaskKey: "ut-1", elementId: "feature-blocked", processInstanceKey: "pi-1" }]);
  const later = engineReportingTasks([
    { userTaskKey: "ut-1", elementId: "feature-blocked", processInstanceKey: "pi-1" },
    { userTaskKey: "ut-2", elementId: "feature-blocked", processInstanceKey: "pi-2" },
  ]);
  // Switch to `later` only when a NEW sweep starts (page.from === 0 after the first sweep), so ut-2
  // genuinely appears after the open snapshot rather than on page 2 of the initial sweep.
  let sweeps = 0;
  engineFetch = (async (...args: Parameters<typeof fetch>) => {
    const from: number = JSON.parse(String(args[1]?.body ?? "{}"))?.page?.from ?? 0;
    if (from === 0) sweeps++;
    return sweeps <= 1 ? first(...args) : later(...args);
  }) as typeof fetch;
  try {
    const res = await callList(app);
    assertEquals(res.status, 200);
    assertEquals(res.body.items.map((e: { userTaskKey: string }) => e.userTaskKey).sort(), ["ut-1", "ut-2"]);
    assertEquals(stores.user_tasks.map((r: { user_task_key: string }) => r.user_task_key).sort(), ["ut-1", "ut-2"]);
  } finally {
    resetEngine();
  }
});

test("completeUserTask: an unprojected open task beyond the engine's first page is completed, not 404 (issue #1479)", async () => {
  const { app, completed } = memApp([], []);
  // The unscoped scan (the engine's first page) does NOT contain the task; an instance-scoped one does.
  // biome-ignore lint/suspicious/noExplicitAny: test double
  (app.engine as any).openUserTasks = async (filter?: { processInstanceKey?: string }) =>
    filter?.processInstanceKey === "pi-far" ? [{ userTaskKey: "ut-far", elementId: "wait-answer", processInstanceKey: "pi-far" }] : [];
  engineFetch = engineReportingTasks([{ userTaskKey: "ut-far", elementId: "wait-answer", processInstanceKey: "pi-far" }]);
  try {
    const res = await callComplete(app, { userTaskKey: "ut-far", variables: { answer: "go" } });
    assertEquals(res.status, 200);
    assertEquals(completed.map((c) => c.userTaskKey), ["ut-far"]);
  } finally {
    resetEngine();
  }
});
