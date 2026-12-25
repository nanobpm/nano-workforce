// Read-model derivation test for the FEATURE-run delivery reconcile (fix: Feature history stuck at
// `converging`). A single-issue feature run hands its opened PR to the convergence loop and ENDS with
// `feature_runs.status = 'converging'`; the PR's live outcome then lives only on `pull_requests`
// (keyed by `pr_key`). `deriveFeatureDelivery` is the pure source of truth for the status transition
// + `delivery_label` that `pollFeatureDelivery` projects onto the row so the grid stops looking frozen.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { withTrackingViews } from "../test/trackingViews.ts";
import { deriveFeatureCompletion, deriveFeatureDelivery, failUnauthorizedFeatureEnrollment, foldCompletedFeatureRun } from "./feature.ts";
import { pollFeatureDelivery } from "./deliveryPasses.ts";

// Pin the GitHub transport to `token` with an EMPTY token so the edge (1) re-enroll tests — which now
// reach the real `submitPr` for a converging run whose PR row is missing (PR #809 review) — never shell
// out to `gh`/`fetch`: `fetchPrMeta` short-circuits to `null` (best-effort), keeping the tests hermetic.
const PRIOR_TRANSPORT = process.env["NANO_PR_GITHUB_TRANSPORT"];
const PRIOR_TOKEN = process.env["GITHUB_TOKEN"];
process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
process.env["GITHUB_TOKEN"] = "";
process.on("exit", () => {
  if (PRIOR_TRANSPORT === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
  else process.env["NANO_PR_GITHUB_TRANSPORT"] = PRIOR_TRANSPORT;
  if (PRIOR_TOKEN === undefined) delete process.env["GITHUB_TOKEN"];
  else process.env["GITHUB_TOKEN"] = PRIOR_TOKEN;
});

// An engine stub for the CONVERGING-reconcile tests (edge 1), which seed no `running` runs — the
// COMPLETED→terminal fold (edge 2, issue #808) therefore reads no instance. The completion-fold tests
// below pass their own state-returning stub. `createInstance` records the re-enroll (edge 1, PR #809)
// and returns a fresh instance key so `submitPr` completes; `searchProcessInstances` stays empty.
const STUB_ENGINE = {
  searchProcessInstances: async () => [] as any[],
  createInstance: async () => ({ processInstanceKey: "pi-reenroll" }),
} as any;

function memData(): { data: DataLayer; stores: Record<string, any[]> } {
  const stores: Record<string, any[]> = {};
  function tbl(name: string, pk = "id") {
    const rows = (stores[name] ??= [] as any[]);
    const match = (r: any, where: any) => Object.entries(where).every(([k, v]) => r[k] === v);
    return {
      async all() {
        return rows.slice();
      },
      async get(id: any) {
        return rows.find((r) => r[pk] === id);
      },
      async find(where: any = {}) {
        return rows.filter((r) => match(r, where));
      },
      async findOne(where: any = {}) {
        return rows.find((r) => match(r, where));
      },
      async insert(row: any) {
        rows.push({ ...row });
        return row[pk];
      },
      async update(id: any, patch: any) {
        const r = rows.find((row) => row[pk] === id);
        if (r) Object.assign(r, patch);
      },
      async delete(id: any) {
        for (let i = rows.length - 1; i >= 0; i--) if (rows[i][pk] === id) rows.splice(i, 1);
      },
    };
  }
  const data = { table: withTrackingViews((n: string, pk?: string) => tbl(n, pk)) } as any as DataLayer;
  // Minimal `open().exec()` for the guarded CAS folds (foldCompletedFeatureRun — the COMPLETED
  // running→terminal fold AND the mid-handoff opened→abandoned reconcile). It mutates the in-memory
  // `feature_runs` store exactly as the SQLite guard would, so the race/handoff tests exercise the real
  // CAS predicate (same feature_key + process_key + status = the observed transient, now a bound param).
  (data as any).open = () => ({
    async exec(sql: string, params: any[]) {
      if (/^INSERT INTO "repo_locks"/.test(sql)) return { changed: 1 }; // submitPr's lock admission (PR #1778 review)
      // The re-enrol edge (1) heals a partially-enrolled PR via `submitPr`, which — on an existing row —
      // atomically wipes that PR's durable adjudication memory (`resetAdjudications` →
      // `DELETE FROM "pr_adjudications" WHERE "pr_key" = ?`, issue #806). Model it against the in-memory
      // `pr_adjudications` store so the re-enrol path completes exactly as it does on SQLite.
      if (/DELETE FROM "pr_adjudications" WHERE "pr_key" = \?/.test(sql)) {
        const [pr_key] = params;
        const rows = stores.pr_adjudications ?? [];
        let changed = 0;
        for (let i = rows.length - 1; i >= 0; i--) {
          if (rows[i].pr_key === pr_key) {
            rows.splice(i, 1);
            changed++;
          }
        }
        return { changed };
      }
      // The unauthorized-enrollment fold (issue #1940): failUnauthorizedFeatureEnrollment.
      if (sql.startsWith(`UPDATE "feature_runs" SET "status" = 'failed', "delivery_label" = ?`)) {
        const [label, updated_at, feature_key, process_key, pr_key] = params;
        let changed = 0;
        for (const r of stores.feature_runs ?? []) {
          if (r.feature_key === feature_key && (r.process_key ?? null) === process_key && r.pr_key === pr_key && r.status === "converging") Object.assign(r, { status: "failed", delivery_label: label, updated_at }), changed++;
        }
        return { changed };
      }
      // The delivery-reconcile CAS (issue #1222 review): write only while the run is still the read
      // status AND, for a terminal `merged`, while the PR is still recorded landed (row or audit).
      if (/UPDATE "feature_runs" SET "status" = \?, "delivery_label" = \?, "updated_at" = \? WHERE "feature_key" = \? AND "status" = \?/.test(sql)) {
        const [status, label, updated_at, feature_key, expect_status, run_pr, run_proc, , pr_key, , snap_key, , , snap_status, snap_proc, snap_derived] =
          params;
        const livePr = (stores.pull_requests ?? []).find((p) => p.pr_key === pr_key);
        const pinned =
          snap_key == null ? livePr == null : livePr != null && livePr.status === snap_status && (livePr.process_key ?? null) === snap_proc &&
              (params.length < 16 || (livePr.merged_at != null ? "merged" : (livePr.derived_status ?? livePr.status)) === snap_derived);
        const landed =
          (stores.pull_requests ?? []).some((p) => p.pr_key === pr_key && (p.status === "merged" || p.merged_at != null)) ||
          (stores.merges ?? []).some((m) => m.pr_key === pr_key && m.outcome === "merged");
        let changed = 0;
        for (const r of stores.feature_runs ?? []) {
          if (
            r.feature_key === feature_key &&
            r.status === expect_status &&
            (r.pr_key ?? null) === run_pr &&
            (r.process_key ?? null) === run_proc &&
            pinned &&
            (status !== "merged" || landed)
          ) {
            Object.assign(r, { status, delivery_label: label, updated_at });
            changed++;
          }
        }
        return { changed };
      }
      // The engine-completion marker stamp (issue #810 §B): null-safe `process_key IS ?` incarnation pin.
      if (/UPDATE "feature_runs" SET "engine_completed_at" = \?/.test(sql)) {
        const [at, feature_key, process_key] = params;
        let changed = 0;
        for (const r of stores.feature_runs ?? []) {
          if (r.feature_key === feature_key && (r.process_key ?? null) === process_key && r.status === "opened" && r.engine_completed_at == null) {
            r.engine_completed_at = at;
            changed++;
          }
        }
        return { changed };
      }
      if (!/UPDATE "feature_runs" SET .* WHERE "feature_key" = \? AND "process_key" = \? AND "status" = \?/.test(sql)) {
        throw new Error(`memData mock: unhandled sql: ${sql}`);
      }
      const [status, label, updated_at, feature_key, process_key, expect_status] = params;
      const rows = stores.feature_runs ?? [];
      let changed = 0;
      for (const r of rows) {
        if (r.feature_key === feature_key && r.process_key === process_key && r.status === expect_status) {
          Object.assign(r, { status, delivery_label: label, updated_at });
          changed++;
        }
      }
      return { changed };
    },
    // submitPr's registerDependencies runs its DELETE+INSERTs through `tx` since the round-3
    // atomicity fix (issue #1007 review) — model it against the in-memory `pr_dependencies` store.
    async tx(fn: (q: { exec: (sql: string, params?: any[]) => Promise<{ changed: number }> }) => Promise<unknown>) {
      return fn({
        async exec(sql: string, params: any[] = []) {
          if (/^DELETE FROM "pr_dependencies" WHERE "pr_key" = \?$/.test(sql)) {
            const rows = stores.pr_dependencies ?? [];
            let changed = 0;
            for (let i = rows.length - 1; i >= 0; i--) {
              if (rows[i].pr_key === params[0]) {
                rows.splice(i, 1);
                changed++;
              }
            }
            return { changed };
          }
          if (/^INSERT INTO "pr_dependencies"/.test(sql)) {
            (stores.pr_dependencies ??= []).push({ pr_key: params[0], depends_on_key: params[1], created_at: params[2] });
            return { changed: 1 };
          }
          // submitPr fences lock reconciliation across a reopen (PR #1331); these fakes hold no lock rows.
          if (/^UPDATE "repo_locks" SET "rev"/.test(sql)) return { changed: 0 };
          throw new Error(`memData mock: unhandled tx sql: ${sql}`);
        },
      });
    },
  });
  return { data, stores };
}

test("deriveFeatureDelivery: merged PR advances the run to merged", () => {
  assertEquals(deriveFeatureDelivery("merged"), { status: "merged", label: "merged" });
});

test("deriveFeatureDelivery: converged (review-only, unmerged) PR advances to converged", () => {
  assertEquals(deriveFeatureDelivery("converged"), { status: "converged", label: "converged (not merged)" });
});

test("deriveFeatureDelivery: abandoned PR advances to abandoned", () => {
  assertEquals(deriveFeatureDelivery("abandoned"), { status: "abandoned", label: "PR abandoned" });
});

test("deriveFeatureDelivery: an in-flight PR keeps the run converging, surfacing the sub-state", () => {
  for (const s of ["converging", "waiting_review", "escalated"]) {
    assertEquals(deriveFeatureDelivery(s), { status: "converging", label: s }, `status ${s}`);
  }
});

test("deriveFeatureDelivery: a missing PR row keeps converging, never a false-positive terminal", () => {
  assertEquals(deriveFeatureDelivery(null), { status: "converging", label: "PR record missing" });
});

test("pollFeatureDelivery: a converging run whose PR merged is reconciled to merged", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#1", status: "converging", pr_key: "o/r#5", delivery_label: null },
  ];
  stores.pull_requests = [{ pr_key: "o/r#5", status: "merged" }];

  await pollFeatureDelivery(data, STUB_ENGINE);

  assertEquals(stores.feature_runs[0].status, "merged");
  assertEquals(stores.feature_runs[0].delivery_label, "merged");
});

test("#1222 review: a delivery pass with a stale merged preload never re-terminalizes a repaired run", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [{ feature_key: "o/r#9", status: "converging", pr_key: "o/r#19", delivery_label: null }];
  stores.pull_requests = [{ pr_key: "o/r#19", status: "merged" }];
  // The pass preloads `merged`, then a concurrent false-merge repair retracts the PR row before the
  // write: model it by retracting on the first feature_runs read after the preload.
  const table = data.table.bind(data);
  (data as any).table = (n: string, pk?: string) => {
    const t: any = table(n, pk);
    if (n !== "feature_runs") return t;
    return {
      ...t,
      async find(where: any) {
        const rows = await t.find(where);
        stores.pull_requests[0].status = "converging";
        return rows;
      },
    };
  };
  await pollFeatureDelivery(data, STUB_ENGINE);
  assertEquals(stores.feature_runs[0].status, "converging");
});

test("pollFeatureDelivery: a run with a still-in-flight PR stays converging with a live label", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#2", status: "converging", pr_key: "o/r#6", delivery_label: null },
  ];
  stores.pull_requests = [{ pr_key: "o/r#6", status: "waiting_review" }];

  await pollFeatureDelivery(data, STUB_ENGINE);

  assertEquals(stores.feature_runs[0].status, "converging");
  assertEquals(stores.feature_runs[0].delivery_label, "waiting_review");
});

test("pollFeatureDelivery: only touches converging runs with a pr_key", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#3", status: "opened", pr_key: null, delivery_label: null }, // not converging
    { feature_key: "o/r#4", status: "converging", pr_key: null, delivery_label: null }, // no PR to read
    { feature_key: "o/r#5", status: "blocked", pr_key: "o/r#9", delivery_label: null }, // terminal, not converging
  ];
  stores.pull_requests = [{ pr_key: "o/r#9", status: "merged" }];

  await pollFeatureDelivery(data, STUB_ENGINE);

  assertEquals(stores.feature_runs[0].status, "opened");
  assertEquals(stores.feature_runs[1].status, "converging");
  assertEquals(stores.feature_runs[1].delivery_label, null);
  assertEquals(stores.feature_runs[2].status, "blocked");
});

test("pollFeatureDelivery: a converging run whose PR row is MISSING is re-enrolled (idempotent) and stays converging, never a false terminal (PR #809)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#6", status: "converging", pr_key: "o/r#404", auto_merge: 0, delivery_label: null },
  ];
  stores.pull_requests = [];
  let created = 0;
  const engine = {
    searchProcessInstances: async () => [],
    createInstance: async () => {
      created++;
      return { processInstanceKey: "pi-404" };
    },
  } as any;

  await pollFeatureDelivery(data, engine);

  // `converge-feature` now writes `converging` BEFORE `submitPr`, so a crash in that gap leaves a
  // converging row with no enrolled PR. Edge (1) heals it by RE-ENROLLING via `submitPr` (which starts
  // a fresh convergence instance) rather than wedging it forever at "PR record missing".
  assertEquals(created, 1, "the missing-PR converging run is re-enrolled via submitPr");
  assertEquals(stores.pull_requests.length, 1, "submitPr registered the pull_requests row");
  assertEquals(stores.pull_requests[0].pr_key, "o/r#404");
  assertEquals(stores.feature_runs[0].status, "converging");
  assertEquals(stores.feature_runs[0].delivery_label, "PR record missing");
});

test("pollFeatureDelivery: { github: false } withholds the GitHub-reading re-enroll edge (issue #1183)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#6", status: "converging", pr_key: "o/r#404", auto_merge: 0, delivery_label: null },
  ];
  stores.pull_requests = [];
  let created = 0;
  const engine = {
    searchProcessInstances: async () => [],
    createInstance: async () => {
      created++;
      return { processInstanceKey: "pi-404" };
    },
  } as any;

  await pollFeatureDelivery(data, engine, { github: false });
  assertEquals(created, 0, "no submitPr (GitHub metadata read) while GitHub passes are deferred");
  assertEquals(stores.pull_requests.length, 0);
  assertEquals(stores.feature_runs[0].status, "converging");

  await pollFeatureDelivery(data, engine);
  assertEquals(created, 1, "the next GitHub-enabled pass re-enrolls");
});

test("pollFeatureDelivery: the re-enroll keeps the run's human approval gate (issue #826)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#7", status: "converging", pr_key: "o/r#407", auto_merge: 1, human_approval: 1, delivery_label: null },
  ];
  stores.pull_requests = [];
  let vars: Record<string, unknown> | undefined;
  const engine = {
    searchProcessInstances: async () => [],
    createInstance: async (req: { variables?: Record<string, unknown> }) => {
      vars = req.variables;
      return { processInstanceKey: "pi-407" };
    },
  } as any;

  await pollFeatureDelivery(data, engine);

  assertEquals(vars?.convergeOnly, false);
  // Issue #916: the healed enrollment also carries the canonical positive merge-intent variable.
  assertEquals(vars?.autoMerge, true);
  assertEquals(vars?.humanApproval, true, "a healed enrollment must not silently drop the approval gate");
});

test("pollFeatureDelivery: the re-enroll propagates the run's escalation-steward opt-in (issue #889 review)", async () => {
  const { data, stores } = memData();
  // An OPTED-IN converging run whose PR row is missing — the re-enroll must carry the run's
  // `auto_resolve_escalations` onto the fresh PR row/instance, not drop it to the `false` default.
  stores.feature_runs = [
    { feature_key: "o/r#9", status: "converging", pr_key: "o/r#409", auto_merge: 1, human_approval: 0, auto_resolve_escalations: 1, delivery_label: null },
  ];
  stores.pull_requests = [];
  let vars: Record<string, unknown> | undefined;
  const engine = {
    searchProcessInstances: async () => [],
    createInstance: async (req: { variables?: Record<string, unknown> }) => {
      vars = req.variables;
      return { processInstanceKey: "pi-409" };
    },
  } as any;

  await pollFeatureDelivery(data, engine);

  assertEquals(vars?.autoResolveEscalations, true, "a healed enrollment must not silently drop the steward opt-in");
  assertEquals(stores.pull_requests[0]?.auto_resolve_escalations, 1, "the PR row persists the opt-in");
});

test("pollFeatureDelivery: a converging run whose PR row is PARTIALLY enrolled (present, non-terminal, process_key NULL) is re-enrolled — a create-instance crash after the row insert does not wedge it (PR #809)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#40", status: "converging", pr_key: "o/r#405", auto_merge: 0, delivery_label: null },
  ];
  // `submitPr` inserts the PR row (`status='converging'`) BEFORE `engine.createInstance`, then writes
  // `process_key` only after it returns. A create-instance crash in that window leaves this shape:
  // a NON-terminal PR row with NO `process_key` and NO live instance (#704/#497 phantom). `prStatus`
  // is non-null ("converging"), so the missing-row check alone would skip it and it would wedge forever.
  stores.pull_requests = [{ pr_key: "o/r#405", status: "converging", process_key: null }];
  let created = 0;
  const engine = {
    searchProcessInstances: async () => [],
    createInstance: async () => {
      created++;
      return { processInstanceKey: "pi-405" };
    },
  } as any;

  await pollFeatureDelivery(data, engine);

  // Edge (1) recognises the partial enrollment and RE-ENROLLS via the idempotent `submitPr`, which now
  // treats a keyless non-terminal row as resubmittable — re-creating the instance and installing the key.
  assertEquals(created, 1, "the partially-enrolled converging run is re-enrolled via submitPr");
  assertEquals(stores.pull_requests.length, 1, "no duplicate pull_requests row is inserted");
  assertEquals(stores.pull_requests[0].process_key, "pi-405", "submitPr installed the missing process_key");
  assertEquals(stores.feature_runs[0].status, "converging");
});

test("pollFeatureDelivery: a converging run whose PR is FULLY enrolled (process_key present) is NOT re-enrolled — no redundant createInstance (PR #809)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#41", status: "converging", pr_key: "o/r#406", auto_merge: 0, delivery_label: null },
  ];
  stores.pull_requests = [{ pr_key: "o/r#406", status: "waiting_review", process_key: "pi-406" }];
  let created = 0;
  const engine = {
    searchProcessInstances: async () => [],
    createInstance: async () => {
      created++;
      return { processInstanceKey: "pi-x" };
    },
  } as any;

  await pollFeatureDelivery(data, engine);

  // A live PR (non-null `process_key`) is enrolled — edge (1) must project its status, never re-enroll.
  assertEquals(created, 0, "a fully-enrolled PR is never re-enrolled");
  assertEquals(stores.pull_requests[0].process_key, "pi-406");
  assertEquals(stores.feature_runs[0].status, "converging");
  assertEquals(stores.feature_runs[0].delivery_label, "waiting_review");
});

// ── Edge 2: COMPLETED → terminal fold for a normally-completing `running` run (issue #808) ─────────

test("deriveFeatureCompletion: a run that raised a PR folds to opened", () => {
  assertEquals(deriveFeatureCompletion({ pr_key: "o/r#5" }), { status: "opened", label: "PR raised" });
});

test("deriveFeatureCompletion: a run that raised no PR folds to skipped", () => {
  assertEquals(deriveFeatureCompletion({ pr_key: null }), { status: "skipped", label: "nothing to do" });
});

test("pollFeatureDelivery: a raise-only running run whose engine instance is COMPLETED folds to opened (issue #808)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#7", status: "running", process_key: "pi-7", pr_key: "o/r#5", converge: 0, delivery_label: null },
  ];
  stores.pull_requests = [];
  const engine = { searchProcessInstances: async () => [{ processInstanceKey: "pi-7", state: "COMPLETED" }] } as any;

  await pollFeatureDelivery(data, engine);

  // Red before the fix: it stays wedged at `running` in the Active bucket.
  assertEquals(stores.feature_runs[0].status, "opened");
  assertEquals(stores.feature_runs[0].delivery_label, "PR raised");
  // Issue #810 §B: the COMPLETED fold also persists the engine-completion marker (dismissable now).
  assertEquals(typeof stores.feature_runs[0].engine_completed_at, "string");
});

test("pollFeatureDelivery: a nothing-to-do running run whose instance is COMPLETED folds to skipped (issue #808)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#8", status: "running", process_key: "pi-8", pr_key: null, converge: 0, delivery_label: null },
  ];
  stores.pull_requests = [];
  const engine = { searchProcessInstances: async () => [{ processInstanceKey: "pi-8", state: "COMPLETED" }] } as any;

  await pollFeatureDelivery(data, engine);

  assertEquals(stores.feature_runs[0].status, "skipped");
  assertEquals(stores.feature_runs[0].delivery_label, "nothing to do");
});

test("pollFeatureDelivery: a running run whose instance is STILL ACTIVE is left untouched (idempotent)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#9", status: "running", process_key: "pi-9", pr_key: "o/r#5", converge: 0, delivery_label: null },
  ];
  stores.pull_requests = [];
  const engine = { searchProcessInstances: async () => [{ processInstanceKey: "pi-9", state: "ACTIVE" }] } as any;

  await pollFeatureDelivery(data, engine);

  assertEquals(stores.feature_runs[0].status, "running");
  assertEquals(stores.feature_runs[0].delivery_label, null);
});

test("pollFeatureDelivery: a running run TERMINATED out of band (derived abandoned) is left to onTerminated, never re-queried (issue #808)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#10", status: "running", process_key: "pi-10", pr_key: "o/r#5", converge: 0, delivery_label: null, derived_status: "abandoned" },
  ];
  stores.pull_requests = [];
  let queried = false;
  const engine = { searchProcessInstances: async () => { queried = true; return []; } } as any;

  await pollFeatureDelivery(data, engine);

  assertEquals(queried, false);
  assertEquals(stores.feature_runs[0].status, "running");
});

test("pollFeatureDelivery: never touches a CONVERGING run in the COMPLETED fold — that edge stays owned by the converging reconcile (issue #808)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#11", status: "converging", process_key: "pi-11", pr_key: "o/r#5", converge: 1, delivery_label: null },
  ];
  stores.pull_requests = [{ pr_key: "o/r#5", status: "waiting_review", process_key: "pi-pr5" }];
  let queried = false;
  const engine = { searchProcessInstances: async () => { queried = true; return [{ processInstanceKey: "pi-11", state: "COMPLETED" }]; } } as any;

  await pollFeatureDelivery(data, engine);

  // The COMPLETED fold is scoped to `running`, so it never reads the engine for a converging run;
  // the converging reconcile above keeps it converging while its PR is in flight.
  assertEquals(queried, false);
  assertEquals(stores.feature_runs[0].status, "converging");
  assertEquals(stores.feature_runs[0].delivery_label, "waiting_review");
});

test("pollFeatureDelivery: a re-seed race (new process_key) between the engine read and the write is a no-op — the guard never clobbers the fresh incarnation (issue #808)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#12", status: "running", process_key: "pi-12-old", pr_key: "o/r#5", converge: 0, delivery_label: null },
  ];
  stores.pull_requests = [];
  // The engine read reports the OLD instance COMPLETED, but `startFeature` re-seeds the SAME row to a
  // fresh `running` incarnation (new process_key) in the window before the write — modelled by mutating
  // the store from inside the awaited stub. A blind update-by-key would fold this live run to opened.
  const engine = {
    searchProcessInstances: async () => {
      const row = stores.feature_runs[0];
      row.process_key = "pi-12-new";
      row.pr_key = null;
      return [{ processInstanceKey: "pi-12-old", state: "COMPLETED" }];
    },
  } as any;

  await pollFeatureDelivery(data, engine);

  // The guarded CAS matched zero rows (process_key drifted), so the fresh incarnation is untouched.
  assertEquals(stores.feature_runs[0].status, "running");
  assertEquals(stores.feature_runs[0].process_key, "pi-12-new");
  assertEquals(stores.feature_runs[0].delivery_label, null);
});

test("foldCompletedFeatureRun: guarded CAS flips a matching running row and is a no-op on a process_key mismatch (issue #808)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#13", status: "running", process_key: "pi-13", pr_key: null, delivery_label: null },
  ];

  // Matching (feature_key + process_key + status='running') → flips.
  assertEquals(await foldCompletedFeatureRun(data, "o/r#13", "pi-13", "opened", "PR raised"), true);
  assertEquals(stores.feature_runs[0].status, "opened");
  assertEquals(stores.feature_runs[0].delivery_label, "PR raised");

  // A stale process_key (a re-seed already flipped the row back to running under a new key) → no-op.
  stores.feature_runs[0].status = "running";
  stores.feature_runs[0].process_key = "pi-13-new";
  assertEquals(await foldCompletedFeatureRun(data, "o/r#13", "pi-13", "skipped", "nothing to do"), false);
  assertEquals(stores.feature_runs[0].status, "running");
});

// ── Edge 3: MID-HANDOFF `opened` → abandoned when the instance died before convergence (PR #809) ────
//
// `record-feature` writes base `status="opened"` for a converge-REQUESTED run too, BEFORE `gw-converge`
// hands it to `converge-feature` (which flips it to `converging`). That transient `opened` + `converge=1`
// + `pr_key` window is NOT dismissable (featureReadModel excludes it), and no other edge / instanceTracking
// activeStatus scans it — so an instance TERMINATED mid-handoff would strand the row in Active forever.
// This edge owns that liveness.

test("pollFeatureDelivery: a mid-handoff opened run whose instance TERMINATED (gone) folds to abandoned (PR #809)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#20", status: "opened", process_key: "pi-20", pr_key: "o/r#5", converge: 1, delivery_label: null },
  ];
  stores.pull_requests = [];
  // The instance is gone (terminated + reaped) → searchProcessInstances returns no snapshot.
  const engine = { searchProcessInstances: async () => [] } as any;

  await pollFeatureDelivery(data, engine);

  // Red before the fix: it stays wedged at `opened` (non-dismissable, unowned) in the Active bucket.
  assertEquals(stores.feature_runs[0].status, "abandoned");
  assertEquals(stores.feature_runs[0].delivery_label, "handoff interrupted");
});

test("pollFeatureDelivery: a mid-handoff opened run whose instance read TERMINATED folds to abandoned (PR #809)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#21", status: "opened", process_key: "pi-21", pr_key: "o/r#5", converge: 1, delivery_label: null },
  ];
  stores.pull_requests = [];
  const engine = { searchProcessInstances: async () => [{ processInstanceKey: "pi-21", state: "TERMINATED" }] } as any;

  await pollFeatureDelivery(data, engine);

  assertEquals(stores.feature_runs[0].status, "abandoned");
  assertEquals(stores.feature_runs[0].delivery_label, "handoff interrupted");
});

test("pollFeatureDelivery: a mid-handoff opened run whose instance is STILL ACTIVE is left for converge-feature (PR #809)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#22", status: "opened", process_key: "pi-22", pr_key: "o/r#5", converge: 1, delivery_label: null },
  ];
  stores.pull_requests = [];
  const engine = { searchProcessInstances: async () => [{ processInstanceKey: "pi-22", state: "ACTIVE" }] } as any;

  await pollFeatureDelivery(data, engine);

  assertEquals(stores.feature_runs[0].status, "opened");
  assertEquals(stores.feature_runs[0].delivery_label, null);
});

// Issue #810 §B: `record-feature` writes `opened` BEFORE the instance runs its gateways to End, so a
// raise-only / keyless `opened` row is briefly backed by a still-ACTIVE instance. The handoff edge (3)
// never folds such a row, but the engine-completion edge (4) stamps `engine_completed_at` — the marker
// the read model gates dismissability on — only once the instance is observed settled.
for (const [name, shape] of [
  ["raise-only (converge=0)", { pr_key: "o/r#5", converge: 0 }],
  ["keyless (pr_key null)", { pr_key: null, converge: 1 }],
] as const) {
  test(`RED/GREEN pollFeatureDelivery: a ${name} opened run is NOT marked engine-completed while its instance is ACTIVE (issue #810 §B)`, async () => {
    const { data, stores } = memData();
    stores.feature_runs = [{ feature_key: "o/r#23", status: "opened", process_key: "pi-23", ...shape, delivery_label: null }];
    stores.pull_requests = [];
    const engine = { searchProcessInstances: async () => [{ processInstanceKey: "pi-23", state: "ACTIVE" }] } as any;
    await pollFeatureDelivery(data, engine);
    assertEquals(stores.feature_runs[0].status, "opened", "never folded by the handoff edge");
    assertEquals(stores.feature_runs[0].engine_completed_at ?? null, null, "still live — not dismissable yet");
  });
  test(`pollFeatureDelivery: a ${name} opened run is marked engine-completed once its instance settled (issue #810 §B)`, async () => {
    for (const snap of [[], [{ processInstanceKey: "pi-23", state: "COMPLETED" }]]) {
      const { data, stores } = memData();
      stores.feature_runs = [{ feature_key: "o/r#23", status: "opened", process_key: "pi-23", ...shape, delivery_label: null }];
      stores.pull_requests = [];
      const engine = { searchProcessInstances: async () => snap } as any;
      await pollFeatureDelivery(data, engine);
      assertEquals(stores.feature_runs[0].status, "opened", "the delivery outcome is unchanged");
      assertEquals(typeof stores.feature_runs[0].engine_completed_at, "string", "the marker is stamped");
    }
  });
}

test("pollFeatureDelivery: an opened run with an UNKNOWN instance state is spared (no marker), and a keyless-process row is stamped (issue #810 §B)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#1", status: "opened", process_key: "pi-1", pr_key: "o/r#5", converge: 0 },
    { feature_key: "o/r#2", status: "opened", process_key: null, pr_key: "o/r#6", converge: 0 },
  ];
  stores.pull_requests = [];
  const engine = { searchProcessInstances: async () => [{ processInstanceKey: "pi-1", state: "" }] } as any;
  await pollFeatureDelivery(data, engine);
  assertEquals(stores.feature_runs[0].engine_completed_at ?? null, null);
  assertEquals(typeof stores.feature_runs[1].engine_completed_at, "string");
});

test("pollFeatureDelivery: a mid-handoff opened run already folded abandoned out of band is not re-queried (PR #809)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#25", status: "opened", process_key: "pi-25", pr_key: "o/r#5", converge: 1, delivery_label: null, derived_status: "abandoned" },
  ];
  stores.pull_requests = [];
  let queried = false;
  const engine = { searchProcessInstances: async () => { queried = true; return []; } } as any;

  await pollFeatureDelivery(data, engine);

  assertEquals(queried, false);
  assertEquals(stores.feature_runs[0].status, "opened");
});

test("pollFeatureDelivery: a mid-handoff opened run whose instance read a KNOWN terminal (COMPLETED) folds to abandoned (PR #809 review, thread 3)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#26", status: "opened", process_key: "pi-26", pr_key: "o/r#5", converge: 1, delivery_label: null },
  ];
  stores.pull_requests = [];
  // COMPLETED is a KNOWN terminal (ENGINE_TERMINAL_STATES) — a positive "the instance is gone", so a
  // still-`opened` mid-handoff row is a genuinely interrupted handoff and folds to abandoned.
  const engine = { searchProcessInstances: async () => [{ processInstanceKey: "pi-26", state: "COMPLETED" }] } as any;

  await pollFeatureDelivery(data, engine);

  assertEquals(stores.feature_runs[0].status, "abandoned");
  assertEquals(stores.feature_runs[0].delivery_label, "handoff interrupted");
});

test("RED/GREEN pollFeatureDelivery: a mid-handoff opened run whose PR row EXISTS (enrolled) folds to converging, NEVER abandoned, even when the instance TERMINATED (PR #809 review / escalation 162)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#30", status: "opened", process_key: "pi-30", pr_key: "o/r#5", converge: 1, delivery_label: null },
  ];
  // `converge-feature` already enrolled the PR (a `pull_requests` row EXISTS), then the FEATURE instance
  // terminated mid-handoff before flipping the row to `converging`. The PR is a live/settled SEPARATE
  // process — the handoff was NOT interrupted.
  stores.pull_requests = [{ pr_key: "o/r#5", status: "converging" }];
  // Instance gone AND read as a KNOWN terminal — either signal would drive the OLD instance-only edge to
  // `abandoned`. The PR-first rule must override both.
  const engine = { searchProcessInstances: async () => [{ processInstanceKey: "pi-30", state: "TERMINATED" }] } as any;

  await pollFeatureDelivery(data, engine);

  // Red before the fix (instance-only edge): folds an ENROLLED, live PR to `abandoned`, losing its outcome.
  assertEquals(stores.feature_runs[0].status, "converging", "an enrolled PR is projected, never abandoned");
  assertEquals(stores.feature_runs[0].delivery_label, "converging");
});

test("pollFeatureDelivery: a mid-handoff opened run whose enrolled PR already MERGED projects the terminal outcome (merged), not abandoned (PR #809 review / escalation 162)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#31", status: "opened", process_key: "pi-31", pr_key: "o/r#5", converge: 1, delivery_label: null },
  ];
  stores.pull_requests = [{ pr_key: "o/r#5", status: "merged" }];
  let queried = false;
  // The PR row settles the liveness question — the handoff edge must not even probe the engine.
  const engine = { searchProcessInstances: async () => { queried = true; return []; } } as any;

  await pollFeatureDelivery(data, engine);

  assertEquals(queried, false, "an existing PR row is authoritative — no engine probe needed");
  assertEquals(stores.feature_runs[0].status, "merged");
  assertEquals(stores.feature_runs[0].delivery_label, "merged");
});

test("RED/GREEN pollFeatureDelivery: a mid-handoff opened run whose instance snapshot carries an EMPTY/UNKNOWN state is SPARED, never folded (PR #809 review, thread 3)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [
    { feature_key: "o/r#28", status: "opened", process_key: "pi-28", pr_key: "o/r#5", converge: 1, delivery_label: null },
    { feature_key: "o/r#29", status: "opened", process_key: "pi-29", pr_key: "o/r#5", converge: 1, delivery_label: null },
  ];
  stores.pull_requests = [];
  // The engine ANSWERED (the instance is present) but with an empty / newly-introduced state we cannot
  // interpret — a partial read, NOT a confirmed death. The reconcile-probe tri-state spares such a row;
  // folding it to `abandoned` would kill a possibly still-live handoff off a wire shape we misread.
  const engine = {
    searchProcessInstances: async ({ processInstanceKeys }: any) => {
      const key = String(processInstanceKeys[0]);
      return [{ processInstanceKey: key, state: key === "pi-28" ? "" : "SUSPENDED_NOVEL_STATE" }];
    },
  } as any;

  await pollFeatureDelivery(data, engine);

  // Red before the fix (`state !== "ACTIVE"` folded everything non-ACTIVE): both rows would go abandoned.
  assertEquals(stores.feature_runs[0].status, "opened", "an empty engine state spares the row");
  assertEquals(stores.feature_runs[0].delivery_label, null);
  assertEquals(stores.feature_runs[1].status, "opened", "an unrecognised engine state spares the row");
  assertEquals(stores.feature_runs[1].delivery_label, null);
});

test("RED/GREEN pollFeatureDelivery: a running run edge (2) folds to `opened` in a pass is NOT re-folded to abandoned by the handoff edge in the SAME pass (PR #809 review, thread 1)", async () => {
  const { data, stores } = memData();
  // A `running` run carrying converge=1 + pr_key whose instance COMPLETED: edge (2) folds it running→
  // `opened` (PR raised). Edge (3) then re-reads the DB, sees that just-folded `opened`+converge=1+pr_key
  // row with a non-ACTIVE (COMPLETED) instance, and — without the same-pass exclusion — would clobber
  // edge (2)'s legitimate terminal to `abandoned`.
  stores.feature_runs = [
    { feature_key: "o/r#27", status: "running", process_key: "pi-27", pr_key: "o/r#5", converge: 1, delivery_label: null },
  ];
  stores.pull_requests = [];
  const engine = { searchProcessInstances: async () => [{ processInstanceKey: "pi-27", state: "COMPLETED" }] } as any;

  await pollFeatureDelivery(data, engine);

  assertEquals(stores.feature_runs[0].status, "opened", "edge (2)'s terminal outcome stands — the same-pass handoff edge leaves it alone");
  assertEquals(stores.feature_runs[0].delivery_label, "PR raised");
});

test("deriveFeatureDelivery: a closed or failed PR is a terminal (abandoned) outcome, never converging", () => {
  assertEquals(deriveFeatureDelivery("closed"), { status: "abandoned", label: "PR closed" });
  assertEquals(deriveFeatureDelivery("failed"), { status: "abandoned", label: "PR failed" });
});

test("pollFeatureDelivery: a partial re-enroll keeps the PR row's persisted maxRounds (issue #1088)", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [{ feature_key: "o/r#41", status: "converging", pr_key: "o/r#441", auto_merge: 1, delivery_label: null }];
  stores.pull_requests = [{ pr_key: "o/r#441", status: "converging", process_key: null, max_rounds: 3 }];
  let vars: Record<string, unknown> | undefined;
  const engine = {
    searchProcessInstances: async () => [],
    createInstance: async (req: { variables?: Record<string, unknown> }) => {
      vars = req.variables;
      return { processInstanceKey: "pi-441" };
    },
  } as any;

  await pollFeatureDelivery(data, engine);

  assertEquals(vars?.maxRounds, 3, "the re-enrolled loop must not reset a custom budget to the default");
  assertEquals(stores.pull_requests[0].max_rounds, 3);
});

test("#1222 review: an old PR's merge never terminalizes a replacement run startFeature re-seeded mid-pass", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [{ feature_key: "o/r#9", status: "converging", pr_key: "o/r#19", process_key: "p1", delivery_label: null }];
  stores.pull_requests = [
    { pr_key: "o/r#19", status: "merged" },
    { pr_key: "o/r#20", status: "converging" },
  ];
  const table = data.table.bind(data);
  (data as any).table = (n: string, pk?: string) => {
    const t: any = table(n, pk);
    if (n !== "feature_runs") return t;
    return {
      ...t,
      async find(where: any) {
        const rows = (await t.find(where)).map((r: any) => ({ ...r }));
        // A replacement incarnation (new PR + process) lands, still `converging`, before the write.
        Object.assign(stores.feature_runs[0], { pr_key: "o/r#20", process_key: "p2" });
        return rows;
      },
    };
  };
  await pollFeatureDelivery(data, STUB_ENGINE);
  assertEquals(stores.feature_runs[0].status, "converging");
});

test("#1222 review: a stale abandoned verdict never detaches a feature whose PR submitPr reopened mid-pass", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [{ feature_key: "o/r#9", status: "converging", pr_key: "o/r#19", process_key: "p1", delivery_label: null }];
  stores.pull_requests = [{ pr_key: "o/r#19", status: "abandoned", process_key: "old" }];
  const table = data.table.bind(data);
  (data as any).table = (n: string, pk?: string) => {
    const t: any = table(n, pk);
    if (n !== "feature_runs") return t;
    return {
      ...t,
      async find(where: any) {
        const rows = await t.find(where);
        // The PR was preloaded `abandoned`; a concurrent submitPr reopens it with a fresh loop.
        Object.assign(stores.pull_requests[0], { status: "converging", process_key: "new" });
        return rows;
      },
    };
  };
  await pollFeatureDelivery(data, STUB_ENGINE);
  assertEquals(stores.feature_runs[0].status, "converging");
});

test("#1222 review: a stale abandoned verdict never overwrites a PR whose merge was confirmed mid-pass", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [{ feature_key: "o/r#9", status: "converging", pr_key: "o/r#19", process_key: "p1", delivery_label: null }];
  // Base row unchanged by the merge audit; only the derived VIEW flips abandoned -> merged.
  stores.pull_requests = [{ pr_key: "o/r#19", status: "converging", process_key: "loop", derived_status: "abandoned" }];
  const table = data.table.bind(data);
  (data as any).table = (n: string, pk?: string) => {
    const t: any = table(n, pk);
    if (n !== "feature_runs") return t;
    return {
      ...t,
      async find(where: any) {
        const rows = await t.find(where);
        stores.pull_requests[0].merged_at = "2026-12-14T00:00:00Z";
        return rows;
      },
    };
  };
  await pollFeatureDelivery(data, STUB_ENGINE);
  assertEquals(stores.feature_runs[0].status, "converging");
});

test("#1222 review: the opened handoff never writes a stale merged verdict over a PR repaired mid-pass", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [{ feature_key: "o/r#30", status: "opened", process_key: "pi-30", pr_key: "o/r#31", converge: 1, delivery_label: null }];
  stores.pull_requests = [{ pr_key: "o/r#31", status: "merged", process_key: "loop" }];
  const table = data.table.bind(data);
  (data as any).table = (n: string, pk?: string) => {
    const t: any = table(n, pk);
    if (!n.startsWith("feature_runs")) return t;
    return {
      ...t,
      async find(where: any) {
        const rows = await t.find(where);
        // Preloaded `merged`; a concurrent false-merge repair retracts the PR before the handoff write.
        if (where?.status === "opened") stores.pull_requests[0].status = "converging";
        return rows;
      },
    };
  };
  await pollFeatureDelivery(data, STUB_ENGINE);
  assertEquals(stores.feature_runs[0].status, "opened");
});

test("#1222 review: the opened handoff still folds onto an unchanged PR snapshot", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [{ feature_key: "o/r#32", status: "opened", process_key: "pi-32", pr_key: "o/r#33", converge: 1, delivery_label: null }];
  stores.pull_requests = [{ pr_key: "o/r#33", status: "merged", process_key: "loop" }];
  await pollFeatureDelivery(data, STUB_ENGINE);
  assertEquals(stores.feature_runs[0].status, "merged");
});

test("issue #1189 review: a poller-first FIRST enrollment carries the feature's recorded submitter onto the PR loop", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [{ feature_key: "o/r#11", status: "converging", pr_key: "o/r#411", auto_merge: 0, delivery_label: null }];
  stores.pull_requests = [];
  const queried: unknown[][] = [];
  const owned = Object.assign(Object.create(data), {
    source: () => ({
      db: {
        all: (sql: string, params: unknown[]) => {
          if (!sql.includes("FROM run_submitters")) return [];
          queried.push(params);
          return params[0] === "feature" && params[1] === "o/r#11" ? [{ submitted_by: "alice", caller_kind: "user", process_key: null, authorized_repos: '["o/r"]' }] : [];
        },
        run: () => ({ changes: 1 }),
      },
    }),
  });
  let vars: Record<string, unknown> | undefined;
  const engine = {
    searchProcessInstances: async () => [],
    createInstance: async (req: { variables?: Record<string, unknown> }) => {
      vars = req.variables;
      return { processInstanceKey: "pi-411" };
    },
  } as any;

  await pollFeatureDelivery(owned, engine);

  assertEquals(vars?.escalationAssignee, "alice", "the PR loop is assigned to the feature's submitter, not started unowned");
  assertEquals(queried.some((p) => p[0] === "feature"), true);
});

test("issue #1940: a user-submitted feature never enrolls a PR outside the repository it was authorized for", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [{ feature_key: "o/r#12", status: "converging", pr_key: "evil/x#412", auto_merge: 0, delivery_label: null }];
  stores.pull_requests = [];
  const owned = Object.assign(Object.create(data), {
    source: () => ({
      db: {
        all: (sql: string, params: unknown[]) =>
          sql.includes("FROM run_submitters") && params[0] === "feature" && params[1] === "o/r#12"
            ? [{ submitted_by: "alice", caller_kind: "user", process_key: null, authorized_repos: '["o/r"]' }]
            : [],
        run: () => ({ changes: 1 }),
      },
    }),
  });
  let created = false;
  const engine = {
    searchProcessInstances: async () => [],
    createInstance: async () => {
      created = true;
      return { processInstanceKey: "pi-412" };
    },
  } as any;

  await pollFeatureDelivery(owned, engine);

  assertEquals(created, false, "no convergence loop is started for a PR in an unauthorized repository");
  // The refusal is permanent: the run is failed, not left `converging` for the poller to retry forever.
  assertEquals(stores.feature_runs[0].status, "failed");
  assertEquals(/outside the repositories/.test(stores.feature_runs[0].delivery_label), true);
});

test("issue #1940 review: a partial-PR repair is bounded by the originating feature's repository scope", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [{ feature_key: "o/r#13", status: "converging", pr_key: "evil/x#413", auto_merge: 0, delivery_label: null }];
  // An ownerless, keyless PR row already exists: the repair path passes no feature ownership to submitPr.
  stores.pull_requests = [{ pr_key: "evil/x#413", status: "open", derived_status: "open", process_key: null }];
  const owned = Object.assign(Object.create(data), {
    source: () => ({
      db: {
        all: (sql: string, params: unknown[]) =>
          sql.includes("FROM run_submitters") && params[0] === "feature" && params[1] === "o/r#13"
            ? [{ submitted_by: "alice", caller_kind: "user", process_key: null, authorized_repos: '["o/r"]' }]
            : [],
        run: () => ({ changes: 1 }),
      },
    }),
  });
  let created = false;
  const engine = {
    searchProcessInstances: async () => [],
    createInstance: async () => {
      created = true;
      return { processInstanceKey: "pi-413" };
    },
  } as any;

  await pollFeatureDelivery(owned, engine);

  assertEquals(created, false, "the repair never starts a loop for a PR outside the feature's scope");
  assertEquals(stores.feature_runs[0].status, "failed");
});

test("issue #1940 review: a delayed refusal for run A never fails replacement run B on the same PR", async () => {
  const { data, stores } = memData();
  stores.feature_runs = [{ feature_key: "o/r#14", process_key: "B", status: "converging", pr_key: "o/r#414", auto_merge: 0, delivery_label: null }];
  assertEquals(await failUnauthorizedFeatureEnrollment(data, "o/r#14", "A", "o/r#414", "refused"), false);
  assertEquals(stores.feature_runs[0].status, "converging");
  assertEquals(await failUnauthorizedFeatureEnrollment(data, "o/r#14", "B", "o/r#414", "refused"), true);
  assertEquals(stores.feature_runs[0].status, "failed");
});
