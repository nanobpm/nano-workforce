// Issue #2053: raising the jobs that wait too long, and the operator's change on a running run. The
// in-browser engine has no job search or update, so a small double serves those wire calls; the data
// layer is the real migrated schema.
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import setRunPriority from "../operations/setRunPriority.ts";
import { withGithubOff } from "../test/serviceHarness.ts";
import { startFeature } from "./feature.ts";
import { startPlan } from "./plan.ts";
import { startMerge, submitPr } from "./prSubmit.ts";
import { getRunPriority, inheritedPriority, PRIORITY_AGE_STEP_MS, recordRunPriority, withRunStart } from "./priority.ts";
import { ageWaitingJobs, changeRunPriority, type WaitingJob } from "./priorityPasses.ts";

const HOUR = 3_600_000;
const engine = { base: "http://localhost/v2", headers: {} };

interface FakeJob extends WaitingJob {
  jobKey: string;
  processInstanceKey?: string;
}
/** The engine calls this feature makes. `refuse` gives a job's update a status of its own. */
function fakeEngine(jobs: FakeJob[], children: Record<string, string[]> = {}, refuse: Record<string, number> = {}) {
  const variables: Record<string, unknown> = {};
  const patched: string[] = [];
  const reply = (status: number, body: unknown = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status });
  const fetch = async (url: unknown, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(url)).pathname.replace(/^\/v2/, "");
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (path === "/process-instances/search") return reply(200, { items: (children[body.filter.parentProcessInstanceKey] ?? []).map((k) => ({ processInstanceKey: k, state: "ACTIVE" })) });
    if (path === "/jobs/search") {
      const { from = 0, after, limit } = body.page;
      const items = jobs
        .filter((j) => (body.filter.jobKey ? j.jobKey === body.filter.jobKey : j.processInstanceKey === body.filter.processInstanceKey))
        .filter((j) => after === undefined || j.jobKey > after)
        .slice(from, from + limit);
      return reply(200, { items, page: { endCursor: items.at(-1)?.jobKey ?? null } });
    }
    const scope = /^\/element-instances\/(.+)\/variables$/.exec(path);
    if (scope && init?.method === "PUT") {
      variables[scope[1]] = body.variables.priority;
      return reply(204);
    }
    const key = /^\/jobs\/(.+)$/.exec(path)?.[1];
    if (!key || init?.method !== "PATCH") return reply(404);
    patched.push(key);
    if (refuse[key]) return reply(refuse[key]);
    const job = jobs.find((j) => j.jobKey === key);
    if (!job) return reply(404);
    job.priority = body.changeset.priority;
    return reply(204);
  };
  return { variables, patched, fetch: fetch as typeof globalThis.fetch };
}
async function withFetch<T>(fetch: typeof globalThis.fetch, fn: () => Promise<T>): Promise<T> {
  const before = globalThis.fetch;
  globalThis.fetch = fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = before;
  }
}

test("acceptance: a low-priority job is taken in the end, under a steady stream of urgent ones", async () => {
  const run = async (aging: boolean) => {
    const at = (h: number) => new Date(h * HOUR).toISOString();
    const jobs: FakeJob[] = [{ jobKey: "low", priority: -1, creationTime: at(0) }];
    return await withFetch(fakeEngine(jobs).fetch, async () => {
      // Each hour two urgent jobs arrive and one worker is free: it takes the highest priority, then the oldest.
      for (let h = 0; h < 100; h++) {
        for (const n of [1, 2]) jobs.push({ jobKey: `urgent-${h}-${n}`, priority: 2, creationTime: at(h) });
        if (aging) await ageWaitingJobs(engine, jobs, h * HOUR);
        const best = jobs.reduce((a, b) => ((b.priority ?? 0) > (a.priority ?? 0) ? b : a));
        jobs.splice(jobs.indexOf(best), 1);
        if (best.jobKey === "low") return h;
      }
      return null;
    });
  };
  assertEquals(await run(false), null, "without aging it starves");
  assertEquals(await run(true), (3 * PRIORITY_AGE_STEP_MS) / HOUR);
});

test("aging updates only jobs that are due, and one refused job does not hold up the others", async () => {
  const old = new Date(0).toISOString();
  const jobs: FakeJob[] = [
    { jobKey: "no-priority", creationTime: old },
    { jobKey: "no-time", priority: 0 },
    { jobKey: "top", priority: 2, creationTime: old },
    { jobKey: "refused", priority: 0, creationTime: old },
    { jobKey: "due", priority: 0, creationTime: old },
  ];
  const e = fakeEngine(jobs, {}, { refused: 409 });
  assertEquals(await withFetch(e.fetch, () => ageWaitingJobs(engine, jobs, 24 * HOUR)), 1);
  assertEquals(e.patched, ["refused", "due"]);
  assertEquals(jobs[4].priority, 1);
  const down = fakeEngine(jobs, {}, { refused: 503 });
  assertEquals(await withFetch(down.fetch, () => ageWaitingJobs(engine, jobs, 36 * HOUR)), 0);
  assertEquals(down.patched, ["refused"], "an engine that is down is not asked for every job");
});

test("aging starts from the priority a job has now, not from the sweep's copy", async () => {
  const job: FakeJob = { jobKey: "j", priority: 0, creationTime: new Date(0).toISOString() };
  const sweep = [{ ...job }];
  job.priority = 2;
  const e = fakeEngine([job]);
  assertEquals(await withFetch(e.fetch, () => ageWaitingJobs(engine, sweep, 24 * HOUR)), 0);
  assertEquals([job.priority, e.patched], [2, []]);
});

async function withFeature(fn: (data: Awaited<ReturnType<typeof bootPreMigrated>>["db"]) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-priority-");
  const app = await bootPreMigrated(resolve(import.meta.dirname, ".."), { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    const t = "2026-01-01T00:00:00.000Z";
    app.db.source().db.run(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'main', 'running', 'F', ?, ?)`, [t, t]);
    await fn(app.db);
  } finally {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("two changes at once leave the store and the engine on the same priority", async () => {
  await withFeature(async (data) => {
    const jobs: FakeJob[] = [{ jobKey: "j", processInstanceKey: "F", priority: 0 }];
    const e = fakeEngine(jobs);
    let first = true;
    // The first request to the engine is the slow one.
    const slow = (async (url: unknown, init?: RequestInit) => {
      if (first) {
        first = false;
        await new Promise((r) => setTimeout(r, 50));
      }
      return e.fetch(url as string, init);
    }) as typeof globalThis.fetch;
    await withFetch(slow, () => Promise.all([changeRunPriority(data, engine, "o/r#1", 1), changeRunPriority(data, engine, "o/r#1", 2)]));
    assertEquals([(await getRunPriority(data, "o/r#1"))?.priority, e.variables.F, jobs[0].priority], [2, 2, 2]);
  });
});

test("a child started while the change runs gets the new priority", async () => {
  await withFeature(async (data) => {
    const jobs: FakeJob[] = [];
    const children: Record<string, string[]> = {};
    const e = fakeEngine(jobs, children);
    // The child starts just before its parent's variable changes, so it copied the old value.
    const racing = (async (url: unknown, init?: RequestInit) => {
      if (String(url).endsWith("/element-instances/F/variables")) {
        children.F = ["C"];
        jobs.push({ jobKey: "c", processInstanceKey: "C", priority: 0 });
      }
      return e.fetch(url as string, init);
    }) as typeof globalThis.fetch;
    const change = await withFetch(racing, () => changeRunPriority(data, engine, "o/r#1", 2));
    assertEquals([change?.complete, e.variables, jobs[0].priority], [true, { F: 2, C: 2 }, 2]);
  });
});

test("a tree that never stops growing is reported as incomplete", async () => {
  await withFeature(async (data) => {
    const children: Record<string, string[]> = { F: [] };
    const e = fakeEngine([], children);
    const growing = (async (url: unknown, init?: RequestInit) => {
      const res = await e.fetch(url as string, init);
      if (String(url).endsWith("/process-instances/search")) children.F.push(`C${children.F.length}`);
      return res;
    }) as typeof globalThis.fetch;
    assertEquals((await withFetch(growing, () => changeRunPriority(data, engine, "o/r#1", 2)))?.complete, false);
  });
});

/** Waiting jobs of instance F, more than one search page holds, with keys in search order. */
const manyJobs = (): FakeJob[] => Array.from({ length: 250 }, (_, i) => ({ jobKey: `j${String(i).padStart(3, "0")}`, processInstanceKey: "F", priority: 0 }));

test("a job that is taken between two search pages does not hide another waiting job", async () => {
  // The second case takes the very job the cursor points at.
  for (const taken of [0, 199]) {
    await withFeature(async (data) => {
      const jobs = manyJobs();
      const e = fakeEngine(jobs);
      let searches = 0;
      const racing = (async (url: unknown, init?: RequestInit) => {
        const res = await e.fetch(url as string, init);
        if (String(url).endsWith("/jobs/search") && ++searches === 1) jobs.splice(taken, 1);
        return res;
      }) as typeof globalThis.fetch;
      const change = await withFetch(racing, () => changeRunPriority(data, engine, "o/r#1", 2));
      assertEquals([searches, jobs.length, jobs.filter((j) => j.priority !== 2), change?.complete], [2, 249, [], true]);
    });
  }
});

test("a full search page without a cursor that advances is reported as incomplete", async () => {
  for (const page of [undefined, { endCursor: null }, { endCursor: "" }, { endCursor: "j000" }]) {
    await withFeature(async (data) => {
      const e = fakeEngine(manyJobs());
      const broken = (async (url: unknown, init?: RequestInit) => {
        const res = await e.fetch(url as string, init);
        return String(url).endsWith("/jobs/search") ? new Response(JSON.stringify({ ...(await res.json()), page })) : res;
      }) as typeof globalThis.fetch;
      assertEquals((await withFetch(broken, () => changeRunPriority(data, engine, "o/r#1", 2)))?.complete, false, JSON.stringify(page));
    });
  }
});

test("an operator changes a running run: its nested instances, waiting jobs and the PR it opened", async () => {
  const dir = testTmpDir("nwf-priority-");
  const app = await bootPreMigrated(resolve(import.meta.dirname, ".."), { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    const db = app.db.source().db;
    const t = "2026-01-01T00:00:00.000Z";
    db.run(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'main', 'running', 'F', ?, ?)`, [t, t]);
    const addPr = (n: number, key: string) =>
      db.run(`INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, root_request_key, created_at, updated_at) VALUES (?, 'o/r', ?, 'u', 'converging', ?, 'o/r#1', ?, ?)`, [`o/r#${n}`, n, key, t, t]);
    addPr(2, "P");
    addPr(3, "Q");
    await recordRunPriority(app.db, "o/r#2", { priority: 0, source: "inherited" });
    await recordRunPriority(app.db, "o/r#3", { priority: -1, source: "explicit" });
    const jobs: FakeJob[] = ["F", "F-child", "P", "Q"].map((k) => ({ jobKey: `job-${k}`, processInstanceKey: k, priority: 0 }));
    const e = fakeEngine(jobs, { F: ["F-child"] });
    const set = async (body: unknown, fetch = e.fetch) => {
      assert(app.api, "the app exposes its operations");
      const api = app.api;
      const res = await withFetch(fetch, () => api.call("setRunPriority", { body }));
      return { status: res.status, body: res.body };
    };

    assertEquals(await set({ key: "o/r#1", priority: 2, actor: "alice" }), { status: 200, body: { key: "o/r#1", priority: 2, actor: "alice", changed: ["o/r#1", "o/r#2"], instances: 3, jobs: 3 } });
    assertEquals(e.variables, { F: 2, "F-child": 2, P: 2 });
    assertEquals(jobs.map((j) => j.priority), [2, 2, 2, 0], "the PR with its own priority keeps it");
    assertEquals(await getRunPriority(app.db, "o/r#1"), { priority: 2, source: "operator" });
    assertEquals(await getRunPriority(app.db, "o/r#2"), { priority: 2, source: "inherited" });

    assertEquals((await set({ key: "o/r#1", priority: 1 }, fakeEngine(jobs, {}, { "job-F": 503 }).fetch)).status, 502, "an incomplete change is reported");
    assertEquals((await set({ key: "o/r#404", priority: 1 })).status, 404);
    for (const priority of [3, 1.5, "1", null]) assertEquals((await set({ key: "o/r#1", priority })).status, 400, String(priority));

    // An epic's promotion PR roots on itself, so it is found through the plan.
    db.run(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, promotion_pr, created_at, updated_at) VALUES ('o/r#7', 'o/r', 7, 'u', 'running', 'o/r#3', ?, ?)`, [t, t]);
    await recordRunPriority(app.db, "o/r#3", { priority: 0, source: "inherited" });
    assertEquals((await set({ key: "o/r#7", priority: -1 })).status, 200);
    assertEquals(await getRunPriority(app.db, "o/r#3"), { priority: -1, source: "inherited" });

    assert(app.api);
    const status = await app.api.call("listActivePrs", {});
    // biome-ignore lint/suspicious/noExplicitAny: test projection over an untyped response body
    const items = (status.body as any).items as { prKey?: string; priority: number }[];
    assertEquals(items.filter((i) => i.prKey).map((i) => [i.prKey, i.priority]).sort(), [["o/r#2", 1], ["o/r#3", -1]]);
  } finally {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Calls the operation with a log that is kept: its answer, and every line it wrote. */
async function setWithLog(data: Data, fetch: typeof globalThis.fetch) {
  const lines: string[] = [];
  const write = (m: string) => lines.push(m);
  // biome-ignore lint/suspicious/noExplicitAny: only the parts of the app this operation uses
  const app: any = { data, log: { info: write, warn: write, error: write, debug: write } };
  // biome-ignore lint/suspicious/noExplicitAny: only the parts of the request this operation uses
  const input: any = { req: { headers: new Headers() }, body: { key: "o/r#1", priority: 2, actor: "alice" } };
  const res = await withFetch(fetch, async () => await setRunPriority(input, app));
  // biome-ignore lint/suspicious/noExplicitAny: test projection over an untyped response body
  return { status: res.status, error: (res.body as any).error as string, audit: lines.filter((l) => l.startsWith("audit:")) };
}

test("a change whose engine call fails after the store is audited as incomplete", async () => {
  // The connection is lost on the first call, or after the instance has already been changed.
  for (const [path, jobs] of [["/element-instances/F/variables", 0], ["/jobs/b", 1]] as const) {
    await withFeature(async (data) => {
      const e = fakeEngine(["a", "b"].map((k) => ({ jobKey: k, processInstanceKey: "F", priority: 0 })));
      const lost = (async (url: unknown, init?: RequestInit) => {
        if (String(url).endsWith(path)) throw new Error("socket hang up");
        return e.fetch(url as string, init);
      }) as typeof globalThis.fetch;
      const res = await setWithLog(data, lost);
      assertEquals([res.status, (await getRunPriority(data, "o/r#1"))?.priority], [502, 2]);
      assert(res.error.includes("the priority is stored"), res.error);
      assertEquals(res.audit, [`audit: priority set key=o/r#1 priority=2 actor=alice jobs=${jobs} complete=false`]);
    });
  }
});

test("a change that fails before the store is audited, and not reported as stored", async () => {
  await withFeature(async (data) => {
    await recordRunPriority(data, "o/r#1", { priority: 0, source: "label" });
    data.source().db.run("CREATE TRIGGER refuse_priority BEFORE UPDATE ON run_priorities BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const e = fakeEngine([]);
    const res = await setWithLog(data, e.fetch);
    assertEquals([res.status, (await getRunPriority(data, "o/r#1"))?.priority, e.variables], [502, 0, {}]);
    assert(!res.error.includes("is stored"), res.error);
    assertEquals(res.audit, ["audit: priority set key=o/r#1 priority=2 actor=alice stored=unconfirmed complete=false"]);
  });
});

const issue = (n: number) => ({ repo: "o/r", number: n, url: `https://github.com/o/r/issues/${n}`, planKey: `o/r#${n}` });
const pr = { repo: "o/r", number: 2, url: "https://github.com/o/r/pull/2", prKey: "o/r#2" };
type Data = Parameters<typeof changeRunPriority>[0];
type StartEngine = Parameters<typeof submitPr>[1];
const STARTS: { name: string; change: string; start: (data: Data, engine: StartEngine) => Promise<unknown>; before?: (data: Data, engine: StartEngine) => Promise<unknown> }[] = [
  { name: "a feature", change: "o/r#5", start: (d, e) => startFeature(d, e, issue(5), "main", true, true) },
  { name: "an epic", change: "o/r#7", start: (d, e) => startPlan(d, e, issue(7), "main") },
  { name: "a PR run that inherits from the changed feature", change: "o/r#1", start: (d, e) => submitPr(d, e, pr, [], 20, false, "o/r#1") },
  { name: "a merge handoff", change: "o/r#2", before: (d, e) => submitPr(d, e, pr, [], 20, false, "o/r#1"), start: (d, e) => startMerge(d, e, { ...pr, round: 1 }) },
];
for (const s of STARTS) {
  test(`a change made while the engine creates ${s.name} reaches the new instance`, async () => {
    await withGithubOff(() => withFeature(async (data) => {
      const e = fakeEngine([]);
      let pending: ReturnType<typeof changeRunPriority> | undefined;
      let racing = false;
      let n = 0;
      const seeded: unknown[] = [];
      // biome-ignore lint/suspicious/noExplicitAny: only the calls a start makes
      const starter: any = {
        createInstance: async (req: { variables?: Record<string, unknown> }) => {
          if (racing) {
            seeded.push(req.variables?.priority);
            pending = changeRunPriority(data, engine, s.change, 2);
            // Time for a change that doesn't wait to finish against the old instances.
            await Promise.race([pending, new Promise((r) => setTimeout(r, 100))]);
          }
          return { processInstanceKey: `NEW-${++n}` };
        },
        cancelInstance: async () => {},
      };
      await withFetch(e.fetch, async () => {
        await s.before?.(data, starter);
        racing = true;
        await s.start(data, starter);
        const change = await pending;
        assertEquals([seeded, change?.complete, e.variables[`NEW-${n}`]], [[0], true, 2]);
      });
      assertEquals((await getRunPriority(data, s.change))?.priority, 2);
    }));
  });
}

test("a change that outlasts its wait for a start is stored, and reported as incomplete", async () => {
  await withFeature(async (data) => {
    const e = fakeEngine([]);
    let finish = () => {};
    const start = withRunStart(["o/r#1"], () => new Promise<void>((r) => (finish = r)));
    const change = await withFetch(e.fetch, () => changeRunPriority(data, engine, "o/r#1", 2, 20));
    assertEquals([change?.complete, e.variables.F, (await getRunPriority(data, "o/r#1"))?.priority], [false, 2, 2]);
    finish();
    await start;
  });
});

const LOST: { name: string; change: string; start: (data: Data, engine: StartEngine) => Promise<unknown>; before?: (data: Data, engine: StartEngine) => Promise<unknown> }[] = [
  ...STARTS.filter((s) => s.name !== "an epic"), // a failed create folds the epic to `failed`, so it has no active run
  { name: "a merge handoff, for the run the PR inherits from", change: "o/r#1", before: STARTS[3].before, start: STARTS[3].start },
];
for (const s of LOST) {
  test(`a change is incomplete while the lost create of ${s.name} is unresolved, and complete after a new start`, async () => {
    await withGithubOff(() => withFeature(async (data) => {
      let lost = false;
      let n = 0;
      // biome-ignore lint/suspicious/noExplicitAny: only the calls a start makes
      const starter: any = {
        createInstance: async () => {
          if (lost) throw new Error("socket hang up");
          return { processInstanceKey: `NEW-${++n}` };
        },
        cancelInstance: async () => {},
        searchProcessInstances: async () => [],
        searchVariables: async () => [],
      };
      const e = fakeEngine([]);
      await withFetch(e.fetch, async () => {
        await s.before?.(data, starter);
        lost = true;
        let failed = false;
        await s.start(data, starter).catch(() => (failed = true));
        assert(failed, "the start reports the lost create");
        const change = await changeRunPriority(data, engine, s.change, 2);
        assertEquals([change?.complete, (await getRunPriority(data, s.change))?.priority], [false, 2]);
        // The poller settles a merge intent and a lost feature launch passes its grace; then the run starts again.
        data.source().db.run("UPDATE pull_requests SET rollback_pending_key = NULL");
        data.source().db.run("UPDATE feature_runs SET launched_at = NULL WHERE process_key IS NULL");
        lost = false;
        await s.start(data, starter);
        assertEquals([(await changeRunPriority(data, engine, s.change, 1))?.complete, e.variables[`NEW-${n}`]], [true, 1]);
      });
    }));
  });
}

test("a PR opened by a run without a stored priority inherits 0 and follows later changes", async () => {
  await withGithubOff(() => withFeature(async (data) => {
    assertEquals(await inheritedPriority(data, null), null);
    // biome-ignore lint/suspicious/noExplicitAny: only the call a start makes
    const starter: any = { createInstance: async () => ({ processInstanceKey: "P" }) };
    await submitPr(data, starter, pr, [], 20, false, "o/r#1");
    assertEquals(await getRunPriority(data, "o/r#2"), { priority: 0, source: "inherited" });
    // A PR that was itself running at the upgrade has no row either.
    const t = "2026-01-01T00:00:00.000Z";
    data.source().db.run(`INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, root_request_key, created_at, updated_at) VALUES ('o/r#3', 'o/r', 3, 'u', 'converging', 'Q', 'o/r#1', ?, ?)`, [t, t]);
    const e = fakeEngine([]);
    const change = await withFetch(e.fetch, () => changeRunPriority(data, engine, "o/r#1", 2));
    assertEquals([change?.keys.sort(), e.variables], [["o/r#1", "o/r#2", "o/r#3"], { F: 2, P: 2, Q: 2 }]);
  }));
});
