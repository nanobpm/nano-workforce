// Shared in-memory fakes for the poller-pass tests split out of app/service.test.ts (issue #1473).

import { policySqlite } from "./policySqlite.ts";
import { withTrackingViews } from "./trackingViews.ts";


/** The identity half of an adoption result (issue #1125 added `processKey`/`adoption` alongside). */
export function adoptHead(r: any) {
  return { prKey: r.prKey, alreadyRunning: r.alreadyRunning };
}

export function memTable(rows: any[], key: string) {
  return {
    get: (k: any) => Promise.resolve(rows.find((r) => r[key] === k) ?? null),
    all: () => Promise.resolve([...rows]),
    find: (q: any) =>
      Promise.resolve(rows.filter((r) => Object.entries(q).every(([f, v]) => r[f] === v))),
    findOne: (q: any) =>
      Promise.resolve(rows.find((r) => Object.entries(q).every(([f, v]) => r[f] === v)) ?? null),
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

// Emulates the `data.open().exec` raw-SQL path submitPr uses to atomically reset a PR's adjudication
// memory (`resetAdjudications` → `DELETE FROM "pr_adjudications" WHERE "pr_key" = ?`, Copilot review of
// #806). The bulk-DELETE SQL itself is validated against real SQLite in app/adjudications.test.ts; here
// it need only mutate the in-memory `pr_adjudications` store so submitPr's reset is observable. Pushes
// an optional ordering token so the fence-ordering test can assert the reset runs AFTER `process_key`.
export function memOpen(stores: Record<string, { rows: any[]; key: string }>, ops?: string[]) {
  return {
    // `landedRevision` (issue #1222) snapshots a PR's landed state via raw SELECTs; serve them from the
    // in-memory stores by table + pr_key (the snapshot is only compared for equality).
    query: async (sql: string, params: any[] = []) => {
      const table = /FROM "(\w+)"/.exec(sql)?.[1];
      if (table === undefined) throw new Error(`unexpected query sql: ${sql}`);
      return (stores[table]?.rows ?? []).filter((r) => r.pr_key === params[0]);
    },
    // The repo-lock rebind (issue #1319) is validated against real SQLite in app/repoLockReconciler.test.ts;
    // its `repo_locks` statements are no-ops here (also in the `tx` channels below).
    exec: async (sql: string, params: any[] = []) => {
      if (/"repo_locks"/.test(sql)) return { changed: 0 };
      // The close-intent history (issue #1782: the terminal-claim tombstone) is tested on real SQLite in
      // app/closeIntent*.test.ts; here it is a no-op write.
      if (/^INSERT OR IGNORE INTO "pr_close_attempts"/.test(sql)) return { changed: 1 };
      if (/^UPDATE "pr_close_attempts" SET "requested_at" = \?/.test(sql)) return { changed: 1 };
      // consumeReview's conditional cursor advance (params: id, ts, key, id, owner, since, status).
      if (/^UPDATE pull_requests SET last_review_id = \?/.test(sql)) {
        const r = stores.pull_requests?.rows.find((x) => x.pr_key === params[2]);
        const ok = r !== undefined && (r.last_review_id ?? 0) < Number(params[3]) && (r.process_key ?? null) === params[4] && (r.waiting_since ?? null) === params[5] && r.status === params[6];
        if (ok) Object.assign(r, { last_review_id: params[0], updated_at: params[1], status: r.status === "waiting_review" ? "converging" : r.status });
        return { changed: ok ? 1 : 0 };
      }
      if (/DELETE FROM "pr_adjudications" WHERE "pr_key" = \?/.test(sql)) {
        ops?.push("adjudication-delete");
        const store = stores.pr_adjudications;
        let changed = 0;
        if (store) {
          for (let i = store.rows.length - 1; i >= 0; i--) {
            if (store.rows[i].pr_key === params[0]) {
              store.rows.splice(i, 1);
              changed++;
            }
          }
        }
        return { changed };
      }
      if (/^UPDATE "feature_runs" SET "active_worker" = \?, "lease_until" = \?, "updated_at" = \? WHERE "feature_key" = \? AND "process_key" IS \? AND "status" = \?$/.test(sql)) {
        let changed = 0;
        for (const r of stores.feature_runs?.rows ?? []) {
          if (r.feature_key === params[3] && (r.process_key ?? null) === params[4] && r.status === params[5]) {
            Object.assign(r, { active_worker: params[0], lease_until: params[1], updated_at: params[2] });
            changed++;
          }
        }
        return { changed };
      }
      if (/^UPDATE "pull_requests" SET "merge_human_approval" = 1, "human_approval_submitted" = 1 WHERE "pr_key" = \? AND "process_key" = \? AND "converged_at" IS NULL$/.test(sql)) {
        let changed = 0;
        for (const r of stores.pull_requests?.rows ?? []) {
          if (r.pr_key === params[0] && r.process_key === params[1] && r.converged_at == null) {
            r.merge_human_approval = 1;
            r.human_approval_submitted = 1;
            changed++;
          }
        }
        return { changed };
      }
      // Legacy merge-intent hydration (issue #1125): a NULL `merge_requested` row adopted by submitPr is
      // hydrated from the engine's merge-policy vars, compare-and-set on the same owner.
      if (/^UPDATE "pull_requests" SET "merge_requested" = \?, "merge_human_approval" = COALESCE\("merge_human_approval", \?\) WHERE "pr_key" = \? AND "process_key" = \? AND "merge_requested" IS NULL$/.test(sql)) {
        let changed = 0;
        for (const r of stores.pull_requests?.rows ?? []) {
          if (r.pr_key === params[2] && r.process_key === params[3] && r.merge_requested == null) {
            r.merge_requested = params[0];
            r.merge_human_approval = r.merge_human_approval ?? params[1];
            changed++;
          }
        }
        return { changed };
      }
      // Adoption merge-policy narrowing (issue #1007 review, F2): a review-only caller adopting a live
      // auto-merging loop stamps merge_requested = 0 (compare-and-set on the same owner, pre-finalize).
      if (/^UPDATE "pull_requests" SET "merge_requested" = 0 WHERE "pr_key" = \? AND "process_key" = \? AND "converged_at" IS NULL$/.test(sql)) {
        let changed = 0;
        for (const r of stores.pull_requests?.rows ?? []) {
          if (r.pr_key === params[0] && r.process_key === params[1] && r.converged_at == null) {
            r.merge_requested = 0;
            changed++;
          }
        }
        return { changed };
      }
      // Merge-stage intent withdraw/restore (issue #1140): compare-and-set on the CURRENT owner.
      if (/^UPDATE "pull_requests" SET "merge_requested" = \? WHERE "pr_key" = \? AND "process_key" IS \? AND "converged_at" IS NOT NULL$/.test(sql)) {
        let changed = 0;
        for (const r of stores.pull_requests?.rows ?? []) {
          if (r.pr_key === params[1] && (r.process_key ?? null) === params[2] && r.converged_at != null) {
            r.merge_requested = params[0];
            changed++;
          }
        }
        return { changed };
      }
      if (/^UPDATE merges SET outcome = \? WHERE pr_key = \? AND outcome = 'merged'$/.test(sql)) {
        let changed = 0;
        for (const r of stores.merges?.rows ?? []) {
          if (r.pr_key === params[1] && r.outcome === "merged") {
            r.outcome = params[0];
            changed++;
          }
        }
        return { changed };
      }
      if (/^DELETE FROM unmanaged_prs WHERE lower\(pr_key\) IN \(\?(, \?)*\)$/.test(sql)) {
        const store = stores.unmanaged_prs;
        const before = store?.rows.length ?? 0;
        const drop = new Set(params.map((p: unknown) => String(p).toLowerCase()));
        if (store) store.rows = store.rows.filter((r) => !drop.has(String(r.pr_key).toLowerCase()));
        return { changed: before - (store?.rows.length ?? 0) };
      }
      // Repo-lock writes (issue #1316): abandonClosedPr / startMerge release or rebind the PR run's
      // lock; this double carries no repo_locks rows, so they are no-ops.
      if (/"repo_locks"/.test(sql)) return { changed: 0 };
      throw new Error(`unexpected exec sql: ${sql}`);
    },
    // Dependency replacement runs in one transaction (issue #1007 review, round 3) so a
    // `pollMerges` read can never observe the transient empty set. The double applies the same
    // DELETE+INSERTs against the in-memory store, in order.
    tx: async (fn: (q: { query: () => Promise<any[]>; exec: (sql: string, params?: any[]) => Promise<{ changed: number }> }) => Promise<unknown>) => {
      const q = {
        // Cycle reconciliation (#1134) reads the edge set back.
        query: async () => stores.pr_dependencies?.rows ?? [],
        exec: async (sql: string, params: any[] = []) => {
          if (/^DELETE FROM "pr_dependencies" WHERE "pr_key" = \?$/.test(sql)) {
            const store = stores.pr_dependencies;
            let changed = 0;
            if (store) {
              for (let i = store.rows.length - 1; i >= 0; i--) {
                if (store.rows[i].pr_key === params[0]) {
                  store.rows.splice(i, 1);
                  changed++;
                }
              }
            }
            return { changed };
          }
          if (/^INSERT INTO "pr_dependencies" \("pr_key", "depends_on_key", "created_at", "source"\) VALUES \(\?, \?, \?, NULL\)$/.test(sql)) {
            stores.pr_dependencies?.rows.push({ pr_key: params[0], depends_on_key: params[1], created_at: params[2] });
            return { changed: 1 };
          }
          // Adoption's additive union (issue #1007 review, round 6): upsert (explicit wins), never delete.
          if (/^INSERT INTO "pr_dependencies" \("pr_key", "depends_on_key", "created_at", "source"\) VALUES \(\?, \?, \?, NULL\)\s+ON CONFLICT .* DO UPDATE SET "source" = NULL$/s.test(sql)) {
            const rows = (stores.pr_dependencies ??= { rows: [], key: "id" }).rows;
            if (rows.some((r) => r.pr_key === params[0] && r.depends_on_key === params[1])) return { changed: 0 };
            rows.push({ pr_key: params[0], depends_on_key: params[1], created_at: params[2] });
            return { changed: 1 };
          }
          if (/"repo_locks"/.test(sql)) return { changed: 0 };
          throw new Error(`unexpected tx exec sql: ${sql}`);
        },
      };
      return rollbackOnThrow(stores, () => fn(q));
    },
  };
}

/** Run `fn` as a transaction over the in-memory stores: a throw UNDOES every write it made (PR #1809
 *  review), as a real SQLite rollback would — so a test never observes a failed tx's partial writes. */
export async function rollbackOnThrow<T>(stores: Record<string, { rows: any[]; key: string }>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.entries(stores).map(([, s]) => [s.rows, structuredClone(s.rows)] as const);
  try {
    return await fn();
  } catch (err) {
    for (const [rows, copy] of saved) {
      rows.length = 0;
      rows.push(...copy);
    }
    throw err;
  }
}

export function withGithubOff(run: () => Promise<void>): Promise<void> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token"; // no token below -> fetchPrMeta returns null
  delete process.env["GITHUB_TOKEN"];
  return run().finally(() => {
    if (prevMode !== undefined) process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    else delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    if (prevTok !== undefined) process.env["GITHUB_TOKEN"] = prevTok;
  });
}

export function reviewPagesFetch(pages: Record<string, unknown>[][], requests: string[]) {
  return (url: string | URL | Request): Promise<Response> => {
    const u = new URL(String(url));
    if (!u.pathname.endsWith("/reviews")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({ head: { ref: null, sha: "SHA_CURRENT" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    requests.push(u.toString());
    const page = Number(u.searchParams.get("page") ?? "1");
    const headers = new Headers();
    if (page < pages.length) {
      headers.set(
        "link",
        `<https://api.github.com/repos/owner/repo/pulls/42/reviews?per_page=100&page=${page + 1}>; rel="next", ` +
          `<https://api.github.com/repos/owner/repo/pulls/42/reviews?per_page=100&page=${pages.length}>; rel="last"`,
      );
    }
    return Promise.resolve(new Response(JSON.stringify(pages[page - 1] ?? []), { status: 200, headers }));
  };
}

// can hit an engine incident that parks the token; until `pollIncidents` nothing on the PR row
// reflected it, so the grid kept showing "converging" while the run was dead in the water. This
// drives the pass's reconciliation core against a stubbed `/v2/incidents/search`:
//   1. an ACTIVE incident is mirrored onto `incident_key` + `incident_message` (status untouched),
//   2. once the engine reports no active incident, the columns are cleared idempotently,
//   3. a PR with no live instance (no process_key / terminal status) is never queried and any
//      stale incident on it is cleared.
export function incidentFetch(
  byInstance: Record<string, unknown[]>,
  waitProbeChildren: Record<string, string[]> = {},
  agentWorkSlaChildren: Record<string, string[]> = {},
  convergeCellChildren: Record<string, string[]> = {},
) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = typeof url === "string" ? url : url.toString();
    if (u.endsWith("/process-instances/search")) {
      // PR #1839 review: a delivery run's ACTIVE `wait-probe` children (their incidents live there).
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        filter?: { parentProcessInstanceKey?: string; processDefinitionId?: string; state?: string };
        page?: { after?: string; limit?: number };
      };
      const f = body.filter ?? {};
      // Honour the `page: { after, limit }` cursor contract so a pagination regression is observable.
      const from = Number(body.page?.after ?? 0);
      const limit = body.page?.limit ?? 100;
      // Issue #1814: and its ACTIVE `agent-work-sla` children (an agent node's SLA-check incidents).
      const byDefinition: Record<string, Record<string, string[]>> = { "wait-probe": waitProbeChildren, "agent-work-sla": agentWorkSlaChildren, "converge-cell": convergeCellChildren };
      const children = byDefinition[f.processDefinitionId ?? ""];
      const items =
        children !== undefined && f.state === "ACTIVE"
          ? (children[f.parentProcessInstanceKey ?? ""] ?? [])
              .slice(from, from + limit)
              .map((k) => ({ processInstanceKey: k }))
          : [];
      return Promise.resolve(
        new Response(JSON.stringify({ items, page: { endCursor: String(from + items.length) } }), { status: 200, headers: { "content-type": "application/json" } }),
      );
    }
    if (!u.endsWith("/incidents/search")) {
      throw new Error(`unexpected fetch: ${u}`);
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      filter?: { processInstanceKey?: string };
    };
    const items = byInstance[body.filter?.processInstanceKey ?? ""] ?? [];
    return Promise.resolve(
      new Response(JSON.stringify({ items }), { status: 200, headers: { "content-type": "application/json" } }),
    );
  };
}


// Red/green regression (nano-workforce#845 Copilot review): the convergence loop runs TWO external
// agent task types while the PR reads `converging` — `review-round` (`senior:pr-review`) and, since
// issue #844, `adversarial-review` (`senior:adversarial-review`). `pollJobActivation` originally
// searched only for `senior:pr-review`, so during an adversarial pass it found no matching job and
// cleared `active_worker`/`lease_until` — the Home/Overview grids reported "queued" while an agent
// was actively working. This drives the pass's reconciliation core against a stubbed
// `/v2/jobs/search`:
//   1. an activated `senior:adversarial-review` job surfaces its leasing worker (the defect),
//   2. the review-round → adversarial-review handoff keeps a live worker visible across the switch,
//   3. a non-agent job (an internal `pr.*` worker) is defensively excluded even if the wire `$in`
//      filter is ignored,
//   4. a merely-created (unactivated) agent job — no `worker` yet — reads as "queued" (lease null).
export function jobActivationFetch(byInstance: Record<string, unknown[]>, opts: { ignoreTypeFilter?: boolean } = {}) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = typeof url === "string" ? url : url.toString();
    if (!u.endsWith("/jobs/search")) {
      throw new Error(`unexpected fetch: ${u}`);
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      filter?: { processInstanceKey?: string; type?: string | { $in?: string[] } };
    };
    const all = (byInstance[body.filter?.processInstanceKey ?? ""] ?? []) as { type?: string }[];
    // Honor the wire `type` filter (scalar `$eq` or `{ $in: [...] }`) the way the engine does, so the
    // test reproduces the real defect: a single-type `senior:pr-review` filter returns ZERO items for
    // an adversarial-pass job (the engine filters server-side), which is exactly what cleared the
    // lease pre-fix. A stub that ignores `type` would pass against the old code and prove nothing.
    // `ignoreTypeFilter` simulates an engine that IGNORES the `$in` filter, so the non-agent item
    // reaches `pollJobActivationImpl` and the test exercises the defensive client-side `.includes`
    // re-filter (service.ts) rather than the wire filter doing the work.
    const t = body.filter?.type;
    const wanted: string[] | null = typeof t === "string" ? [t] : Array.isArray(t?.$in) ? t.$in : null;
    const items = opts.ignoreTypeFilter || wanted == null ? all : all.filter((j) => wanted.includes(j.type ?? ""));
    return Promise.resolve(
      new Response(JSON.stringify({ items }), { status: 200, headers: { "content-type": "application/json" } }),
    );
  };
}

export function jobActivationData(rows: unknown[]) {
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows, key: "pr_key" },
  };
  return {
    table: withTrackingViews((name: string, key = "") => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
}

// Per-request review-only override: `submitPr` carries `convergeOnly` onto the convergence
// instance so `pr.finalize` can stop at `converged` without handing off to the merge-loop. Default
// false (so the global auto-merge default governs); true when the caller pins review-only.
export function captureConvergeOnly() {
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [], key: "pr_key" },
    escalations: { rows: [], key: "id" },
    pr_dependencies: { rows: [], key: "pr_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key = "") => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  let captured: unknown;
  const engine = {
    createInstance: (req: { variables?: Record<string, unknown> }) => {
      captured = req.variables?.convergeOnly;
      return Promise.resolve({ processInstanceKey: "PI-1" });
    },
  } as any;
  return { data, engine, get: () => captured };
}

// #796 auto-ack budget seeding: `submitPr` is the ONLY production write that makes the retry budget
// available to a fresh convergence instance — the engine behaviour tests seed `ackRetryRound` /
// `ackRetryMax` directly and never exercise `submitPr`, so a regression dropping or misconfiguring
// this seed would leave deployed loops on the escalation default while every added behaviour test
// still passes. Assert both the initial counter and the configured max propagate onto the instance.
export function captureVars() {
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [], key: "pr_key" },
    escalations: { rows: [], key: "id" },
    pr_dependencies: { rows: [], key: "pr_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key = "") => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  let captured: Record<string, unknown> | undefined;
  const engine = {
    createInstance: (req: { variables?: Record<string, unknown> }) => {
      captured = req.variables;
      return Promise.resolve({ processInstanceKey: "PI-1" });
    },
  } as any;
  return { data, engine, get: () => captured };
}

// Adoption (issue #826, Copilot review): `submitPr` returns `alreadyRunning` for a PR whose loop is
// live, so a gated caller adopting an UNGATED loop would inherit its auto-merge. `humanApproval` is
// monotonic: the gated caller narrows the live loop (idempotent, so a retry against its own gated loop
// is a no-op). A PR already finalized (`converged_at` set) is past its approval point: `startMerge`
// re-pointed its `process_key` at the LIVE merge-loop, which must never be written to.
export function adoptLoop(status: string, loopState: string, convergedAt: string | null = null) {
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: {
      rows: [
        {
          pr_key: "owner/repo#14",
          repo: "owner/repo",
          number: 14,
          url: "https://github.com/owner/repo/pull/14",
          title: "t",
          status,
          current_round: 1,
          process_key: "PI-LOOP",
          converged_at: convergedAt,
        },
      ],
      key: "pr_key",
    },
    escalations: { rows: [], key: "id" },
    pr_dependencies: { rows: [], key: "pr_key" },
    auto_resolve_escalations_sources: { rows: [], key: "subject_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key = "") => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const narrowed: unknown[] = [];
  const engine = {
    createInstance: () => Promise.reject(new Error("a live PR is adopted, never re-created")),
    searchProcessInstances: () => Promise.resolve([{ processInstanceKey: "PI-LOOP", state: loopState }]),
    setVariables: (req: unknown) => {
      narrowed.push(req);
      return Promise.resolve();
    },
  } as any;
  return { data, engine, narrowed };
}

// Lineage threading (issue #245): `submitPr` persists the origin `root_request_key` on the PR row
// and carries it onto the convergence instance; `startMerge` reads it back off the row onto the
// merge instance. A human/webhook submit that supplies no root self-roots on the `pr_key` (its own
// root), and a resubmit that omits the root must not clobber a root already learned.
export function captureRoot() {
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [], key: "pr_key" },
    escalations: { rows: [], key: "id" },
    pr_dependencies: { rows: [], key: "pr_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key = "") => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  let captured: unknown;
  let vars: Record<string, unknown> | undefined;
  const engine = {
    createInstance: (req: { variables?: Record<string, unknown> }) => {
      captured = req.variables?.rootRequestKey;
      vars = req.variables;
      return Promise.resolve({ processInstanceKey: "PI-1" });
    },
  } as any;
  return { data, engine, stores, get: () => captured, vars: () => vars };
}

// Regression guard for the ACTUAL call sites (Copilot PR #817 review): the helper test above would
// still pass if `submitPr`/`startMerge` dropped the 5th `branchCreate` argument, because
// `repoEnvelopeVars` accepted it before this change. Drive both PUBLIC entry points with a mocked
// PR-head response and assert the seeded `createInstance` envelope carries `branch.create === headRef`
// — i.e. the call sites really thread the PR head into the branch-create slot (jwulf/c8ctl-plugin-nano#231).
// Both `fetchPrMeta` (submit) and `fetchPrHead` (merge) read the same token-transport pulls endpoint,
// so one fetch stub returning `head.ref` covers both.
export function withGithubHead(headRef: string, baseRef: string, run: () => Promise<void>, headRepo = "owner/repo", maintainerCanModify = false): Promise<void> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "t0ken";
  globalThis.fetch = ((url: string | URL | Request) => {
    void url;
    return Promise.resolve(
      new Response(
        JSON.stringify({ title: "PR title", body: "", head: { ref: headRef, sha: "HEADSHA", repo: { full_name: headRepo, default_branch: "main" } }, base: { ref: baseRef }, maintainer_can_modify: maintainerCanModify }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  }) as typeof fetch;
  return run().finally(() => {
    globalThis.fetch = prevFetch;
    if (prevMode !== undefined) process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    else delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    if (prevTok !== undefined) process.env["GITHUB_TOKEN"] = prevTok;
    else delete process.env["GITHUB_TOKEN"];
  });
}

// Red/green regression for the level-triggered wave-merge barrier (issue #262). The barrier is
// armed (`plans.gate_wave = W`) at wave handoff, long BEFORE the token traverses the slow
// `trial-merge` agent job and finally opens the `wait-wave-merged` subscription. The old
// `pollWaveGates` was edge-triggered: the first pass that saw wave W's PRs merged cleared
// `gate_wave` and published `wave-merged` EXACTLY ONCE. If that happened while the token was still
// upstream (no open subscription), the message was dropped and — with `gate_wave` now null — never
// republished, so the epic wedged forever once the token arrived. The fix reconciles the merged
// state against the engine's OPEN-subscription state every pass, publishing only into an open
// subscription and never clearing `gate_wave` optimistically.
//
// Stubs `/message-subscriptions/search` (keyed by processInstanceKey) so the subscription can be
// toggled open between passes, and forces the GitHub transport off — the wave's PRs are tracked
// `merged` rows, so `isDepMerged` resolves them from the DB with no network.
export function subscriptionFetch(open: Set<string>) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = typeof url === "string" ? url : url.toString();
    if (!u.endsWith("/message-subscriptions/search")) {
      throw new Error(`unexpected fetch: ${u}`);
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      filter?: { processInstanceKey?: string };
    };
    const pik = body.filter?.processInstanceKey ?? "";
    const items = open.has(pik)
      ? [{ messageName: "wave-merged", correlationKey: "owner/repo#67", messageSubscriptionState: "CREATED" }]
      : [];
    return Promise.resolve(
      new Response(JSON.stringify({ items }), { status: 200, headers: { "content-type": "application/json" } }),
    );
  };
}

// Guards the false-positive failure class flagged in review: `waveMergedSubscriptionOpen` must treat
// a search item with a missing/null/mismatched `messageName`, `correlationKey`, or
// `messageSubscriptionState` as NOT-open. Defaulting an unverifiable field to its expected value
// would publish `wave-merged` into a subscription we never confirmed open — buffering a message that
// trips a LATER wave's barrier, i.e. re-introducing the exact #262 wedge this change prevents. A
// false negative only costs a retry next pass; a false positive is a wedge, so unknown ⇒ don't match.
export function ambiguousSubscriptionFetch(items: unknown[]) {
  return (url: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    const u = typeof url === "string" ? url : url.toString();
    if (!u.endsWith("/message-subscriptions/search")) {
      throw new Error(`unexpected fetch: ${u}`);
    }
    return Promise.resolve(
      new Response(JSON.stringify({ items }), { status: 200, headers: { "content-type": "application/json" } }),
    );
  };
}

// #352: a wave WEDGES forever at `wait-wave-merged` when one member PR is closed on GitHub WITHOUT
// merging (abandoned / superseded / perpetually conflicting). The old gate released only when EVERY
// wave-target PR reached `merged`, so a closed-unmerged member kept `allMerged = false` forever and
// the epic could never advance. The fix classifies each target against live GitHub state and, for a
// closed-unmerged one, (a) treats it as NON-blocking so the wave completes on its surviving merged
// members and (b) reconciles it terminal — flipping BOTH the `pull_requests` row and its
// `plan_tasks` row to `abandoned` so it drops out of `waveMergeTargets` and the epic read model.
//
// Forces token transport WITH a token and stubs `fetch` to answer both the single-PR GET (the closed
// member reports state="closed", merged:false) and `/message-subscriptions/search` (barrier open).
export function closedMemberFetch(open: Set<string>, closedNumbers: Set<number>) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = typeof url === "string" ? url : url.toString();
    const pullMatch = u.match(/\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/);
    if (pullMatch) {
      const n = Number(pullMatch[1]);
      const body = closedNumbers.has(n)
        ? { merged: false, state: "closed", mergeable_state: "dirty" }
        : { merged: true, state: "closed", mergeable_state: "clean" };
      return Promise.resolve(
        new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }),
      );
    }
    if (u.endsWith("/message-subscriptions/search")) {
      const pik = (JSON.parse(String(init?.body ?? "{}")) as { filter?: { processInstanceKey?: string } })
        .filter?.processInstanceKey ?? "";
      const items = open.has(pik)
        ? [{ messageName: "wave-merged", correlationKey: "owner/repo#67", messageSubscriptionState: "CREATED" }]
        : [];
      return Promise.resolve(
        new Response(JSON.stringify({ items }), { status: 200, headers: { "content-type": "application/json" } }),
      );
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
}


//
// plan-fanout parks a task with capability `needs` at the `wait-caps-resolved` message barrier. This
// reconciler, on every pass, (a) starts the durable `readiness-gate` once per need, (b) does a single
// DETERMINISTIC provenance lookup (`probeOnce`, reused verbatim), and (c) publishes `caps-resolved`
// (correlated on the per-task barrier key `<planKey>:<taskId>`) with the late-bound resolved-deps brief
// ONLY when EVERY need has shipped as a published `pkg@version` AND the barrier subscription is open.
//
// Stubs: `/message-subscriptions/search` (toggle the barrier open per barrier key), a capture engine
// (`createInstance`/`publishMessage`), and a `ProbeExec` returning a canned `gh api .../releases`
// payload so `matchCapability` resolves the lowest capability-bearing version — all hermetic.

export function capsSubscriptionFetch(openKeys: Set<string>) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = typeof url === "string" ? url : url.toString();
    if (!u.endsWith("/message-subscriptions/search")) throw new Error(`unexpected fetch: ${u}`);
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      filter?: { messageName?: string; processInstanceKey?: string };
    };
    const key = body.filter?.processInstanceKey ?? "";
    // The reconciler filters by processInstanceKey + messageName; we toggle by barrier correlationKey,
    // which the search response carries back on each item. Return an open item for every requested key
    // registered in `openKeys` (keyed by the barrier correlationKey the caller expects).
    const items = [...openKeys]
      .filter((k) => k.startsWith(`${key}|`))
      .map((k) => ({
        messageName: "caps-resolved",
        correlationKey: k.slice(k.indexOf("|") + 1),
        messageSubscriptionState: "CREATED",
      }));
    return Promise.resolve(
      new Response(JSON.stringify({ items }), { status: 200, headers: { "content-type": "application/json" } }),
    );
  };
}

// A `ProbeExec` whose `gh api .../releases` output resolves `capabilityRef` #274 to `@nanobpm/urban@0.54.0`
// (the LOWEST version whose body references #274) — or resolves nothing when `ready` is false.
export function capsProbeExec(ready: boolean) {
  const releases = ready
    ? [
        { tag_name: "@nanobpm/urban@0.55.0", body: "## Provenance\n- nanobpm/nano-ide#274" },
        { tag_name: "@nanobpm/urban@0.54.0", body: "## Provenance\n- nanobpm/nano-ide#274" },
        { tag_name: "@nanobpm/urban@0.53.0", body: "unrelated" },
      ]
    : [{ tag_name: "@nanobpm/urban@0.53.0", body: "unrelated" }];
  const calls: string[] = [];
  return {
    calls,
    exec: {
      httpGet: () => Promise.reject(new Error("no http probe expected")),
      run: (command: string) => {
        calls.push(command);
        return Promise.resolve({ code: 0, stdout: JSON.stringify(releases), stderr: "" });
      },
    },
  };
}

export function capsDataLayer(stores: Record<string, { rows: any[]; key: string }>) {
  return {
    table: withTrackingViews((name: string, key = "") => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
}

export function capsEngine() {
  const created: { processDefinitionId?: string; variables?: Record<string, unknown> }[] = [];
  const published: { name: string; correlationKey?: string; variables?: Record<string, unknown> }[] = [];
  let seq = 0;
  return {
    created,
    published,
    engine: {
      createInstance: (req: { processDefinitionId?: string; variables?: Record<string, unknown> }) => {
        created.push(req);
        return Promise.resolve({ processInstanceKey: `RG-${++seq}` });
      },
      publishMessage: (input: { name: string; correlationKey?: string; variables?: Record<string, unknown> }) => {
        published.push(input);
        return Promise.resolve();
      },
    } as any,
  };
}

// Issue #1223 review: Adopt must (a) never restart a converged PR, (b) actually restart a
// reconcile-orphaned row that still holds its dead `process_key` (and only drop the row once a loop
// owns it), and (c) clear a previous run's stale per-run auto-accept override for a NEW run.
export function adoptFixture(row: any | null, policy: any[] = []) {
  const policyDb = policySqlite(policy);
  const PR_KEY = "owner/repo#43";
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: row ? [{ pr_key: PR_KEY, repo: "owner/repo", number: 43, ...row }] : [], key: "pr_key" },
    escalations: { rows: [], key: "id" },
    pr_adjudications: { rows: [], key: "id" },
    pr_dependencies: { rows: [], key: "pr_key" },
    unmanaged_prs: { rows: [{ pr_key: PR_KEY, repo: "owner/repo" }], key: "pr_key" },
    merges: { rows: [{ id: 1, pr_key: PR_KEY, outcome: "merged" }, { id: 2, pr_key: PR_KEY, outcome: "queued" }], key: "id" },
  };
  const data = { table: withTrackingViews((name: string, key = "") => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)), open: () => memOpen(stores), source: policyDb.source } as any;
  let calls = 0;
  const engine = { createInstance: async () => ({ processInstanceKey: `PI-${++calls}` }), searchProcessInstances: async () => [] } as any;
  const parsed = { repo: "owner/repo", number: 43, url: "https://github.com/owner/repo/pull/43", prKey: PR_KEY };
  return { stores, data, engine, parsed, calls: () => calls, policyRows: policyDb.rows };
}

// Issue #1071: before a feature opens its PR, the implement-cell agent's lease must be projected onto
// the feature row (resolved through the feature's callActivity child instance).
export function featureActivationFetch(children: Record<string, string[]>, jobs: Record<string, unknown[]>) {
  const jobFetch = jobActivationFetch(jobs);
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = typeof url === "string" ? url : url.toString();
    if (u.endsWith("/process-instances/search")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { filter?: { parentProcessInstanceKey?: string } };
      const items = (children[body.filter?.parentProcessInstanceKey ?? ""] ?? []).map((k) => ({ processInstanceKey: k }));
      return Promise.resolve(new Response(JSON.stringify({ items }), { status: 200 }));
    }
    return jobFetch(url, init);
  };
}

export function featureLeaseFixture(run: Record<string, unknown>) {
  const stores: Record<string, { rows: unknown[]; key: string }> = { feature_runs: { rows: [run], key: "feature_key" } };
  return {
    table: withTrackingViews((name: string, key = "") => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
}
