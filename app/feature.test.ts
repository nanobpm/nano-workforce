// Unit coverage for the single-issue feature run domain (issue #172).
//
// `startFeature` mirrors `startPlan`: it registers/refreshes the `feature_runs` aggregate
// (idempotent on `feature_key`), starts `feature.bpmn`, and persists the process key. These tests
// drive it against an in-memory data layer + a stub engine and assert the row shape, the
// short-circuit on an already-running run, the in-place restart of a settled run, and the seeded
// process variables (the single `task` slice + the base-branch brief).
import { after, test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import { AGENT_SLA_TIMEOUT } from "./agentSla.ts";
import { withTrackingViews } from "../test/trackingViews.ts";
import { adoptAutoResolveOnLiveFeatureRun, FEATURE_PROCESS_ID, FEATURE_TERMINAL_STATUSES, featureTaskId, foldCompletedFeatureRun, promoteLiveFeatureAutoResolveSource, recoverLostLaunch, startFeature } from "./feature.ts";

// `startFeature` now fetches the issue title (issue #248) via the GitHub transport. Force the token
// transport with no token so the fetch is a hermetic no-op (returns null) — no `gh` subprocess, no
// network — and the row `title` deterministically coalesces to the `owner/repo#N` key. A dedicated
// test below stubs a successful fetch to cover the real-title path. Capture the prior values and
// restore them after this file's tests so the module-scope mutation never leaks into other test
// files under concurrent `node --test`.
const PRIOR_TRANSPORT = process.env["NANO_PR_GITHUB_TRANSPORT"];
const PRIOR_TOKEN = process.env["GITHUB_TOKEN"];
process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
delete process.env["GITHUB_TOKEN"];
after(() => {
  if (PRIOR_TRANSPORT === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
  else process.env["NANO_PR_GITHUB_TRANSPORT"] = PRIOR_TRANSPORT;
  if (PRIOR_TOKEN === undefined) delete process.env["GITHUB_TOKEN"];
  else process.env["GITHUB_TOKEN"] = PRIOR_TOKEN;
});

function memTable(rows: any[], key: string) {
  return {
    get: (k: any) => Promise.resolve(rows.find((r) => r[key] === k) ?? null),
    find: (q: any) =>
      Promise.resolve(rows.filter((r) => Object.entries(q).every(([f, v]) => r[f] === v))),
    insert: (r: any) => {
      rows.push(r);
      return Promise.resolve(r);
    },
    update: (k: any, patch: any) => {
      const r = rows.find((x) => x[key] === k);
      if (r) Object.assign(r, patch);
      return Promise.resolve(r);
    },
    delete: (k: any) => {
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i][key] === k) rows.splice(i, 1);
      return Promise.resolve();
    },
  };
}

function memData(stores: Record<string, { rows: any[]; key: string }>) {
  return {
    // Serve the ADR-0065 derived tracking VIEW (`feature_runs__tracking`) off the base store so the
    // intake idempotency reader (which reads `derived_status`, issue #704) resolves against the same
    // rows — a base row with no explicitly-seeded `derived_status` folds `derived_status := status`.
    table: withTrackingViews((name: string, key: string) =>
      memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    // Minimal `open().exec()` for the guarded CAS folds (`foldCompletedFeatureRun`), so the re-seed-
    // window regression below can drive the real CAS predicate (same feature_key + process_key +
    // status = the observed transient, now a bound param) against the mid-reseed row.
    open: () => ({
      // The restart's repo-lock release (issue #1319) is validated against real SQLite in
      // app/repoLockReconciler.test.ts; a no-op here.
      tx(fn: (q: any) => unknown) {
        return fn(this);
      },
      // Repo-lock reads (issue #1364 review): the retained-cover confirmation counts the feature's
      // un-released rows in `stores.repo_locks`; every other read (tracking scans) sees nothing.
      query: (sql: string, params: any[]) => {
        if (/^SELECT COUNT\(\*\) AS "n" FROM "repo_locks"/.test(sql)) {
          const [, run_key] = params;
          const n = (stores.repo_locks?.rows ?? []).filter((r) => r.run_key === run_key && r.state !== "released").length;
          return Promise.resolve([{ n }]);
        }
        return Promise.resolve([]);
      },
      exec: (sql: string, params: any[]) => {
        // Retained-parent release (issue #1364 review): frees rows of features handed off to the PR,
        // unless the test pins them (`sticky`) to model a failed cleanup.
        if (/^UPDATE "repo_locks" SET "state" = 'released'/.test(sql)) {
          let changed = 0;
          const prKey = params[params.length - 1];
          const owners = new Set((stores.feature_runs?.rows ?? []).filter((f) => f.pr_key === prKey).map((f) => f.feature_key));
          for (const r of stores.repo_locks?.rows ?? []) {
            if ((owners.has(r.run_key) || r.run_key === prKey) && r.state !== "released" && !r.sticky) {
              r.state = "released";
              changed += 1;
            }
          }
          return Promise.resolve({ changed });
        }
        // Repo-lock admission (issue #1315 review): startFeature marks the run lock-aware.
        if (/^INSERT INTO "repo_locks"/.test(sql)) {
          admittedLocks.push(String(params[1]));
          return Promise.resolve({ changed: 1 });
        }
        if (/"repo_locks"/.test(sql)) return Promise.resolve({ changed: 0 });
        // Atomic steward-opt-in CAS (PR #1371 review): incarnation + flag<>1 (+ default-source) guards.
        if (/^UPDATE "feature_runs" SET "auto_resolve_escalations" = 1, "updated_at" = \? WHERE "feature_key" = \? AND "process_key" = \? AND "auto_resolve_escalations" <> 1/.test(sql)) {
          const [updated_at, feature_key, process_key, subject] = params;
          const needsDefault = /"source" = 'default'/.test(sql);
          const srcRow = (stores.auto_resolve_escalations_sources?.rows ?? []).find((r) => r.subject_key === subject);
          if (needsDefault && srcRow?.source !== "default") return Promise.resolve({ changed: 0 });
          let changed = 0;
          for (const r of stores.feature_runs?.rows ?? []) {
            if (r.feature_key === feature_key && r.process_key === process_key && r.auto_resolve_escalations !== 1) {
              r.auto_resolve_escalations = 1;
              r.updated_at = updated_at;
              changed += 1;
            }
          }
          return Promise.resolve({ changed });
        }
        if (/^UPDATE "auto_resolve_escalations_sources" SET "source" = 'explicit'/.test(sql)) {
          const [updated_at, subject_key, feature_key, process_key, flag] = params;
          const live = (stores.feature_runs?.rows ?? []).some(
            (r) => r.feature_key === feature_key && r.process_key === process_key && (r.auto_resolve_escalations ?? 0) === flag,
          );
          const hit = (stores.auto_resolve_escalations_sources?.rows ?? []).find((r) => r.subject_key === subject_key && r.source === "default");
          if (!live || !hit) return Promise.resolve({ changed: 0 });
          Object.assign(hit, { source: "explicit", updated_at });
          return Promise.resolve({ changed: 1 });
        }
        // Incarnation-guarded source upsert (PR #1371 review): honours the EXISTS(process_key) guard.
        if (/^INSERT INTO "auto_resolve_escalations_sources"/.test(sql)) {
          const [subject_key, source, updated_at, feature_key, process_key] = params;
          if (!(stores.feature_runs?.rows ?? []).some((r) => r.feature_key === feature_key && r.process_key === process_key)) {
            return Promise.resolve({ changed: 0 });
          }
          stores.auto_resolve_escalations_sources ??= { rows: [], key: "subject_key" };
          const rows = stores.auto_resolve_escalations_sources.rows;
          const hit = rows.find((r) => r.subject_key === subject_key);
          if (hit) Object.assign(hit, { source, updated_at });
          else rows.push({ subject_key, source, updated_at });
          return Promise.resolve({ changed: 1 });
        }
        if (!/UPDATE "feature_runs" SET .* WHERE "feature_key" = \? AND "process_key" = \? AND "status" = \?/.test(sql)) {
          throw new Error(`memData.exec: unhandled sql: ${sql}`);
        }
        const [status, label, updated_at, feature_key, process_key, expect_status] = params;
        const rows = stores.feature_runs?.rows ?? [];
        let changed = 0;
        for (const r of rows) {
          if (r.feature_key === feature_key && r.process_key === process_key && r.status === expect_status) {
            r.status = status;
            r.delivery_label = label;
            r.updated_at = updated_at;
            changed += 1;
          }
        }
        return Promise.resolve({ changed });
      },
    }),
  } as any;
}

/** Run keys `startFeature` admitted as lock-aware, across every memData in this file. */
const admittedLocks: string[] = [];

const PARSED = {
  repo: "owner/repo",
  number: 42,
  url: "https://github.com/owner/repo/issues/42",
  planKey: "owner/repo#42",
};

test("startFeature: admits the run as lock-aware so its readiness wait is not a legacy holder (#1315 review)", async () => {
  const data = memData({ feature_runs: { rows: [] as any[], key: "feature_key" } });
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-1" }) } as any;
  const before = admittedLocks.length;
  await startFeature(data, engine, PARSED, "main", true, false);
  assertEquals(admittedLocks.slice(before), ["owner/repo#42"]);
});

test("featureTaskId: deterministic branch slug derivable from the issue number alone", () => {
  assertEquals(featureTaskId(42), "issue-42");
  assertEquals(featureTaskId(1), "issue-1");
});

test("startFeature: inserts a running feature_runs row and persists the process key", async () => {
  const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
  const data = memData(stores);
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-9" }) } as any;

  const result = await startFeature(data, engine, PARSED, "main", false, false);

  assertEquals(result.featureKey, "owner/repo#42");
  assertEquals(result.processKey, "PI-9");
  assertEquals(result.outcome, "started");
  assertEquals(result.alreadyRunning, false);
  const row = stores.feature_runs.rows[0];
  assertEquals(row.feature_key, "owner/repo#42");
  assertEquals(row.repo, "owner/repo");
  assertEquals(row.issue_number, 42);
  assertEquals(row.base_branch, "main");
  assertEquals(row.status, "running");
  assertEquals(row.process_key, "PI-9");
  assertEquals(row.converge, 0);
  assertEquals(row.auto_merge, 0);
  assertEquals(row.pr_key, null);
});

test("startFeature: converge/autoMerge flags are persisted as 0/1", async () => {
  const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-1" }) } as any;
  await startFeature(memData(stores), engine, PARSED, "main", true, true);
  const row = stores.feature_runs.rows[0];
  assertEquals(row.converge, 1);
  assertEquals(row.auto_merge, 1);
});

test("startFeature: humanApproval is persisted as 0/1 and seeded onto the instance (issue #826)", async () => {
  for (const humanApproval of [true, false]) {
    const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
    let vars: any = null;
    const engine = {
      createInstance: (req: any) => {
        vars = req.variables;
        return Promise.resolve({ processInstanceKey: "PI-1" });
      },
    } as any;
    await startFeature(memData(stores), engine, PARSED, "main", true, true, null, {}, humanApproval);
    assertEquals(stores.feature_runs.rows[0].human_approval, humanApproval ? 1 : 0);
    assertEquals(vars.humanApproval, humanApproval);
  }
});

// Issue #1357: NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT is the project default for an absent opt-in; an
// explicit value (true OR false) wins, and the seeded source label says which applied.
test("startFeature: an absent opt-in takes NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT; explicit false still opts out (issue #1357)", async () => {
  const prev = process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
  process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = "true";
  try {
    for (const [arg, value, source] of [[undefined, true, "default"], [false, false, "explicit"], [true, true, "explicit"]] as const) {
      const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
      let vars: any = null;
      const engine = {
        createInstance: (req: any) => {
          vars = req.variables;
          return Promise.resolve({ processInstanceKey: "PI-1" });
        },
      } as any;
      const r: any = await startFeature(memData(stores), engine, PARSED, "main", true, true, null, {}, false, arg);
      assertEquals(stores.feature_runs.rows[0].auto_resolve_escalations, value ? 1 : 0);
      assertEquals(vars.autoResolveEscalations, value);
      assertEquals(vars.autoResolveEscalationsSource, source);
      assertEquals(r.effective.autoResolveEscalations, value);
      assertEquals(r.effective.autoResolveEscalationsSource, source);
    }
  } finally {
    if (prev === undefined) delete process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
    else process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = prev;
  }
});

test("startFeature: an explicit opt-in adopted onto a LIVE run sets the subject-row flag; the project default does too, but never over an explicit opt-out (issue #1357)", async () => {
  const prev = process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
  process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = "true";
  try {
    // `recorded` = the live run's persisted opt-in source (PR #1371 review): a default-derived opt-in
    // widens only a run whose 0 itself came from the default — never an explicit opt-out, nor a run with
    // no recorded source (fail closed).
    for (const [arg, recorded, expected] of [
      [undefined, "default", 1],
      [undefined, "explicit", 0],
      [undefined, null, 0],
      [false, "default", 0],
      [true, "explicit", 1],
      [true, null, 1],
    ] as const) {
      const stores: Record<string, { rows: any[]; key: string }> = {
        feature_runs: {
          rows: [{ feature_key: "owner/repo#42", status: "running", process_key: "PI-LIVE", auto_resolve_escalations: 0 }],
          key: "feature_key",
        },
        auto_resolve_escalations_sources: {
          rows: recorded == null ? [] : [{ subject_key: "feature:owner/repo#42", source: recorded, updated_at: "t" }],
          key: "subject_key",
        },
      };
      let created = 0;
      const engine = { createInstance: () => { created += 1; return Promise.resolve({ processInstanceKey: "PI-NEW" }); } } as any;
      const r = await startFeature(memData(stores), engine, PARSED, "main", false, false, null, {}, false, arg);
      assertEquals(r.outcome, "already-active");
      assertEquals(created, 0);
      assertEquals(stores.feature_runs.rows[0].auto_resolve_escalations, expected, `arg=${arg} recorded=${recorded}`);
    }
  } finally {
    if (prev === undefined) delete process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
    else process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = prev;
  }
});

// PR #1371 steward review: an explicit opt-out is recorded with provenance and every later retry that
// omits the field READS it — the project default never re-defaults it, across any number of retries.
test("startFeature: an explicit steward opt-out survives two later retries that omit the field (PR #1371)", async () => {
  const prev = process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
  process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = "true";
  try {
    const stores: Record<string, { rows: any[]; key: string }> = { feature_runs: { rows: [], key: "feature_key" }, auto_resolve_escalations_sources: { rows: [], key: "subject_key" } };
    let n = 0;
    let vars: any = null;
    const engine = { createInstance: (req: any) => { n += 1; vars = req.variables; return Promise.resolve({ processInstanceKey: `PI-${n}` }); } } as any;
    const first = await startFeature(memData(stores), engine, PARSED, "main", false, false, null, {}, false, false);
    assertEquals(first.outcome, "started");
    assertEquals(stores.auto_resolve_escalations_sources.rows[0].source, "explicit");
    for (let retry = 1; retry <= 2; retry++) {
      stores.feature_runs.rows[0].derived_status = "abandoned"; // the prior incarnation ended
      const r: any = await startFeature(memData(stores), engine, PARSED, "main", false, false);
      assertEquals(r.outcome, "started", `retry ${retry}`);
      assertEquals(stores.feature_runs.rows[0].auto_resolve_escalations, 0, `retry ${retry}`);
      assertEquals(vars.autoResolveEscalations, false, `retry ${retry}`);
      assertEquals(vars.autoResolveEscalationsSource, "explicit", `retry ${retry}`);
      assertEquals(stores.auto_resolve_escalations_sources.rows[0].source, "explicit", `retry ${retry}`);
    }
    assertEquals(n, 3);
  } finally {
    if (prev === undefined) delete process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
    else process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = prev;
  }
});

// PR #1371 review: a SAME-value explicit request onto a live default-derived run changes no flag but must
// persist `explicit` provenance, so a later omitted-field retry under a changed default inherits it.
test("startFeature: a same-value explicit request on a live default-derived run records explicit provenance (PR #1371)", async () => {
  const prev = process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
  try {
    for (const [flag, arg, envDefault] of [
      [0, false, "false"],
      [1, true, "true"],
    ] as const) {
      process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = envDefault;
      const stores: Record<string, { rows: any[]; key: string }> = {
        feature_runs: { rows: [{ feature_key: "owner/repo#42", status: "running", process_key: "PI-LIVE", auto_resolve_escalations: flag }], key: "feature_key" },
        auto_resolve_escalations_sources: { rows: [{ subject_key: "feature:owner/repo#42", source: "default", updated_at: "t" }], key: "subject_key" },
      };
      const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-NEW" }) } as any;
      const r = await startFeature(memData(stores), engine, PARSED, "main", false, false, null, {}, false, arg);
      assertEquals(r.outcome, "already-active");
      assertEquals(stores.feature_runs.rows[0].auto_resolve_escalations, flag, `arg=${arg}`);
      assertEquals(stores.auto_resolve_escalations_sources.rows[0].source, "explicit", `arg=${arg}`);
    }
  } finally {
    if (prev === undefined) delete process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
    else process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = prev;
  }
});

test("adoptAutoResolveOnLiveFeatureRun: never touches a replacement incarnation (PR #1371 review)", async () => {
  const stores: any = {
    feature_runs: { rows: [{ feature_key: "owner/repo#42", status: "running", process_key: "PI-NEW", auto_resolve_escalations: 0 }], key: "feature_key" },
    auto_resolve_escalations_sources: { rows: [{ subject_key: "feature:owner/repo#42", source: "default", updated_at: "t0" }], key: "subject_key" },
  };
  assertEquals(await adoptAutoResolveOnLiveFeatureRun(memData(stores), "owner/repo#42", "PI-OLD", "default"), false);
  assertEquals(await adoptAutoResolveOnLiveFeatureRun(memData(stores), "owner/repo#42", "PI-OLD", "explicit"), false);
  assertEquals(await adoptAutoResolveOnLiveFeatureRun(memData(stores), "owner/repo#42", "", "default"), false);
  assertEquals(stores.feature_runs.rows[0].auto_resolve_escalations, 0);
  assertEquals(stores.auto_resolve_escalations_sources.rows[0].source, "default");
  assertEquals(await adoptAutoResolveOnLiveFeatureRun(memData(stores), "owner/repo#42", "PI-NEW", "default"), true);
  assertEquals(stores.feature_runs.rows[0].auto_resolve_escalations, 1);
  assertEquals(stores.auto_resolve_escalations_sources.rows[0].source, "default");
});

/** A live `0/default` run, the shared starting point for the concurrent-request interleavings. */
function liveDefaultOff(): any {
  return {
    feature_runs: { rows: [{ feature_key: "owner/repo#42", status: "running", process_key: "PI-1", auto_resolve_escalations: 0 }], key: "feature_key" },
    auto_resolve_escalations_sources: { rows: [{ subject_key: "feature:owner/repo#42", source: "default", updated_at: "t0" }], key: "subject_key" },
  };
}

test("live feature steward opt-in: an explicit opt-out landing before a stale default adoption wins (PR #1371 review)", async () => {
  const stores = liveDefaultOff();
  // Both requests read 0/default; the explicit-false promotion commits first.
  assertEquals(await promoteLiveFeatureAutoResolveSource(memData(stores), "owner/repo#42", "PI-1", false), true);
  assertEquals(await adoptAutoResolveOnLiveFeatureRun(memData(stores), "owner/repo#42", "PI-1", "default"), false);
  assertEquals(stores.feature_runs.rows[0].auto_resolve_escalations, 0);
  assertEquals(stores.auto_resolve_escalations_sources.rows[0].source, "explicit");
});

test("live feature steward opt-in: a default adoption landing first makes the stale explicit-false promotion a no-op (PR #1371 review)", async () => {
  const stores = liveDefaultOff();
  assertEquals(await adoptAutoResolveOnLiveFeatureRun(memData(stores), "owner/repo#42", "PI-1", "default"), true);
  assertEquals(await promoteLiveFeatureAutoResolveSource(memData(stores), "owner/repo#42", "PI-1", false), false);
  assertEquals(stores.feature_runs.rows[0].auto_resolve_escalations, 1);
  assertEquals(stores.auto_resolve_escalations_sources.rows[0].source, "default");
});

test("live feature steward opt-in: a stale default adoption never overwrites an explicit-true provenance (PR #1371 review)", async () => {
  for (const order of ["explicit-first", "default-first"]) {
    const stores = liveDefaultOff();
    const explicit = () => adoptAutoResolveOnLiveFeatureRun(memData(stores), "owner/repo#42", "PI-1", "explicit");
    const deflt = () => adoptAutoResolveOnLiveFeatureRun(memData(stores), "owner/repo#42", "PI-1", "default");
    if (order === "explicit-first") {
      await explicit();
      assertEquals(await deflt(), false, order);
    } else {
      await deflt();
      await explicit();
    }
    assertEquals(stores.feature_runs.rows[0].auto_resolve_escalations, 1, order);
    assertEquals(stores.auto_resolve_escalations_sources.rows[0].source, "explicit", order);
  }
});

test("startFeature: autoResolveEscalations is persisted as 0/1 and seeded onto the instance (issue #889)", async () => {
  for (const autoResolve of [true, false]) {
    const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
    let vars: any = null;
    const engine = {
      createInstance: (req: any) => {
        vars = req.variables;
        return Promise.resolve({ processInstanceKey: "PI-1" });
      },
    } as any;
    await startFeature(memData(stores), engine, PARSED, "main", true, true, null, {}, false, autoResolve);
    assertEquals(stores.feature_runs.rows[0].auto_resolve_escalations, autoResolve ? 1 : 0);
    assertEquals(vars.autoResolveEscalations, autoResolve);
  }
});

// Issue #956 review (Copilot thread 4547353302): the feature-side steering text lived ONLY on the
// feature instance's variables, so a poller/crash re-enrollment of the convergence loop (which
// re-enters `submitPr` with no job variables) dropped it. Persist the trimmed text on the
// `feature_runs` row BEFORE the instance/handoff exists, so every later enrollment path can recover it.
test("startFeature: persists the trimmed custom-instructions text on the feature_runs row (#956 review)", async () => {
  const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-1" }) } as any;
  await startFeature(memData(stores), engine, PARSED, "main", true, true, "  prefer Deno; add integration tests  ");
  assertEquals(stores.feature_runs.rows[0].custom_instructions, "prefer Deno; add integration tests");
});

test("startFeature: persists NULL custom-instructions when omitted or blank (#956 review)", async () => {
  for (const input of [null, "   "]) {
    const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
    const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-1" }) } as any;
    await startFeature(memData(stores), engine, PARSED, "main", true, true, input);
    assertEquals(stores.feature_runs.rows[0].custom_instructions ?? null, null);
  }
});

test("startFeature: a re-seed refreshes the persisted custom-instructions text (#956 review)", async () => {
  const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
  const data = memData(stores);
  // The keyless re-seed below first looks for a lost launch (issue #1413): the engine has none.
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-1" }), searchVariables: async () => [], searchProcessInstances: async () => [] } as any;
  await startFeature(data, engine, PARSED, "main", true, true, "first steering");
  // Simulate a settled row so the re-seed (update) branch runs.
  stores.feature_runs.rows[0].process_key = null;
  // An old launch generation: past the lost-launch reconcile grace, so the empty search is trusted.
  stores.feature_runs.rows[0].launched_at = "2020-01-01T00:00:00.000Z";
  await startFeature(data, engine, PARSED, "main", true, true, "second steering");
  assertEquals(stores.feature_runs.rows[0].custom_instructions, "second steering", "the fresh run's steering wins on a re-seed");
});

test("startFeature: a re-seed clears the prior run's projected agent lease (issue #1071 review)", async () => {
  const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
  const data = memData(stores);
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-1" }) } as any;
  await startFeature(data, engine, PARSED, "main", false, false);
  Object.assign(stores.feature_runs.rows[0], { process_key: null, status: "failed", active_worker: "old-agent", lease_until: "2024-01-01T00:00:00Z" });
  await startFeature(data, engine, PARSED, "main", false, false);
  assertEquals(stores.feature_runs.rows[0].active_worker, null);
  assertEquals(stores.feature_runs.rows[0].lease_until, null);
});

test("startFeature: seeds the single task slice + base-branch brief onto the instance", async () => {
  let captured: any = null;
  const engine = {
    createInstance: (req: any) => {
      captured = req;
      return Promise.resolve({ processInstanceKey: "PI-2" });
    },
  } as any;
  await startFeature(
    memData({ feature_runs: { rows: [], key: "feature_key" } }),
    engine,
    PARSED,
    "epic/x",
    true,
    false,
  );
  assertEquals(captured.processDefinitionId, FEATURE_PROCESS_ID);
  const v = captured.variables;
  assertEquals(v.featureKey, "owner/repo#42");
  assertEquals(v.issue, "owner/repo#42");
  assertEquals(v.task.id, "issue-42");
  assertEquals(v.task.title, "owner/repo#42");
  assertEquals(typeof v.task.prompt, "string");
  assertEquals(v.task.prompt.includes("owner/repo#42"), true);
  assertEquals(v.converge, true);
  assertEquals(v.autoMerge, false);
  // A single-issue run owns its issue, so the agent is told it may claim it (epic slices never set this).
  assertEquals(v.claimIssue, true);
  assertEquals(v.baseBranch, "epic/x");
  // The brief is the authoritative base-branch override the agent gets via appendPrompt.
  assertEquals(v.baseBranchBrief.includes("epic/x"), true);
  // Agent-result variables are pre-seeded so the escalation loop + record worker can reference them.
  assertEquals(v.pr, null);
  assertEquals(v.status, null);
});

test("startFeature: seeds the pre-PR repository envelope so the harness provisions an isolated clone (#684)", async () => {
  let captured: any = null;
  const engine = {
    createInstance: (req: any) => {
      captured = req;
      return Promise.resolve({ processInstanceKey: "PI-684" });
    },
  } as any;
  await startFeature(
    memData({ feature_runs: { rows: [], key: "feature_key" } }),
    engine,
    PARSED,
    "epic/x",
    true,
    false,
  );
  // Without the envelope the c8ctl harness leaves cwd undefined and the agent mutates the worker's
  // shared launch dir; with it, the harness clones a throwaway workspace. The implementation path is
  // PRE-PR, so it checks out the BASE branch (`ref`) and the harness cuts the deterministic
  // `feat/<task.id>` feature branch off it (`branch.create`).
  const ns = (captured.variables as Record<string, any>)["io.nanobpm.agentTask"];
  const repo = ns.repository;
  assertEquals(repo.url, "https://github.com/owner/repo.git");
  assertEquals(repo.ref, "epic/x");
  // `branch` is a TOP-LEVEL sibling of `repository` (issue #882) — the harness reads it from the root.
  assertEquals(ns.branch.create, "feat/issue-42");
  assertEquals(ns.branch.create, `feat/${featureTaskId(PARSED.number)}`);
  // The blobless/single-branch monorepo shaping rides along, exactly like the PR-based envelope.
  assertEquals(repo.singleBranch, true);
  assertEquals(repo.filter, "blob:none");
});

test("startFeature: custom instructions ride the instance as a variable (trimmed)", async () => {
  let captured: any = null;
  const engine = {
    createInstance: (req: any) => {
      captured = req;
      return Promise.resolve({ processInstanceKey: "PI-3" });
    },
  } as any;
  await startFeature(
    memData({ feature_runs: { rows: [], key: "feature_key" } }),
    engine,
    PARSED,
    "main",
    false,
    false,
    "  prefer Deno; keep the diff small  ",
  );
  assertEquals(captured.variables.customInstructions, "prefer Deno; keep the diff small");
});

test("startFeature: blank/absent custom instructions are seeded as null", async () => {
  let captured: any = null;
  const engine = {
    createInstance: (req: any) => {
      captured = req;
      return Promise.resolve({ processInstanceKey: "PI-4" });
    },
  } as any;
  // Absent (default arg) → null.
  await startFeature(memData({ feature_runs: { rows: [], key: "feature_key" } }), engine, PARSED, "main", false, false);
  assertEquals(captured.variables.customInstructions, null);
  // Whitespace-only → null (so the appendPrompt FEEL skips the block instead of appending an empty heading).
  await startFeature(memData({ feature_runs: { rows: [], key: "feature_key" } }), engine, PARSED, "main", false, false, "   ");
  assertEquals(captured.variables.customInstructions, null);
});

test("startFeature: an already-running run short-circuits (no new instance)", async () => {
  const stores = {
    feature_runs: {
      rows: [{ feature_key: "owner/repo#42", status: "running", process_key: "PI-OLD" }],
      key: "feature_key",
    },
  };
  let created = 0;
  const engine = {
    createInstance: () => {
      created += 1;
      return Promise.resolve({ processInstanceKey: "PI-NEW" });
    },
  } as any;
  const result = await startFeature(memData(stores), engine, PARSED, "main", false, false);
  assertEquals(created, 0);
  assertEquals("alreadyRunning" in result && (result as any).alreadyRunning, true);
  assertEquals(result.outcome, "already-active");
  assertEquals(result.processKey, "PI-OLD");
});

test("startFeature: a run parked at the operator task (awaiting_operator) short-circuits a re-dispatch", async () => {
  // A blocked run parked at the feature-blocked user task is NON-terminal, so re-dispatching the
  // same issue must not spawn an orphaned parallel instance — it short-circuits until the operator
  // acknowledges it (which settles it to terminal `blocked`).
  assertEquals(FEATURE_TERMINAL_STATUSES.includes("awaiting_operator" as any), false);
  const stores = {
    feature_runs: {
      rows: [{ feature_key: "owner/repo#42", status: "awaiting_operator", process_key: "PI-PARK" }],
      key: "feature_key",
    },
  };
  let created = 0;
  const engine = {
    createInstance: () => {
      created += 1;
      return Promise.resolve({ processInstanceKey: "PI-NEW" });
    },
  } as any;
  const result = await startFeature(memData(stores), engine, PARSED, "main", false, false);
  assertEquals(created, 0);
  assertEquals("alreadyRunning" in result && (result as any).alreadyRunning, true);
  assertEquals(result.processKey, "PI-PARK");
});

test("startFeature: a settled run is restarted in place (status reset, pr/outcome cleared)", async () => {
  const stores = {
    feature_runs: {
      rows: [
        {
          feature_key: "owner/repo#42",
          status: "opened", engine_completed_at: "2026-01-01T00:00:00.000Z",
          process_key: "PI-OLD",
          pr_key: "owner/repo#100",
          outcome: "prior run",
          converge: 0,
          auto_merge: 0,
        },
      ],
      key: "feature_key",
    },
  };
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-2" }) } as any;
  await startFeature(memData(stores), engine, PARSED, "main", true, true);
  const row = stores.feature_runs.rows[0];
  assertEquals(row.status, "running");
  assertEquals(row.pr_key, null);
  assertEquals(row.outcome, null);
  assertEquals(row.converge, 1);
  assertEquals(row.auto_merge, 1);
  assertEquals(row.process_key, "PI-2");
});

// Issue #808 (TOCTOU review follow-up, RED first): the re-seed of a settled run flips `status` back to
// `running` but installs the NEW process key only AFTER `createInstance` returns. If the OLD
// `process_key` were left in place across that await, the poller's guarded fold
// (`foldCompletedFeatureRun`, keyed on the OLD key + `status='running'`) would still match the fresh
// incarnation mid-reseed and terminalize it. The reset now clears `process_key` to NULL atomically
// with the status reset, so throughout the window the guard matches ZERO rows. This test fires the
// exact interval: inside the `createInstance` stub (the window after the reset, before the new key is
// written) it runs the real CAS against the OLD key and asserts it is a no-op and the row is untouched.
test("startFeature: the re-seed window nulls process_key so a concurrent COMPLETED fold on the OLD key is a no-op (issue #808)", async () => {
  const stores = {
    feature_runs: {
      rows: [{
        feature_key: "owner/repo#42",
        repo: "owner/repo",
        issue_number: 42,
        status: "opened", engine_completed_at: "2026-01-01T00:00:00.000Z", // a prior settled incarnation
        process_key: "PI-OLD",
        pr_key: "owner/repo#100",
        delivery_label: "PR raised",
        converge: 0,
        auto_merge: 0,
      }],
      key: "feature_key",
    },
  };
  const data = memData(stores);
  let windowStatus: string | undefined;
  let windowProcessKey: string | undefined;
  let foldWon: boolean | undefined;
  const engine = {
    // Runs DURING the re-seed window: the row has been reset to `running` but the new key is not yet
    // installed. Simulate the poller's guarded fold on the OLD key racing here.
    createInstance: async () => {
      const row = stores.feature_runs.rows[0];
      windowStatus = row.status;
      windowProcessKey = row.process_key;
      foldWon = await foldCompletedFeatureRun(data, "owner/repo#42", "PI-OLD", "opened", "PR raised");
      return { processInstanceKey: "PI-NEW" };
    },
  } as any;
  await startFeature(data, engine, PARSED, "main", false, false);
  // Mid-reseed the row was `running` with process_key CLEARED, so the OLD-key guard matched nothing.
  assertEquals(windowStatus, "running");
  assertEquals(windowProcessKey, null);
  assertEquals(foldWon, false); // the concurrent fold was a no-op — the fresh incarnation is safe
  const row = stores.feature_runs.rows[0];
  // The run finished the reseed uncorrupted: still `running`, now carrying the NEW key.
  assertEquals(row.status, "running");
  assertEquals(row.process_key, "PI-NEW");
});

test("startFeature: an in-place restart clears a stale acknowledged_at (re-earn the tick-off)", async () => {
  const stores = {
    feature_runs: {
      rows: [
        {
          feature_key: "owner/repo#42",
          status: "merged",
          process_key: "PI-OLD",
          pr_key: "owner/repo#100",
          acknowledged_at: "2024-01-01T00:00:00Z",
          converge: 1,
          auto_merge: 1,
        },
      ],
      key: "feature_key",
    },
  };
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-3" }) } as any;
  await startFeature(memData(stores), engine, PARSED, "main", true, true);
  const row = stores.feature_runs.rows[0];
  assertEquals(row.status, "running");
  assertEquals(row.acknowledged_at, null);
});

// Issue #704 (RED first): the feature-side twin of the #503 `submitPr`/epic re-admission wedges. Under
// urban 0.81.0 the `instanceTracking` reconciler is a SOURCE, not a writer: on cancel/terminate it no
// longer stamps the terminal `abandoned` onto base `feature_runs.status` — the terminal is recomputed
// on read as `feature_runs__tracking.derived_status`. A terminated run therefore keeps its base
// `status` frozen at its last worker transient (`running`/`escalated`/`awaiting_operator`) while
// `derived_status` reads `abandoned`. The intake idempotency reader MUST classify on `derived_status`,
// or a terminated run wedges `already-active` forever — a green success that dispatches NO instance.
//
// (a) present + TERMINATED: base row present, `status` frozen, `derived_status: "abandoned"` → the
// resubmit dispatches a FRESH instance and reports `started` with a new processKey.
test("startFeature: resubmits a derive-only-terminated run (base 'running', derived 'abandoned') — started, not already-active", async () => {
  const stores = {
    feature_runs: {
      rows: [{
        feature_key: "owner/repo#42",
        repo: "owner/repo",
        issue_number: 42,
        status: "running", // base transient FROZEN — the reconciler no longer writes the terminal
        derived_status: "abandoned", // ADR-0065 derive-only terminal
        process_key: "PI-DEAD",
        pr_key: null,
        converge: 0,
        auto_merge: 0,
      }],
      key: "feature_key",
    },
  };
  let created = 0;
  const engine = {
    createInstance: () => {
      created += 1;
      return Promise.resolve({ processInstanceKey: "PI-FRESH" });
    },
  } as any;
  const result = await startFeature(memData(stores), engine, PARSED, "main", false, false);
  assertEquals(created, 1); // NOT wedged — a fresh incarnation was dispatched
  assertEquals(result.outcome, "started");
  assertEquals(result.alreadyRunning, false);
  assertEquals(result.processKey, "PI-FRESH"); // a NEW instance key, not the dead PI-DEAD
  const row = stores.feature_runs.rows[0];
  assertEquals(row.status, "running"); // restarted in place
  assertEquals(row.process_key, "PI-FRESH");
});

// (b) vanished instance (feature_runs row absent — a clean reset dropped it): the intake sees no prior
// run at all and inserts a fresh one. Resubmit dispatches a fresh instance and reports `started`.
// (The present-but-instance-state-vanished shape — where derived_status cannot fold — is #630's edge;
// this asserts the row-absent boundary is resubmittable here.)
test("startFeature: resubmits when the prior run row has vanished (row absent) — started", async () => {
  const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
  let created = 0;
  const engine = {
    createInstance: () => {
      created += 1;
      return Promise.resolve({ processInstanceKey: "PI-REBORN" });
    },
  } as any;
  const result = await startFeature(memData(stores), engine, PARSED, "main", false, false);
  assertEquals(created, 1);
  assertEquals(result.outcome, "started");
  assertEquals(result.processKey, "PI-REBORN");
  assertEquals(stores.feature_runs.rows[0].process_key, "PI-REBORN");
});

// A genuinely-live prior run (non-terminal derived edge) still short-circuits `already-active` — a
// live run cannot be double-started.
test("startFeature: a non-terminal derived run still short-circuits (already-active, no new instance)", async () => {
  const stores = {
    feature_runs: {
      rows: [{
        feature_key: "owner/repo#42",
        status: "running",
        derived_status: "running", // still live
        process_key: "PI-LIVE",
      }],
      key: "feature_key",
    },
  };
  let created = 0;
  const engine = {
    createInstance: () => {
      created += 1;
      return Promise.resolve({ processInstanceKey: "PI-NEW" });
    },
  } as any;
  const result = await startFeature(memData(stores), engine, PARSED, "main", false, false);
  assertEquals(created, 0);
  assertEquals(result.outcome, "already-active");
  assertEquals(result.alreadyRunning, true);
  assertEquals(result.processKey, "PI-LIVE");
});

// The silent-success contract (#704 fix #3): when the engine returns NO instance key the intake
// dispatched nothing — it must report `noop-terminal` (a distinct non-success), never a green
// `started`. The operation maps this to a 502 so the page renders "nothing started" distinctly.
test("startFeature: a start that dispatches no instance reports noop-terminal (not a green success)", async () => {
  const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: null }) } as any;
  const result = await startFeature(memData(stores), engine, PARSED, "main", false, false);
  assertEquals(result.outcome, "noop-terminal");
  assertEquals(result.processKey, null);
  assertEquals(result.alreadyRunning, false);
});

// #704 follow-up (review): a `noop-terminal` start leaves a `feature_runs` row at base `running` with
// `process_key: null` — NO engine instance was ever dispatched. That phantom row's `derived_status`
// folds to the non-terminal base `running` (there is no terminated instance to fold to `abandoned`),
// so without the null-`process_key` admission guard a retry would short-circuit `already-active` and
// wedge resubmission forever. Assert the retry stays RESUBMITTABLE and re-dispatches.
test("startFeature: retry after a noop-terminal re-dispatches (a null process_key row is not already-active)", async () => {
  const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
  // Round 1: the engine dispatches nothing → noop-terminal, leaving a running/process_key:null row.
  const noopEngine = { createInstance: () => Promise.resolve({ processInstanceKey: null }) } as any;
  const first = await startFeature(memData(stores), noopEngine, PARSED, "main", false, false);
  assertEquals(first.outcome, "noop-terminal");
  assertEquals(stores.feature_runs.rows[0].status, "running");
  assertEquals(stores.feature_runs.rows[0].process_key, null);
  // Round 2: a healthy engine now dispatches — the retry must NOT wedge as already-active.
  let created = 0;
  const engine = {
    createInstance: () => {
      created += 1;
      return Promise.resolve({ processInstanceKey: "PI-RETRY" });
    },
    // A noop-terminal launch never landed (issue #1413's lost-launch recovery finds nothing).
    searchVariables: async () => [],
    searchProcessInstances: async () => [],
  } as any;
  const second = await startFeature(memData(stores), engine, PARSED, "main", false, false);
  assertEquals(created, 1);
  assertEquals(second.outcome, "started");
  assertEquals(second.alreadyRunning, false);
  assertEquals(second.processKey, "PI-RETRY");
});

// `title` — the fetched issue title when available, else the `owner/repo#N` key — on BOTH the insert
// (new run) and update (in-place restart) paths, so the title-led grid never renders a blank cell.
test("startFeature: coalesces title to the key when the fetch yields nothing (insert path)", async () => {
  const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-T1" }) } as any;
  await startFeature(memData(stores), engine, PARSED, "main", false, false);
  assertEquals(stores.feature_runs.rows[0].title, "owner/repo#42");
});

test("startFeature: repopulates a non-blank title on the in-place restart (update path)", async () => {
  const stores = {
    feature_runs: {
      rows: [{ feature_key: "owner/repo#42", status: "opened", engine_completed_at: "2026-01-01T00:00:00.000Z", title: null, process_key: "PI-OLD" }],
      key: "feature_key",
    },
  };
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-T2" }) } as any;
  await startFeature(memData(stores), engine, PARSED, "main", false, false);
  assertEquals(stores.feature_runs.rows[0].title, "owner/repo#42");
});

test("startFeature: persists the real issue title when the fetch succeeds", async () => {
  const prevTok = process.env["GITHUB_TOKEN"];
  const prevFetch = globalThis.fetch;
  process.env["GITHUB_TOKEN"] = "t0ken";
  globalThis.fetch = ((url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith("/repos/owner/repo/issues/42")) {
      return Promise.resolve(new Response(JSON.stringify({ title: "Add the widget" }), { status: 200 }));
    }
    throw new Error(`unexpected fetch: ${u}`);
  }) as typeof fetch;
  try {
    const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
    const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-T3" }) } as any;
    await startFeature(memData(stores), engine, PARSED, "main", false, false);
    assertEquals(stores.feature_runs.rows[0].title, "Add the widget");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevTok === undefined) delete process.env["GITHUB_TOKEN"];
    else process.env["GITHUB_TOKEN"] = prevTok;
  }
});

test("startFeature: no readiness ⇒ readinessProbes/probeTimeout/gateKey seeded null (gate skipped)", async () => {
  let captured: any = null;
  const engine = {
    createInstance: (req: any) => {
      captured = req;
      return Promise.resolve({ processInstanceKey: "PI-R0" });
    },
  } as any;
  await startFeature(memData({ feature_runs: { rows: [], key: "feature_key" } }), engine, PARSED, "main", false, false);
  const v = captured.variables;
  assertEquals(v.readinessProbes, null);
  assertEquals(v.probeTimeout, null);
  assertEquals(v.probePollEvery, null);
  assertEquals(v.gateKey, null);
  assertEquals(v.resolvedArtifacts, null);
});

test("startFeature: readiness probes seed the gate variables + a non-blank correlation key", async () => {
  let captured: any = null;
  const engine = {
    createInstance: (req: any) => {
      captured = req;
      return Promise.resolve({ processInstanceKey: "PI-R1" });
    },
  } as any;
  const probes = [
    {
      kind: "capability",
      target: "github-releases:nanobpm/nano-bpm",
      match: { package: "@nanobpm/engine-wasm", capabilityRef: "nanobpm/nano-bpm#631" },
      onTimeout: "escalate",
    },
  ] as any;
  await startFeature(
    memData({ feature_runs: { rows: [], key: "feature_key" } }),
    engine,
    PARSED,
    "main",
    false,
    false,
    null,
    { probes, probeTimeout: "PT30M", probePollEvery: "PT15S" },
  );
  const v = captured.variables;
  assertEquals(v.readinessProbes, probes);
  assertEquals(v.probeTimeout, "PT30M");
  assertEquals(v.probePollEvery, "PT15S");
  // The preflight probe worker requires a non-blank gateKey to publish readiness-ready on.
  assertEquals(v.gateKey, "feature-readiness:owner/repo#42");
  assertEquals(v.resolvedArtifacts, null);
});

test("startFeature: probes without a probeTimeout fail fast (both are load-bearing together)", async () => {
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-R2" }) } as any;
  let threw = false;
  try {
    await startFeature(
      memData({ feature_runs: { rows: [], key: "feature_key" } }),
      engine,
      PARSED,
      "main",
      false,
      false,
      null,
      { probes: [{ kind: "command", target: "x" }] as any, probeTimeout: null },
    );
  } catch (err) {
    threw = true;
    assertEquals((err as Error).message.includes("probeTimeout"), true);
  }
  assertEquals(threw, true);
});

test("startFeature: `effective` echoes exactly the seeded variables (issue #1059)", async () => {
  const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
  let vars: any = null;
  const engine = {
    createInstance: (req: any) => {
      vars = req.variables;
      return Promise.resolve({ processInstanceKey: "PI-1" });
    },
  } as any;
  const result = await startFeature(memData(stores), engine, PARSED, "main", true, false, "  steer  ", {}, false, true);
  assertEquals(result.effective, {
    converge: vars.converge,
    autoMerge: vars.autoMerge,
    convergeOnly: null,
    maxRounds: null,
    blockedOn: null,
    readiness: null,
    autoResolveEscalations: vars.autoResolveEscalations,
    autoResolveEscalationsSource: "explicit",
    customInstructions: { present: true, length: vars.customInstructions.length },
    baseBranch: vars.baseBranch,
    agentSla: { timeout: vars.agentSlaTimeout, source: vars.agentSlaSource },
    implementAgentSla: { timeout: vars.implementAgentSlaTimeout, source: vars.implementAgentSlaSource },
  });
  assertEquals(result.effective?.customInstructions.length, 5);
});

// Issue #1160: per-run agent SLA precedence on the feature door — explicit > size label > default —
// seeded on the instance and persisted on `run_agent_sla` (the feature page's "Agent SLA" field).
async function startWithLabels(labels: string[], explicit: string | null) {
  const prevTok = process.env["GITHUB_TOKEN"];
  const prevFetch = globalThis.fetch;
  process.env["GITHUB_TOKEN"] = "t0ken";
  globalThis.fetch = ((url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith("/repos/owner/repo/issues/42/labels?per_page=100")) {
      return Promise.resolve(new Response(JSON.stringify(labels.map((name) => ({ name }))), { status: 200 }));
    }
    return Promise.resolve(new Response("{}", { status: 404 }));
  }) as typeof fetch;
  try {
    const stores = {
      feature_runs: { rows: [] as any[], key: "feature_key" },
      run_agent_sla: { rows: [] as any[], key: "subject_key" },
    };
    let vars: any = null;
    const engine = {
      createInstance: (req: any) => {
        vars = req.variables;
        return Promise.resolve({ processInstanceKey: "PI-SLA" });
      },
    } as any;
    const result = await startFeature(memData(stores), engine, PARSED, "main", false, false, null, {}, false, false, explicit);
    return { vars, stores, result };
  } finally {
    globalThis.fetch = prevFetch;
    if (prevTok === undefined) delete process.env["GITHUB_TOKEN"];
    else process.env["GITHUB_TOKEN"] = prevTok;
  }
}

test("startFeature: a size:large issue gets the label SLA (PT4H) when no explicit value (#1160)", async () => {
  const { vars, stores, result } = await startWithLabels(["size:large"], null);
  assertEquals(vars.agentSlaTimeout, "PT4H");
  assertEquals(vars.agentSlaSource, "label:size:large");
  assertEquals(stores.run_agent_sla.rows[0].subject_key, PARSED.planKey);
  assertEquals(stores.run_agent_sla.rows[0].timeout, "PT4H");
  assertEquals(result.effective?.agentSla, { timeout: "PT4H", source: "label:size:large" });
});

test("startFeature: an explicit agentSlaTimeout beats the size label (#1160)", async () => {
  const { vars } = await startWithLabels(["size:large"], "PT6H");
  assertEquals(vars.agentSlaTimeout, "PT6H");
  assertEquals(vars.agentSlaSource, "explicit");
});

test("startFeature: no explicit value and no size label ⇒ the global default (#1160)", async () => {
  const { vars } = await startWithLabels(["bug"], null);
  assertEquals(vars.agentSlaTimeout, AGENT_SLA_TIMEOUT);
  assertEquals(vars.agentSlaSource, "default");
});

test("startFeature: the implement budget is echoed and persisted beside the global one (#1336)", async () => {
  const { vars, stores, result } = await startWithLabels(["bug"], null);
  const implement = { timeout: vars.implementAgentSlaTimeout, source: vars.implementAgentSlaSource };
  assertEquals(result.effective?.agentSla, { timeout: AGENT_SLA_TIMEOUT, source: "default" });
  assertEquals(result.effective?.implementAgentSla, implement);
  assertEquals(stores.run_agent_sla.rows[0].timeout, AGENT_SLA_TIMEOUT);
  assertEquals(stores.run_agent_sla.rows[0].implement_timeout, implement.timeout);
  assertEquals(stores.run_agent_sla.rows[0].implement_source, implement.source);
});

test("startFeature: an over-cap agentSlaTimeout is rejected before anything is written (#1160)", async () => {
  await assertRejects(() => startWithLabels([], "PT9H"), Error, "PT8H");
});

test("startFeature: a redispatch is rejected while the handed-off PR run is still in flight (#1316 review)", async () => {
  // Re-seeding clears `pr_key`, the association the PR's terminal release uses to free the hold the
  // feature run retains for it — so a redispatch from `converging` with a live PR must fail clearly.
  const stores = {
    feature_runs: { rows: [{ feature_key: "owner/repo#42", status: "converging", process_key: "PI-OLD", pr_key: "owner/repo#7" }], key: "feature_key" },
    pull_requests: { rows: [{ pr_key: "owner/repo#7", status: "waiting_review" }], key: "pr_key" },
  };
  let created = 0;
  const engine = { createInstance: () => { created++; return Promise.resolve({ processInstanceKey: "PI-NEW" }); } } as any;
  await assertRejects(() => startFeature(memData(stores as any), engine, PARSED, "main", true, false), Error, "still in flight");
  assertEquals(created, 0);
  assertEquals(stores.feature_runs.rows[0].pr_key, "owner/repo#7");
});

test("startFeature: a redispatch proceeds once the handed-off PR run has settled (#1316 review)", async () => {
  const stores = {
    feature_runs: { rows: [{ feature_key: "owner/repo#42", status: "converging", process_key: "PI-OLD", pr_key: "owner/repo#7" }], key: "feature_key" },
    pull_requests: { rows: [{ pr_key: "owner/repo#7", status: "merged" }], key: "pr_key" },
  };
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-NEW" }) } as any;
  const result = await startFeature(memData(stores as any), engine, PARSED, "main", true, false);
  assertEquals(result.outcome, "started");
});

test("startFeature: a redispatch frees the hold retained for its settled PR before clearing pr_key (#1364 review)", async () => {
  const stores = {
    feature_runs: { rows: [{ feature_key: "owner/repo#42", status: "converging", process_key: "PI-OLD", pr_key: "owner/repo#7" }], key: "feature_key" },
    pull_requests: { rows: [{ pr_key: "owner/repo#7", status: "merged" }], key: "pr_key" },
    repo_locks: { rows: [{ repo: "owner/repo", run_key: "owner/repo#42", state: "held" }], key: "run_key" },
  };
  const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-NEW" }), publishMessage: () => Promise.resolve() } as any;
  const result = await startFeature(memData(stores as any), engine, PARSED, "main", true, false);
  assertEquals(result.outcome, "started");
  assertEquals(stores.repo_locks.rows[0].state, "released");
});

test("startFeature: a redispatch is rejected when the settled PR's retained hold cannot be released (#1364 review)", async () => {
  const stores = {
    feature_runs: { rows: [{ feature_key: "owner/repo#42", status: "converging", process_key: "PI-OLD", pr_key: "owner/repo#7" }], key: "feature_key" },
    pull_requests: { rows: [{ pr_key: "owner/repo#7", status: "merged" }], key: "pr_key" },
    repo_locks: { rows: [{ repo: "owner/repo", run_key: "owner/repo#42", state: "held", sticky: true }], key: "run_key" },
  };
  let created = 0;
  const engine = { createInstance: () => { created++; return Promise.resolve({ processInstanceKey: "PI-NEW" }); }, publishMessage: () => Promise.resolve() } as any;
  await assertRejects(() => startFeature(memData(stores as any), engine, PARSED, "main", true, false), Error, "could not be released");
  assertEquals(created, 0);
  assertEquals(stores.feature_runs.rows[0].pr_key, "owner/repo#7", "the association survives so cleanup can still find the hold");
});

test("startFeature: a redispatch is rejected while the handoff has written pr_key but no PR run row exists yet (#1364 review)", async () => {
  const stores = {
    feature_runs: { rows: [{ feature_key: "owner/repo#42", status: "converging", process_key: "PI-OLD", pr_key: "owner/repo#7" }], key: "feature_key" },
    pull_requests: { rows: [] as any[], key: "pr_key" },
    repo_locks: { rows: [{ repo: "owner/repo", run_key: "owner/repo#42", state: "held" }], key: "run_key" },
  };
  let created = 0;
  const engine = { createInstance: () => { created++; return Promise.resolve({ processInstanceKey: "PI-NEW" }); }, publishMessage: () => Promise.resolve() } as any;
  await assertRejects(() => startFeature(memData(stores as any), engine, PARSED, "main", true, false), Error, "still being handed off");
  assertEquals(created, 0);
  assertEquals(stores.repo_locks.rows[0].state, "held", "the parent's cover survives the handoff window");
  assertEquals(stores.feature_runs.rows[0].pr_key, "owner/repo#7");
});

// Issue #810 §A: the intake path writes `running`/`process_key=null` BEFORE awaiting `createInstance`,
// and the already-active guard is null-blind by design (a keyless row is resubmittable). An interleaved
// concurrent `startFeature` for the SAME key therefore saw `process_key=null`, bypassed the guard and
// launched a DUPLICATE instance that orphaned the first. The launch is now serialized per feature key:
// the second caller re-reads AFTER the first's key is installed and short-circuits `already-active`.
test("startFeature: interleaved concurrent starts for one key launch exactly ONE instance (issue #810 §A)", async () => {
  for (const seedPrior of [false, true]) {
    const stores = { feature_runs: { rows: [] as any[], key: "feature_key" } };
    if (seedPrior) {
      // Restart-in-place branch: a settled prior run is re-seeded.
      stores.feature_runs.rows.push({ feature_key: PARSED.planKey, status: "merged", process_key: "PI-OLD", base_branch: "main" });
    }
    let created = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const engine = {
      createInstance: async () => {
        created += 1;
        const n = created;
        // Hold the FIRST launch inside the createInstance await — the TOCTOU window.
        if (n === 1) await gate;
        return { processInstanceKey: `PI-${n}` };
      },
    } as any;
    const first = startFeature(memData(stores), engine, PARSED, "main", false, false);
    // Let the first call reach the createInstance await (row written with process_key=null).
    for (let i = 0; i < 50 && created === 0; i++) await new Promise((r) => setTimeout(r, 1));
    const second = startFeature(memData(stores), engine, PARSED, "main", false, false);
    await new Promise((r) => setTimeout(r, 10));
    release();
    const [a, b] = await Promise.all([first, second]);
    assertEquals(created, 1, `seedPrior=${seedPrior}: exactly one instance launched`);
    assertEquals(a.outcome, "started");
    assertEquals(b.outcome, "already-active");
    assertEquals(b.processKey, "PI-1");
    assertEquals(stores.feature_runs.rows.length, 1);
    assertEquals(stores.feature_runs.rows[0].process_key, "PI-1");
  }
});

test("startFeature: an `opened` run WITHOUT the engine-completion marker is already-active, never relaunched (PR #1329 review)", async () => {
  for (const marker of [null, "2026-01-01T00:00:00.000Z"]) {
    const stores = { feature_runs: { rows: [{ feature_key: PARSED.planKey, status: "opened", process_key: "PI-LIVE", base_branch: "main", engine_completed_at: marker }] as any[], key: "feature_key" } };
    let created = 0;
    const engine = { createInstance: async () => { created += 1; return { processInstanceKey: "PI-NEW" }; } } as any;
    const r = await startFeature(memData(stores), engine, PARSED, "main", false, false);
    if (marker === null) {
      assertEquals(r.outcome, "already-active");
      assertEquals(r.processKey, "PI-LIVE");
      assertEquals(created, 0);
    } else {
      assertEquals(r.outcome, "started");
      assertEquals(created, 1);
    }
  }
});

test("recoverLostLaunch: adopts the ACTIVE launch when the engine reports a numeric scopeKey (#1413 review)", async () => {
  const launchedAt = "2020-01-01T00:00:00.000Z";
  const row = { feature_key: "o/r#1", status: "running", process_key: null as string | null, launched_at: launchedAt };
  const stores = { feature_runs: { rows: [row] as any[], key: "feature_key" } };
  const data: any = {
    ...memData(stores),
    source: () => ({ db: { run: (_sql: string, p: any[]) => { if (row.process_key == null && row.launched_at === p[2]) row.process_key = p[0]; } } }),
  };
  for (const [scopeKey, pik] of [[42, "42"], ["42", 42]] as const) {
    row.process_key = null;
    const engine = {
      searchVariables: async (q: any) =>
        q.name === "launchedAt"
          ? [{ name: "launchedAt", value: JSON.stringify(launchedAt), scopeKey, processInstanceKey: pik }]
          : [{ name: "featureKey", value: JSON.stringify("o/r#1"), scopeKey, processInstanceKey: pik }],
      searchProcessInstances: async () => [{ processInstanceKey: pik, state: "ACTIVE" }],
    } as any;
    assertEquals(await recoverLostLaunch(data, engine, "o/r#1", { ...row }), "42", `scopeKey ${typeof scopeKey} vs key ${typeof pik}`);
  }
});
