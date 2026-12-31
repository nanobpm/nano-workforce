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
    const restore = installEngineRest((path, body) => {
      if (fail && path.startsWith(fail)) return { status: 503 };
      const { from = 0, limit = 100 } = body.page ?? {};
      if (path === "incidents/search") {
        const own = body.filter.processInstanceKey;
        return { body: { items: incidents.filter((i) => !own || i.processInstanceKey === own).slice(from, from + limit) } };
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
