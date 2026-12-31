// Issue #2085: an engine incident on a feature or epic run — usually on a process it CALLED — is
// mirrored, listed under the run, and retried through the app door.
//
// The first test boots the whole app: the REAL feature.bpmn calls the REAL implement-cell, whose agent
// job fails. Only the engine's REST surface is bridged, onto the same embedded engine.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { admitGithubState, installAdmitGithub } from "../e2e/support/github-admit.ts";
import { settleFully } from "../e2e/support/time.ts";
import { pollIncidentsImpl } from "./activationPasses.ts";
import { runIncidents } from "./runIncidents.ts";
import { serialTx } from "./serialTx.ts";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "http://engine.test/v2";
// `retryIncident` reads the engine address when the boot loads it. Never let an ambient engine
// address or credential reach it from here.
for (const k of Object.keys(process.env)) if (/^(CAMUNDA_|NANOBPMN_)/.test(k)) delete process.env[k];
process.env["CAMUNDA_REST_ADDRESS"] = BASE;

type Reply = { status?: number; body?: unknown };
type Route = (path: string, body: any, method: string) => Promise<Reply | undefined> | Reply | undefined;

/** Serve the engine REST paths from `route`; everything else goes to the previous fetch. */
function installEngineRest(route: Route): () => void {
  const prev = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = url.startsWith(`${BASE}/`) ? url.slice(BASE.length + 1) : null;
    const reply = path ? await route(path, init?.body ? JSON.parse(String(init.body)) : {}, init?.method ?? "GET") : undefined;
    if (!reply) {
      if (url.startsWith(BASE)) throw new Error(`unexpected engine call: ${url}`);
      return prev(input, init);
    }
    const status = reply.status ?? 200;
    return new Response(status === 204 ? null : JSON.stringify(reply.body ?? {}), { status });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = prev;
  };
}

/** Pages like the engine: a cursor names the last row served, so the next page starts after it even when
 * rows have left the list meanwhile; an offset counts the rows still there. */
function pager() {
  const order: string[] = [];
  return (rows: any[], page: { from?: number; after?: string; limit?: number } = {}) => {
    const id = (row: any) => String(row?.incidentKey ?? row?.processInstanceKey);
    for (const row of rows) if (!order.includes(id(row))) order.push(id(row));
    const limit = page.limit ?? 100;
    const left = page.after === undefined ? rows.slice(page.from ?? 0) : rows.filter((row) => order.indexOf(id(row)) > order.indexOf(String(page.after)));
    const items = left.slice(0, limit);
    return { items, page: { endCursor: items.length > 0 ? id(items.at(-1)) : null } };
  };
}

/** The REST surface of the app's own embedded engine. `failedJobs` maps an instance to its failed job. */
function bridge(app: TestApp, failedJobs: ReadonlyMap<string, string>): Route {
  return async (path, body, method) => {
    if (path === "incidents/search") {
      // The embedded engine's incident rows omit the jobKey the REST engine reports: add the failed job's.
      const items = (await app.engine.searchIncidents(body.filter)).map((i) => ({ ...i, jobKey: failedJobs.get(i.processInstanceKey) }));
      return { body: { items } };
    }
    if (path === "process-instances/search") {
      const { processInstanceKey, ...rest } = body.filter;
      const filter = processInstanceKey?.$in ? { ...rest, processInstanceKeys: processInstanceKey.$in } : body.filter;
      return { body: { items: await app.engine.searchProcessInstances(filter) } };
    }
    const job = /^jobs\/([^/]+)$/.exec(path);
    if (job?.[1] && method === "PATCH") {
      await app.engine.updateJobRetries({ jobKey: job[1], retries: body.changeset.retries });
      return { status: 204 };
    }
    const incident = /^incidents\/([^/]+)\/resolution$/.exec(path);
    if (incident?.[1]) {
      await app.engine.resolveIncident({ incidentKey: incident[1] });
      return { status: 204 };
    }
    return undefined;
  };
}

async function withApp(body: (app: TestApp) => Promise<void>): Promise<void> {
  const saved = { t: process.env["NANO_PR_GITHUB_TRANSPORT"], g: process.env["GITHUB_TOKEN"] };
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "";
  const restore = installAdmitGithub(admitGithubState("owner/repo", "main"));
  const dir = testTmpDir("nwf-2085-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await body(app);
  } finally {
    await app.stop();
    restore();
    rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of [["NANO_PR_GITHUB_TRANSPORT", saved.t], ["GITHUB_TOKEN", saved.g]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function call(app: TestApp, op: string, input: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
  const res = await app.api?.call(op, input);
  assert.ok(res, "the OpenAPI driver is available");
  return res as { status: number; body: any };
}

const poll = (app: TestApp) => pollIncidentsImpl(app.db, BASE, {});

for (const retryBy of ["run", "child"] as const) {
  test(`an incident on a called child of a feature run is listed under the run and retried by the ${retryBy}'s key`, async () => {
    await withApp(async (app) => {
      let healthy = false;
      let runs = 0;
      const failedJobs = new Map<string, string>();
      await app.engine.registerWorker("senior:feature", async (job) => {
        runs++;
        if (!healthy) {
          failedJobs.set(String(job.processInstanceKey), String(job.jobKey));
          throw new Error("agent host down");
        }
        return { status: "opened", pr: "owner/repo#101", summary: "built it" };
      });
      const restore = installEngineRest(bridge(app, failedJobs));
      try {
        assert.equal((await call(app, "startFeature", { body: { issue: "owner/repo#7", baseBranch: "epic/x" } })).status, 202);
        await settleFully(app);
        const run = await app.db.table<{ feature_key: string; process_key: string }>("feature_runs", "feature_key").get("owner/repo#7");
        assert.ok(run);
        const [incident] = await app.engine.searchIncidents({ state: "ACTIVE" });
        assert.ok(incident, "the failed agent job parked the run on an incident");
        assert.notEqual(incident.processInstanceKey, run.process_key, "the incident sits on the called process");

        await poll(app);

        const listed = (await call(app, "listIncidents")).body.items;
        assert.deepEqual(
          listed.map((i: any) => [i.kind, i.subjectKey, i.processInstanceKey, i.incidentKey, i.retry.body.processInstanceKey]),
          [["feature", "owner/repo#7", run.process_key, incident.incidentKey, run.process_key]],
        );
        const status = (await call(app, "listActivePrs", { query: { kind: "feature" } })).body;
        assert.equal(status.page.totalItems, 1);
        assert.deepEqual(
          [status.items[0].runKey, status.items[0].status, status.items[0].processInstanceKey, status.items[0].incident.key],
          ["owner/repo#7", "incident", run.process_key, incident.incidentKey],
        );
        const shown = (await call(app, "getRun", { query: { key: "owner/repo#7" } })).body;
        assert.deepEqual([shown.status, shown.terminal, shown.incident?.key], ["incident", false, incident.incidentKey]);

        healthy = true;
        const before = runs;
        const key = retryBy === "run" ? run.process_key : incident.processInstanceKey;
        const retried = await call(app, "retryIncident", { body: { processInstanceKey: key } });
        assert.equal(retried.status, 200, JSON.stringify(retried.body));
        assert.equal(retried.body.incidentKey, incident.incidentKey);
        assert.deepEqual((await call(app, "listIncidents")).body.items, [], "the mirror is cleared at once");
        await settleFully(app);
        assert.equal(runs, before + 1, "the failed job ran again");
        await poll(app);
        assert.deepEqual((await call(app, "listIncidents")).body.items, []);
        assert.equal((await call(app, "getRun", { query: { key: "owner/repo#7" } })).body.incident, null);
      } finally {
        restore();
      }
    });
  });
}

test("epic runs: oldest incident wins, an incomplete sweep keeps the mirror, resolving it clears the mirror", async () => {
  await withApp(async (app) => {
    app.db.source().db.run(
      "INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('owner/repo#9','owner/repo',9,'https://github.com/owner/repo/issues/9','dispatched','900','2026-01-01','2026-01-01')",
      [],
    );
    // 900 (the epic) called 901, which called 902. 800 belongs to nobody the app tracks.
    const parents: Record<string, string> = { "901": "900", "902": "901" };
    const inc = (incidentKey: string, processInstanceKey: string, day: string) => ({ incidentKey, processInstanceKey, state: "ACTIVE", errorType: "JOB_NO_RETRIES", errorMessage: incidentKey, creationTime: `2026-02-${day}` });
    // A full page of unrelated incidents first, so the epic's are only on the second page.
    const noise = Array.from({ length: 100 }, (_, i) => inc(`n${i}`, "800", "01"));
    let incidents = [...noise, inc("late", "901", "05"), inc("early", "902", "03")];
    let fail: "incidents" | "process-instances" | null = null;
    const mutations: string[] = [];
    const paged = pager();
    const restore = installEngineRest((path, body) => {
      if (fail && path.startsWith(fail)) return { status: 503 };
      if (path === "incidents/search") {
        const own = body.filter.processInstanceKey;
        return { body: paged(incidents.filter((i) => !own || i.processInstanceKey === own), body.page) };
      }
      if (path === "process-instances/search") {
        const keys: string[] = body.filter.processInstanceKey?.$in ?? [];
        return { body: { items: keys.map((k) => ({ processInstanceKey: k, parentProcessInstanceKey: parents[k] ?? "-1" })) } };
      }
      mutations.push(path);
      return { status: 204 };
    });
    const mirror = async () => (await runIncidents(app.db).all()).map((r) => [r.kind, r.process_key, r.incident_key]);
    try {
      await poll(app);
      assert.deepEqual(await mirror(), [["epic", "900", "early"]]);
      const status = (await call(app, "listActivePrs", { query: { kind: "epic", repo: "owner/repo" } })).body;
      assert.deepEqual(status.items.map((i: any) => [i.runKey, i.incident.key]), [["owner/repo#9", "early"]]);
      const shown = (await call(app, "getRun", { query: { key: "owner/repo#9" } })).body;
      assert.deepEqual([shown.kind, shown.status, shown.incident.key], ["epic", "incident", "early"]);

      for (const f of ["incidents", "process-instances"] as const) {
        fail = f;
        await poll(app);
        assert.deepEqual(await mirror(), [["epic", "900", "early"]], `a failed ${f} read keeps the last-known mirror`);
        assert.equal((await call(app, "retryIncident", { body: { processInstanceKey: "900" } })).status, 502);
      }
      fail = null;
      assert.equal((await call(app, "retryIncident", { body: { processInstanceKey: "800" } })).status, 404, "an untracked instance is never retried");
      assert.deepEqual(mutations, []);

      incidents = noise;
      await poll(app);
      assert.deepEqual(await mirror(), []);
      assert.equal((await call(app, "retryIncident", { body: { processInstanceKey: "900" } })).status, 409);
      assert.deepEqual(mutations, []);
    } finally {
      restore();
    }
  });
});

interface StubEngine {
  incidents: unknown[];
  instances: unknown[];
  failPage: number | null;
  /** Runs while an incident search is in flight. */
  onSearch?: () => void;
  /** Holds an incident search's reply back after it was read. */
  holdReply?: () => Promise<void>;
  /** Runs after the engine resolved an incident, before it answers. */
  onResolved?: () => Promise<void>;
  /** The active children of any instance, by process id. */
  children?: (processDefinitionId: string) => unknown[];
  /** Incident pages name no next page. */
  dropCursor?: boolean;
  /** Runs after each page of children was read. */
  onChildren?: () => void;
}

/** Run `action` while another handler's transaction (which first ran `write`) is open, then roll it back. */
async function duringRollback<T>(app: TestApp, action: () => Promise<T>, write?: string): Promise<T> {
  let opened = () => {};
  let rollback = () => {};
  const isOpen = new Promise<void>((r) => { opened = r; });
  const held = new Promise<void>((r) => { rollback = r; });
  const tx = serialTx(app.db.open(), async (q) => {
    if (write) await q.exec(write);
    opened();
    await held;
    throw new Error("rolled back");
  });
  const failed = assert.rejects(tx, /rolled back/);
  await isOpen;
  const acting = action();
  // Long enough for an unqueued read or write to land inside the open transaction.
  await Promise.race([acting, new Promise((r) => setTimeout(r, 200))]);
  rollback();
  await failed;
  return acting;
}

/** A tracked epic run (instance 900, which called 901 and 902) against a stubbed engine the body reshapes. */
async function withEpic(body: (h: {
  app: TestApp;
  engine: StubEngine;
  resolved: string[];
  mirrored: () => Promise<string[]>;
  retry: (key: string) => Promise<{ status: number; body: any }>;
}) => Promise<void>): Promise<void> {
  await withApp(async (app) => {
    app.db.source().db.run(
      "INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('owner/repo#9','owner/repo',9,'https://github.com/owner/repo/issues/9','dispatched','900','2026-01-01','2026-01-01')",
      [],
    );
    const engine: StubEngine = {
      incidents: [INC_A, INC_B],
      instances: [{ processInstanceKey: "900", parentProcessInstanceKey: null }, { processInstanceKey: "901", parentProcessInstanceKey: "900" }, { processInstanceKey: "902", parentProcessInstanceKey: "900" }],
      failPage: null,
    };
    const resolved: string[] = [];
    const paged = pager();
    const restore = installEngineRest(async (path, req) => {
      if (path === "incidents/search") engine.onSearch?.();
      if (path === "incidents/search") {
        const reply = paged(engine.incidents, req.page);
        await engine.holdReply?.();
        return engine.failPage === (req.page?.after ? 1 : 0) ? { status: 503 } : { body: engine.dropCursor ? { items: reply.items } : reply };
      }
      if (path === "process-instances/search") {
        if (req.filter.parentProcessInstanceKey) {
          const reply = paged(engine.children?.(req.filter.processDefinitionId) ?? [], req.page);
          engine.onChildren?.();
          return { body: reply };
        }
        const keys: string[] = req.filter.processInstanceKey?.$in ?? [];
        return { body: { items: engine.instances.filter((i: any) => keys.includes(String(i?.processInstanceKey))) } };
      }
      const key = /^incidents\/([^/]+)\/resolution$/.exec(path)?.[1];
      if (key) {
        resolved.push(key);
        engine.incidents = engine.incidents.filter((i: any) => i?.incidentKey !== key);
        await engine.onResolved?.();
      }
      return { status: 204 };
    });
    try {
      await body({
        app,
        engine,
        resolved,
        mirrored: async () => (await runIncidents(app.db).all()).map((r) => r.incident_key),
        retry: (key) => call(app, "retryIncident", { body: { processInstanceKey: key } }),
      });
    } finally {
      restore();
    }
  });
}
const INC_A = { incidentKey: "A", processInstanceKey: "901", state: "ACTIVE", creationTime: "2026-02-01" };
const INC_B = { incidentKey: "B", processInstanceKey: "902", state: "ACTIVE", creationTime: "2026-02-02" };

// PR #2094 review: anything the engine left out or garbled is unknown, never proof an incident is gone.
test("a sweep with an unreadable or missing row keeps the mirror and retries nothing", async () => {
  await withEpic(async ({ app, engine, resolved, mirrored, retry }) => {
    await poll(app);
    assert.deepEqual(await mirrored(), ["A"]);
    const whole = { ...engine };
    const without901 = whole.instances.filter((i: any) => i.processInstanceKey !== "901");
    const cases: Record<string, Partial<typeof engine>> = {
      "an incident without its instance": { incidents: [{ ...INC_A, processInstanceKey: undefined }, INC_B] },
      "an incident without its key": { incidents: [{ ...INC_A, incidentKey: null }, INC_B] },
      "an incident with an unreadable state": { incidents: [{ ...INC_A, state: 1 }, INC_B] },
      "an incident with an unreadable time": { incidents: [{ ...INC_A, creationTime: 1 }, INC_B] },
      "a null incident row": { incidents: [null, INC_B] },
      "an instance the engine left out": { instances: without901 },
      "an instance with an unreadable caller": { instances: [...without901, { processInstanceKey: "901", parentProcessInstanceKey: {} }] },
      "a failed later page": { incidents: [INC_B, ...Array.from({ length: 99 }, (_, i) => ({ ...INC_B, incidentKey: `n${i}` })), INC_A], failPage: 1 },
    };
    for (const [name, change] of Object.entries(cases)) {
      Object.assign(engine, whole, change);
      await poll(app);
      assert.deepEqual(await mirrored(), ["A"], name);
      assert.equal((await retry("900")).status, 502, name);
      assert.equal((await retry("902")).status, 502, name);
      assert.deepEqual(resolved, [], name);
      assert.deepEqual(await mirrored(), ["A"], name);
    }
    // An incident the engine reports in another state IS gone.
    Object.assign(engine, whole, { incidents: [{ ...INC_A, state: "RESOLVED" }] });
    await poll(app);
    assert.deepEqual(await mirrored(), []);
  });
});

// PR #2094 review: the oldest incident may be in what could not be read, so nothing is retried from the rest.
test("a PR or delivery run with an incompletely read incident or child retries nothing", async () => {
  await withEpic(async ({ app, resolved, retry }) => {
    seedOwnRows(app);
    const inner = globalThis.fetch;
    let own: Record<string, unknown> = {};
    let children: unknown[] = [];
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const filter = init?.body ? JSON.parse(String(init.body)).filter : undefined;
      if (String(input).endsWith("/incidents/search") && filter?.processInstanceKey) return new Response(JSON.stringify(own[filter.processInstanceKey] ?? { items: [] }));
      if (String(input).endsWith("/process-instances/search") && filter?.parentProcessInstanceKey) {
        return new Response(JSON.stringify({ items: filter.processDefinitionId === "wait-probe" ? children : [] }));
      }
      return inner(input, init);
    }) as typeof fetch;
    try {
      const delivery = String((await app.db.table<any>("delivery_graph_runs", "run_key").all())[0].process_key);
      const pr = String((await app.db.table<any>("pull_requests", "pr_key").all())[0].process_key);
      for (const child of [null, {}, { processInstanceKey: null }, { processInstanceKey: "" }, { processInstanceKey: {} }]) {
        children = [child, { processInstanceKey: "902" }];
        own = { "902": { items: [INC_B] } };
        assert.equal((await retry(delivery)).status, 502, `child ${JSON.stringify(child)}`);
      }
      children = [];
      const replies: Record<string, unknown> = {
        "a null row": { items: [null, INC_B] },
        "an unreadable state": { items: [{ ...INC_A, state: 1 }, INC_B] },
        "an unreadable time": { items: [{ ...INC_A, creationTime: 1 }, INC_B] },
        "no key": { items: [{ ...INC_A, incidentKey: null }, INC_B] },
        "no list": {},
        "a full page without a next cursor": { items: Array.from({ length: 100 }, (_, i) => ({ ...INC_B, incidentKey: `n${i}` })) },
      };
      for (const [name, reply] of Object.entries(replies)) {
        own = { [delivery]: reply, [pr]: reply };
        for (const key of [delivery, pr]) assert.equal((await retry(key)).status, 502, `${name}, ${key}`);
      }
      assert.deepEqual(resolved, []);
      // Read whole, the oldest is retried.
      children = [{ processInstanceKey: 901 }, { processInstanceKey: "902" }];
      own = { "901": { items: [INC_A] }, "902": { items: [INC_B] } };
      assert.equal((await retry(delivery)).status, 200);
      assert.deepEqual(resolved, ["A"]);
    } finally {
      globalThis.fetch = inner;
    }
  });
});

test("retrying one of a run's incidents leaves the run showing the oldest one still active", async () => {
  // By the sibling's key: the shown incident A stays.
  await withEpic(async ({ app, resolved, mirrored, retry }) => {
    await poll(app);
    assert.equal((await retry("902")).body.incidentKey, "B");
    assert.deepEqual([resolved, await mirrored()], [["B"], ["A"]]);
    assert.equal((await retry("901")).status, 200);
    assert.deepEqual([resolved, await mirrored()], [["B", "A"], []]);
  });
  // By the run's key: A goes, B is still active and takes its place.
  await withEpic(async ({ app, resolved, mirrored, retry }) => {
    await poll(app);
    assert.equal((await retry("900")).body.incidentKey, "A");
    assert.deepEqual([resolved, await mirrored()], [["A"], ["B"]]);
  });
});

// PR #2094 review: `prerequisite-wait` is tracked in `feature_prerequisites`, yet a run called it.
test("retrying by the key of a called process with its own tracking row updates the owning run's mirror", async () => {
  await withEpic(async ({ app, engine, resolved, mirrored, retry }) => {
    app.db.source().db.run(
      "INSERT INTO feature_prerequisites (subject_key, depends_on_key, state, process_key, created_at, updated_at) VALUES ('owner/repo#9','owner/repo#5','parked','901','2026-01-01','2026-01-01')",
      [],
    );
    await poll(app);
    assert.deepEqual(await mirrored(), ["A"]);
    assert.equal((await retry("901")).body.incidentKey, "A");
    assert.deepEqual([resolved, await mirrored()], [["A"], ["B"]]);

    // The same row on an instance no run called is still retried on its own.
    engine.instances = engine.instances.map((i: any) => (i.processInstanceKey === "901" ? { ...i, parentProcessInstanceKey: null } : i));
    engine.incidents = [INC_A, INC_B];
    assert.equal((await retry("901")).body.incidentKey, "A");
    assert.deepEqual([resolved, await mirrored()], [["A", "A"], ["B"]]);
  });
});

test("an incident on a run that already recorded its outcome shows the same in /run as in /status", async () => {
  await withEpic(async ({ app, engine }) => {
    const sql = app.db.source().db;
    sql.run("UPDATE plans SET status = 'failed' WHERE plan_key = 'owner/repo#9'", []);
    sql.run(
      "INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, created_at, updated_at) VALUES ('owner/repo#7','owner/repo',7,'https://github.com/owner/repo/issues/7','main','failed','700','2026-01-01','2026-01-01')",
      [],
    );
    engine.incidents = [INC_A, { ...INC_B, incidentKey: "F", processInstanceKey: "700" }];
    engine.instances.push({ processInstanceKey: "700", parentProcessInstanceKey: null });
    await poll(app);
    const listed = (await call(app, "listActivePrs", { query: { status: "incident" } })).body.items;
    assert.deepEqual(listed.map((i: any) => i.runKey).sort(), ["owner/repo#7", "owner/repo#9"]);
    for (const key of ["owner/repo#7", "owner/repo#9"]) {
      const shown = (await call(app, "getRun", { query: { key } })).body;
      assert.deepEqual([shown.status, shown.terminal, shown.incident !== null], ["incident", true, true], key);
    }
  });
});

test("incident mirror writes never join another handler's transaction", async () => {
  await withEpic(async ({ app, engine, mirrored, retry }) => {
    const sql = app.db.source().db;
    sql.run(
      "INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES ('owner/repo#1','owner/repo',1,'https://github.com/owner/repo/pull/1','converging','100','2026-01-01','2026-01-01')",
      [],
    );
    const INC_P = { incidentKey: "P", processInstanceKey: "100", state: "ACTIVE", creationTime: "2026-02-03" };
    engine.instances.push({ processInstanceKey: "100", parentProcessInstanceKey: null });
    const prIncident = async () => (await app.db.table<{ pr_key: string; incident_key: string | null }>("pull_requests", "pr_key").get("owner/repo#1"))?.incident_key;
    // The stub ignores the instance filter, so serve one owner's incidents at a time.
    await duringRollback(app, () => poll(app));
    assert.deepEqual(await mirrored(), ["A"], "the poll's run mirror");
    assert.equal((await duringRollback(app, () => retry("900"))).status, 200);
    assert.deepEqual(await mirrored(), ["B"], "the retry's run mirror");
    engine.incidents = [];
    await duringRollback(app, () => poll(app));
    assert.deepEqual(await mirrored(), [], "the poll's clearing");

    engine.incidents = [INC_P];
    await duringRollback(app, () => poll(app));
    assert.equal(await prIncident(), "P", "the poll's PR mirror");
    assert.equal((await duringRollback(app, () => retry("100"))).status, 200);
    assert.equal(await prIncident(), null, "the retry's PR mirror");
  });
});

// PR #2094 review: a poll must not clear an incident on a run status that is later rolled back.
test("an uncommitted run status never clears an incident mirror", async () => {
  await withEpic(async ({ app, engine, mirrored }) => {
    seedOwnRows(app);
    engine.incidents = [INC_A];
    await poll(app);
    assert.deepEqual(await mirrored(), ["A"]);
    // The only run that can hold an incident, seen without its instance.
    await duringRollback(app, () => poll(app), "UPDATE plans SET process_key = NULL");
    assert.deepEqual(await mirrored(), ["A"], "run");
    assert.deepEqual(await ownIncidents(app), ["A", "A"]);
    await duringRollback(app, () => poll(app), "UPDATE pull_requests SET status = 'abandoned'");
    await duringRollback(app, () => poll(app), "UPDATE delivery_graph_runs SET status = 'failed'");
    assert.deepEqual(await ownIncidents(app), ["A", "A"], "PR and delivery run");
  });
});

test("an incident read for a PR or delivery run that changed meanwhile is not written to it", async () => {
  await withEpic(async ({ app, engine }) => {
    seedOwnRows(app);
    const sql = app.db.source().db;
    engine.incidents = [INC_A];
    // Relaunched while the engine answered: the incident belongs to the previous instance.
    engine.onSearch = () => {
      sql.run("UPDATE pull_requests SET process_key = process_key || '1'", []);
      sql.run("UPDATE delivery_graph_runs SET process_key = process_key || '1'", []);
    };
    await poll(app);
    assert.deepEqual(await ownIncidents(app), [null, null], "relaunched");
    engine.onSearch = undefined;
    await poll(app);
    assert.deepEqual(await ownIncidents(app), ["A", "A"]);
    // Ended while the engine answered (with another incident): cleared, not updated.
    engine.incidents = [INC_B];
    engine.onSearch = () => {
      sql.run("UPDATE pull_requests SET status = 'merged'", []);
      sql.run("UPDATE delivery_graph_runs SET status = 'done'", []);
    };
    await poll(app);
    assert.deepEqual(await ownIncidents(app), [null, null], "ended");
  });
});

test("a PR or delivery run that ended while the engine reported its shown incident again is cleared", async () => {
  await withEpic(async ({ app, engine }) => {
    seedOwnRows(app);
    engine.incidents = [INC_A];
    await poll(app);
    assert.deepEqual(await ownIncidents(app), ["A", "A"]);
    engine.onSearch = () => {
      app.db.source().db.run("UPDATE pull_requests SET status = 'merged'", []);
      app.db.source().db.run("UPDATE delivery_graph_runs SET status = 'done'", []);
    };
    await poll(app);
    assert.deepEqual(await ownIncidents(app), [null, null]);
  });
});

// PR #2094 review: an incident list read before a resolution must not bring the resolved incident back.
test("concurrent retries of two incidents of a run leave neither shown", async () => {
  await withEpic(async ({ app, engine, resolved, mirrored, retry }) => {
    await poll(app);
    let waiting = 0;
    let release = () => {};
    const bothRead = new Promise<void>((r) => { release = r; });
    engine.holdReply = async () => {
      if (++waiting === 2) release();
      await bothRead;
    };
    const replies = await Promise.all([retry("901"), retry("902")]);
    assert.deepEqual(replies.map((r) => r.status), [200, 200]);
    assert.deepEqual([[...resolved].sort(), await mirrored()], [["A", "B"], []]);
  });
});

test("a poll that read an incident before it was retried does not show it again", async () => {
  // [instance to retry, which search of the poll reads its incidents]
  for (const [key, nth] of [["100", 1], ["200", 2], ["900", 3]] as const) {
    await withEpic(async ({ app, engine, mirrored, retry }) => {
      seedOwnRows(app);
      engine.incidents = [INC_A];
      const shown = async () => [...(await ownIncidents(app)), (await mirrored())[0] ?? null][nth - 1];
      let search = 0;
      engine.holdReply = async () => {
        if (++search !== nth) return;
        engine.holdReply = undefined;
        assert.equal((await retry(key)).status, 200);
      };
      await poll(app);
      assert.equal(await shown(), null, key);
      // The engine reporting it in a later read is the truth again.
      engine.incidents = [INC_A];
      await poll(app);
      assert.equal(await shown(), "A", key);
    });
  }
});

// PR #2094 review: the retried job fails again, and a poll mirrors that before the retry gets its answer.
test("a retry never clears an incident a poll mirrored while it was resolving another", async () => {
  for (const [key, nth] of [["100", 0], ["200", 1], ["900", 2], ["901", 2]] as const) {
    for (const complete of nth === 2 ? [true, false] : [true]) {
      await withEpic(async ({ app, engine, resolved, mirrored, retry }) => {
        seedOwnRows(app);
        const shown = async () => [...(await ownIncidents(app)), (await mirrored())[0] ?? null][nth];
        engine.incidents = [INC_A];
        await poll(app);
        assert.equal(await shown(), "A", key);
        engine.onResolved = async () => {
          engine.onResolved = undefined;
          // An incomplete sweep adds only to a run that shows nothing.
          if (!complete) await runIncidents(app.db).delete("900");
          engine.incidents = complete ? [INC_B] : [INC_B, { ...INC_B, processInstanceKey: undefined }];
          await poll(app);
          // An incomplete sweep that left A out does not prove A gone.
          assert.equal(await shown(), complete ? "B" : "A", key);
        };
        const reply = await retry(key);
        assert.equal(reply.body.incidentKey, "A", `${key}: ${JSON.stringify(reply)}`);
        assert.deepEqual([resolved, await shown()], [["A"], "B"], `${key}, ${complete ? "complete" : "incomplete"} poll`);
      });
    }
  }
});

test("a poll that read no incident before a retry read some does not clear them", async () => {
  await withEpic(async ({ app, engine, mirrored, retry }) => {
    engine.incidents = [];
    engine.holdReply = async () => {
      engine.holdReply = undefined;
      engine.incidents = [INC_A, INC_B];
      assert.equal((await retry("900")).body.incidentKey, "A");
      assert.deepEqual(await mirrored(), ["B"]);
    };
    await poll(app);
    assert.deepEqual(await mirrored(), ["B"]);
  });
});

test("an item that leaves the list between two pages hides no incident", async () => {
  // Incidents: one of the first page is resolved before the second is read.
  await withEpic(async ({ app, engine, mirrored }) => {
    const noise = Array.from({ length: 100 }, (_, i) => ({ ...INC_B, incidentKey: `n${i}`, processInstanceKey: "800" }));
    engine.instances.push({ processInstanceKey: "800", parentProcessInstanceKey: null });
    engine.incidents = [...noise, INC_A];
    await poll(app);
    assert.deepEqual(await mirrored(), ["A"]);
    engine.holdReply = async () => {
      engine.holdReply = undefined;
      engine.incidents = engine.incidents.slice(1);
    };
    await poll(app);
    assert.deepEqual(await mirrored(), ["A"]);
  });
  // A delivery run's children: one of the first page ends before the second is read.
  await withEpic(async ({ app, engine }) => {
    seedOwnRows(app);
    app.db.source().db.run("DELETE FROM pull_requests", []);
    let children = Array.from({ length: 101 }, (_, i) => ({ processInstanceKey: `c${i}` }));
    engine.children = (id) => (id === "wait-probe" ? children : []);
    const asked: string[] = [];
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const own = String(input).endsWith("/incidents/search") ? JSON.parse(String(init?.body)).filter.processInstanceKey : undefined;
      if (own) asked.push(own);
      return inner(input, init);
    }) as typeof fetch;
    engine.onChildren = () => {
      engine.onChildren = undefined;
      children = children.slice(1);
    };
    try {
      await poll(app);
    } finally {
      globalThis.fetch = inner;
    }
    assert.ok(asked.includes("c100"), "the last child was read");
  });
});

test("a full page without a next cursor is not the end of the list", async () => {
  await withEpic(async ({ app, engine, mirrored }) => {
    await poll(app);
    assert.deepEqual(await mirrored(), ["A"]);
    engine.dropCursor = true;
    engine.incidents = Array.from({ length: 100 }, (_, i) => ({ ...INC_B, incidentKey: `n${i}` }));
    await poll(app);
    assert.deepEqual(await mirrored(), ["A"]);
  });
});

test("a retry never picks its run from another handler's uncommitted rows", async () => {
  // The request's own key: its record vanishes inside the open transaction.
  await withEpic(async ({ app, engine, retry }) => {
    seedOwnRows(app);
    engine.incidents = [INC_A];
    await poll(app);
    assert.equal((await duringRollback(app, () => retry("100"), "UPDATE pull_requests SET process_key = NULL")).status, 200);
    assert.equal((await ownIncidents(app))[0], null);
  });
  // A child's key: the run moves onto the child inside the open transaction.
  await withEpic(async ({ app, resolved, mirrored, retry }) => {
    await poll(app);
    assert.equal((await duringRollback(app, () => retry("901"), "UPDATE plans SET process_key = '901'")).status, 200);
    assert.deepEqual([resolved, await mirrored()], [["A"], ["B"]]);
    assert.deepEqual((await runIncidents(app.db).all()).map((r) => r.process_key), ["900"]);
  });
});

// PR #2094 review: `abandoned` is also the outcome of a run whose PR was closed; its instance can live on.
for (const kind of ["feature", "epic"] as const) {
  test(`a live ${kind} run whose outcome is abandoned still shows its incident; a terminated one does not`, async () => {
    await withEpic(async ({ app, engine, mirrored }) => {
      const sql = app.db.source().db;
      const key = kind === "epic" ? "owner/repo#9" : "owner/repo#7";
      if (kind === "feature") {
        sql.run("DELETE FROM plans", []);
        sql.run(
          "INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, created_at, updated_at) VALUES ('owner/repo#7','owner/repo',7,'https://github.com/owner/repo/issues/7','main','abandoned','900','2026-01-01','2026-01-01')",
          [],
        );
      } else sql.run("UPDATE plans SET status = 'abandoned'", []);
      const shown = async () => [
        (await call(app, "getRun", { query: { key } })).body.incident?.key ?? null,
        (await call(app, "listActivePrs", { query: { status: "incident" } })).body.items.map((i: any) => i.incident.key),
        (await call(app, "listIncidents")).body.items.map((i: any) => i.incidentKey),
      ];
      engine.incidents = [INC_A];
      await poll(app);
      assert.deepEqual([await mirrored(), await shown()], [["A"], ["A", ["A"], ["A"]]]);

      sql.run(kind === "epic" ? "UPDATE plans SET status = 'dispatched'" : "UPDATE feature_runs SET status = 'running'", []);
      sql.run("INSERT OR REPLACE INTO _urban_instance_state (process_instance_key, state, waiting_on_human, updated_at) VALUES ('900', 'TERMINATED', 0, 't')", []);
      assert.deepEqual(await shown(), [null, [], []]);
      engine.onSearch = () => assert.fail("no run can hold an incident, so the engine is not asked");
      await poll(app);
      assert.deepEqual(await mirrored(), []);
    });
  });
}

/** A live PR and a live delivery run, which mirror incidents on their own rows. */
function seedOwnRows(app: TestApp): void {
  const sql = app.db.source().db;
  sql.run(
    "INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES ('owner/repo#1','owner/repo',1,'https://github.com/owner/repo/pull/1','converging','100','2026-01-01','2026-01-01')",
    [],
  );
  sql.run("INSERT INTO delivery_graph_runs (run_key, title, digest, status, process_key, created_at, updated_at) VALUES ('g1','g','d','running','200','2026-01-01','2026-01-01')", []);
}

const ownIncidents = async (app: TestApp) => [
  (await app.db.table<{ incident_key: string | null }>("pull_requests", "pr_key").all())[0]?.incident_key,
  (await app.db.table<{ incident_key: string | null }>("delivery_graph_runs", "run_key").all())[0]?.incident_key,
];
