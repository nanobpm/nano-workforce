// Red/green regression for re-submit clearing stale open escalations (Magikcraft/nano-bpm
// #597/#599). When a cancelled/converged PR is re-submitted, `submitPr` re-opens it for a fresh
// convergence run. Any escalation left `open` by the prior run — plus the denormalised
// `open_escalation_*` pointer on the PR row — must be cleared, or the answer form resurfaces a
// dead "(no question provided)" question on the re-opened PR (the same stale-row class the plan
// loop already guards in `startPlan`). Drives `submitPr` against an in-memory data layer with the
// GitHub transport forced off so it is hermetic.
import { reviewCasOpen } from "../test/reviewCas.ts";
import { policySqlite } from "../test/policySqlite.ts";
import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "#test-assert";
import { memDataFor } from "../test/worldDb.ts";
import { withTrackingViews } from "../test/trackingViews.ts";
import { DurableResumeRegistry } from "./durableResume.ts";
import { WorldStore } from "./world/index.ts";
import { AGENT_SLA_TIMEOUT, abandonClosedPr, adoptUnmanagedPr, isPrSettled, MAX_ACK_RETRIES, MAX_ADVERSARIAL_PASSES, MAX_ROUNDS, PERSISTED_MAX_ROUNDS, parsePr, persistedMaxRounds, pollCapabilityGatesImpl, latestLeasedJob, pollIncidentsImpl, pollFeatureJobActivationImpl, pollJobActivationImpl, pollReviews, pollWaveGatesImpl, prepareMergeStart, repoEnvelopeVars, startMerge, submitPr, withDependencyLock, worldRestoreSha } from "./service.ts";
import { trackingTargetFor } from "./instanceTracking.ts";
import { withMergePolicyLock } from "./mergePolicyLock.ts";
import type { DataLayer } from "@nanobpm/urban";
import { READINESS_READY_MESSAGE } from "./readiness.ts";

/** The identity half of an adoption result (issue #1125 added `processKey`/`adoption` alongside). */
function adoptHead(r: any) {
  return { prKey: r.prKey, alreadyRunning: r.alreadyRunning };
}

function memTable(rows: any[], key: string) {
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
function memOpen(stores: Record<string, { rows: any[]; key: string }>, ops?: string[]) {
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
      return fn(q);
    },
  };
}

function withGithubOff(run: () => Promise<void>): Promise<void> {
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

function reviewPagesFetch(pages: Record<string, unknown>[][], requests: string[]) {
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

test("pollReviews publishes readiness-ready for a fresh review on the final page (#793)", async () => {
  const oldReviews = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1,
    state: "COMMENTED",
    submitted_at: "2026-09-01T00:00:00Z",
    commit_id: "SHA_CURRENT",
  }));
  const pages = [
    oldReviews,
    [{ id: 101, state: "APPROVED", submitted_at: "2026-09-15T12:00:00Z", commit_id: "SHA_CURRENT" }],
  ];
  const requests: string[] = [];
  const pr = {
    pr_key: "owner/repo#42",
    repo: "owner/repo",
    number: 42,
    status: "waiting_review",
    waiting_since: "2026-09-10T00:00:00Z",
    last_review_id: 100,
  };
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [pr], key: "pr_key" },
  };
  const data = {
    table: (name: string, key: string) => memTable(stores[name]?.rows ?? [], key),
    open: reviewCasOpen(stores.pull_requests.rows),
  } as any as DataLayer;
  const messages: { name: string; correlationKey?: string; variables?: Record<string, unknown> }[] = [];
  const engine = {
    publishMessage: async (message: { name: string; correlationKey?: string; variables?: Record<string, unknown> }) => {
      messages.push(message);
    },
  } as any;

  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = reviewPagesFetch(pages, requests) as typeof fetch;
  try {
    await pollReviews(data, engine, "tok");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }

  assertEquals(requests.length, 2, "the poller must read the final reviews page");
  assertEquals(
    messages,
    [{
      name: READINESS_READY_MESSAGE,
      correlationKey: "owner/repo#42",
      variables: { ready: true, detail: "review 101 (APPROVED)" },
    }],
    "fresh review must release the review wait",
  );
  assertEquals(pr.last_review_id, 101);
  assertEquals(pr.status, "converging");
});

test("isPrSettled reads the derived tracking view — an out-of-band-abandoned PR (base row still converging) is settled", async () => {
  // The base `pull_requests` row still reads `converging`, but the ADR-0065 derived tracking VIEW
  // folds the reconciler's out-of-band terminal edge into `derived_status: "abandoned"`. Terminal-edge
  // classification must read `derived_status`, not the stale base `status`, or a crash-window RESUME
  // of the delivery-connector enrollment action re-runs `submitPr` against a PR that has actually
  // already settled (and the ledger detail falsely claims it enrolled).
  const PR_KEY = "owner/repo#7";
  const view = trackingTargetFor("pull_requests").view;
  const base = { pr_key: PR_KEY, status: "converging" };
  function make(derived: string) {
    return {
      table(name: string) {
        if (name === "pull_requests") return { get: async (k: string) => (k === PR_KEY ? { ...base } : null) };
        if (name === view) return { get: async (k: string) => (k === PR_KEY ? { ...base, derived_status: derived } : null) };
        throw new Error(`unexpected table ${name}`);
      },
    } as any as DataLayer;
  }
  assertEquals(await isPrSettled(make("abandoned"), PR_KEY), true, "out-of-band-abandoned PR is settled via derived_status");
  assertEquals(await isPrSettled(make("converging"), PR_KEY), false, "a genuinely live PR is not settled");
  const empty = { table: () => ({ get: async () => null }) } as any as DataLayer;
  assertEquals(await isPrSettled(empty, PR_KEY), false, "an absent PR row is not settled");
});


test("re-submit of a cancelled PR marks stale open escalations", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#42";
    const stores: Record<string, { rows: unknown[]; key: string }> = {
      pull_requests: {
        rows: [{
          pr_key: PR_KEY,
          repo: "owner/repo",
          number: 42,
          url: "https://github.com/owner/repo/pull/42",
          title: "old title",
          status: "abandoned", // terminal -> re-open path
          current_round: 3,
          last_round_head: "stale-sha-from-prior-run",
          last_progress_job_key: "old-job-key-from-prior-run",
          last_progress_result: "{\"progressed\":false,\"huskRetries\":0}",
          last_progress_agent_watermark: "999",
          // The run-scoped churn-reset watermark names a round number in the PRIOR run's numbering
          // (issue #870); a fresh run must clear it (see the assertion below).
          churn_escalated_round: 2,
        }],
        key: "pr_key",
      },
      escalations: {
        rows: [{ id: 5, pr_key: PR_KEY, round_no: 3, kind: "question", question: "(no question provided)", status: "open" }],
        key: "id",
      },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
    } as any;
    const engine = {
      createInstance: () => Promise.resolve({ processInstanceKey: "PI-9" }),
    } as any;

    await submitPr(data, engine, {
      repo: "owner/repo",
      number: 42,
      url: "https://github.com/owner/repo/pull/42",
      prKey: PR_KEY,
    });

    // The prior run's open escalation is retired (not left "open" to resurface a dead form on the
    // re-opened PR). The review-loop escalation is now a native userTask (open state derived from
    // the canonical `escalations` row status), so there is no denormalised PR-row pointer to clear.
    const esc = stores.escalations.rows[0] as Record<string, unknown>;
    assertEquals(esc.status, "stale");
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.status, "converging");
    assertEquals(pr.current_round, 1);
    // The no-progress head baseline is scoped to the prior run; a fresh run must clear it so the
    // first addressed round is compared from a clean slate and the bounded husk retry isn't bypassed
    // when the branch changed between runs (#786).
    assertEquals(pr.last_round_head, null);
    // The at-least-once replay stamp + attempt watermark are ALSO run-scoped and must be cleared so a
    // straggler `pr.progress-check` from the prior run can't replay a stale outcome into the fresh run
    // (Copilot PR #789).
    assertEquals(pr.last_progress_job_key, null);
    assertEquals(pr.last_progress_result, null);
    assertEquals(pr.last_progress_agent_watermark, null);
    // The run-scoped churn-reset watermark is ALSO run-scoped and must be cleared: it names a round
    // number in the PRIOR run's numbering, so a carried-over watermark could drop the fresh run's
    // early rounds from the churn window and silently suppress its first churn escalation (#870).
    assertEquals(pr.churn_escalated_round, null);
    assertEquals(pr.open_escalation_id, undefined);
    assertEquals(pr.open_escalation_question, undefined);
    assertEquals(pr.process_key, "PI-9");
  });
});

// Red/green regression for issue #806 (Copilot review): re-submitting a PR must ALSO invalidate its
// durable adjudication memory. The auto-resume replays a prior `(PR, question)` answer forever, so a
// re-opened PR whose question recurs would silently auto-apply the stale decision and an operator
// could never force a fresh one. `submitPr`'s reopen path clears `pr_adjudications` for the PR.
test("re-submit of a PR invalidates its durable adjudications (#806 review)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#42";
    const stores: Record<string, { rows: unknown[]; key: string }> = {
      pull_requests: {
        rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 42, url: "https://github.com/owner/repo/pull/42", title: "t", status: "converged" }],
        key: "pr_key",
      },
      escalations: { rows: [], key: "id" },
      pr_adjudications: {
        rows: [
          { id: 1, pr_key: PR_KEY, question_fingerprint: "fp-a", answer: "prior A", adjudicated_by: "alice", adjudicated_kind: "human", adjudicated_at: "t" },
          { id: 2, pr_key: "owner/repo#99", question_fingerprint: "fp-b", answer: "other PR", adjudicated_by: "bob", adjudicated_kind: "human", adjudicated_at: "t" },
        ],
        key: "id",
      },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
    } as any;
    const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-9" }) } as any;

    await submitPr(data, engine, { repo: "owner/repo", number: 42, url: "https://github.com/owner/repo/pull/42", prKey: PR_KEY });

    const remaining = stores.pr_adjudications.rows as Record<string, unknown>[];
    assertEquals(remaining.length, 1, "this PR's adjudication is invalidated; another PR's is untouched");
    assertEquals(remaining[0].pr_key, "owner/repo#99", "only the re-submitted PR's adjudications are cleared");
  });
});

// Red/green regression for issue #806 (Copilot review): the durable adjudication RESET must happen
// AFTER `process_key` is advanced to the new instance — not before createInstance. Clearing the memory
// while `process_key` still names the OLD instance leaves a window where a delayed old-instance answer
// job passes the worker's staleness gate and reinserts its adjudication into the fresh run. Advancing
// the run identity FIRST fences that job, so the ordering is the fix. This asserts the observable
// invariant: the `pull_requests.process_key` write is issued BEFORE any `pr_adjudications.delete`.
test("re-submit advances process_key BEFORE resetting adjudications (fence ordering, #806 review)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#42";
    const ops: string[] = [];
    const stores: Record<string, { rows: any[]; key: string }> = {
      pull_requests: {
        rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 42, url: "https://github.com/owner/repo/pull/42", title: "t", status: "converged", process_key: "PI-OLD" }],
        key: "pr_key",
      },
      escalations: { rows: [], key: "id" },
      pr_adjudications: {
        rows: [{ id: 1, pr_key: PR_KEY, question_fingerprint: "fp-a", answer: "prior A", adjudicated_by: "alice", adjudicated_kind: "human", adjudicated_at: "t" }],
        key: "id",
      },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const wrap = (name: string, key: string) => {
      const t = memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key);
      return {
        ...t,
        update: (k: any, patch: any) => {
          if (name === "pull_requests" && Object.prototype.hasOwnProperty.call(patch, "process_key")) ops.push("process_key");
          return t.update(k, patch);
        },
      };
    };
    // The adjudication reset is now the atomic bulk `DELETE` via `data.open().exec` (Copilot review of
    // #806), so `memOpen(stores, ops)` records the `adjudication-delete` ordering token — the table
    // `delete` gateway is no longer on the reset path.
    const data = { table: withTrackingViews(wrap), open: () => memOpen(stores, ops) } as any;
    const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-NEW" }) } as any;

    await submitPr(data, engine, { repo: "owner/repo", number: 42, url: "https://github.com/owner/repo/pull/42", prKey: PR_KEY });

    assertEquals(stores.pr_adjudications.rows.length, 0, "the re-submitted PR's adjudication is invalidated");
    const pkIdx = ops.indexOf("process_key");
    const delIdx = ops.indexOf("adjudication-delete");
    assertEquals(pkIdx >= 0, true, "process_key is advanced on reopen");
    assertEquals(delIdx >= 0, true, "adjudications are reset on reopen");
    assertEquals(pkIdx < delIdx, true, "process_key is advanced BEFORE the adjudication memory is reset (the fence ordering)");
  });
});

// Red/green regression (Copilot review of #819): the reopen must publish the fresh run's identity
// (`process_key`) in the SAME write that flips the row to `converging`/round 1. If the status flip
// landed while `process_key` still named the OLD instance, a delayed old-run `pr.progress-check`
// straggler would read its own key as the current owner, pass `isSuperseded`/`stillOwns`, and
// fast-forward the PR head onto its stale checkpoint under the fresh run's identity. Asserting the
// atomic write closes that "converging-but-old-owner" window.
test("re-submit flips status to converging and advances process_key in the SAME write (no old-owner window, #819)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#42";
    const patches: Array<Record<string, unknown>> = [];
    const stores: Record<string, { rows: any[]; key: string }> = {
      pull_requests: {
        rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 42, url: "https://github.com/owner/repo/pull/42", title: "t", status: "converged", process_key: "PI-OLD" }],
        key: "pr_key",
      },
      escalations: { rows: [], key: "id" },
      pr_adjudications: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const wrap = (name: string, key: string) => {
      const t = memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key);
      return {
        ...t,
        update: (k: any, patch: any) => {
          if (name === "pull_requests") patches.push({ ...patch });
          return t.update(k, patch);
        },
      };
    };
    const data = { table: withTrackingViews(wrap), open: () => memOpen(stores) } as any;
    const engine = { createInstance: () => Promise.resolve({ processInstanceKey: "PI-NEW" }) } as any;

    await submitPr(data, engine, { repo: "owner/repo", number: 42, url: "https://github.com/owner/repo/pull/42", prKey: PR_KEY });

    // No update may set status to "converging" while leaving process_key at (or below) the old key.
    const convergingPatch = patches.find((p) => p.status === "converging");
    assertEquals(convergingPatch !== undefined, true, "the reopen flips the row to converging");
    assertEquals(convergingPatch?.process_key, "PI-NEW", "the SAME write that flips to converging advances the owner to the new run");
    assertEquals(
      patches.some((p) => p.status === "converging" && p.process_key === "PI-OLD"),
      false,
      "the row never presents as the fresh run while still owned by the old instance",
    );
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.status, "converging");
    assertEquals(pr.current_round, 1);
    assertEquals(pr.process_key, "PI-NEW");
  });
});

// Red/green regression (Copilot review of #819, follow-up): deferring the terminal→`converging`
// transition until AFTER `createInstance()` (the atomic-reopen fix above) left the row in its OLD
// terminal shape across the create await. A second `submitPr` for the same PR racing that await would
// read the still-terminal row, pass the RESUBMITTABLE idempotency gate, and create a SECOND
// convergence instance for one PR. `submitPr` serializes its create→reopen critical section per
// `prKey`, so the loser observes the winner's claim (`converging` + the new key, derived-active) and
// returns `alreadyRunning` — exactly one instance is created. Without the lock both concurrent calls
// enter `createInstance` (calls === 2) and this fails.
test("concurrent submitPr for one reopened PR mints only ONE convergence instance (#819 follow-up)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#42";
    const stores: Record<string, { rows: any[]; key: string }> = {
      pull_requests: {
        rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 42, url: "https://github.com/owner/repo/pull/42", title: "t", status: "converged", current_round: 3, process_key: "PI-OLD" }],
        key: "pr_key",
      },
      escalations: { rows: [], key: "id" },
      pr_adjudications: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const data = { table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)), open: () => memOpen(stores) } as any;
    let calls = 0;
    const engine = {
      createInstance: async () => {
        const id = ++calls;
        // Hold the critical section open long enough for a racing submit to interleave at this await.
        await new Promise((r) => setTimeout(r, 5));
        return { processInstanceKey: `PI-${id}` };
      },
    } as any;
    const parsed = { repo: "owner/repo", number: 42, url: "https://github.com/owner/repo/pull/42", prKey: PR_KEY };

    const results = await Promise.all([submitPr(data, engine, parsed), submitPr(data, engine, parsed)]);

    assertEquals(calls, 1, "concurrent submits of the same PR create exactly one convergence instance");
    assertEquals(
      results.filter((r: any) => r.alreadyRunning === true).length,
      1,
      "the second concurrent submit observes the first's claim and short-circuits at the alreadyRunning gate",
    );
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.status, "converging");
    assertEquals(pr.process_key, "PI-1", "the single created instance owns the reopened row");
  });
});

// A distinct key must never block another PR's submit — the per-`prKey` lock serializes only same-PR
// calls, so two DIFFERENT PRs submitted concurrently both proceed and each mints its own instance.
test("submitPr serialization is per-prKey — different PRs never block each other (#819 follow-up)", async () => {
  await withGithubOff(async () => {
    const mkStores = (n: number): Record<string, { rows: any[]; key: string }> => ({
      pull_requests: { rows: [{ pr_key: `owner/repo#${n}`, repo: "owner/repo", number: n, url: `https://github.com/owner/repo/pull/${n}`, title: "t", status: "converged", current_round: 1, process_key: `PI-OLD-${n}` }], key: "pr_key" },
      escalations: { rows: [], key: "id" },
      pr_adjudications: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    });
    const s1 = mkStores(1);
    const s2 = mkStores(2);
    const mkData = (s: Record<string, { rows: any[]; key: string }>) => ({ table: withTrackingViews((name: string, key: string) => memTable(s[name]?.rows ?? [], s[name]?.key ?? key)), open: () => memOpen(s) } as any);
    let calls = 0;
    const engine = {
      createInstance: async () => {
        const id = ++calls;
        await new Promise((r) => setTimeout(r, 5));
        return { processInstanceKey: `PI-${id}` };
      },
    } as any;

    await Promise.all([
      submitPr(mkData(s1), engine, { repo: "owner/repo", number: 1, url: "https://github.com/owner/repo/pull/1", prKey: "owner/repo#1" }),
      submitPr(mkData(s2), engine, { repo: "owner/repo", number: 2, url: "https://github.com/owner/repo/pull/2", prKey: "owner/repo#2" }),
    ]);

    assertEquals(calls, 2, "two different PRs each mint their own convergence instance");
    assertEquals(s1.pull_requests.rows[0].status, "converging");
    assertEquals(s2.pull_requests.rows[0].status, "converging");
  });
});


// created and `process_key` is advanced. If the reset DELETE fails, the new convergence instance is
// already live while the OLD adjudications remain — and because the new instance is ACTIVE the
// `alreadyRunning` idempotency gate short-circuits every retry, so the reset is never re-run and the
// fresh run replays STALE decisions forever. `submitPr` must instead ROLL THE NEW RUN BACK on a reset
// failure: terminate the just-created instance (so nothing auto-applies stale memory) and rethrow, so
// the submission is not treated as started and a retry re-creates a clean run.
test("re-submit rolls back (cancels) the new instance when the adjudication reset fails (#806 review)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#42";
    const stores: Record<string, { rows: any[]; key: string }> = {
      pull_requests: {
        rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 42, url: "https://github.com/owner/repo/pull/42", title: "t", status: "converged", process_key: "PI-OLD" }],
        key: "pr_key",
      },
      escalations: { rows: [], key: "id" },
      pr_adjudications: {
        rows: [{ id: 1, pr_key: PR_KEY, question_fingerprint: "fp-a", answer: "prior A", adjudicated_by: "alice", adjudicated_kind: "human", adjudicated_at: "t" }],
        key: "id",
      },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    // The reset DELETE throws (a transient DB failure), leaving the new instance live but the memory
    // uncleared — the exact half-committed state the rollback guards against.
    const failingOpen = () => ({
      // The up-front lock-set discovery (issue #1366 review) reads `repo_locks`: this PR holds none.
      query: async () => [],
      exec: async (sql: string) => {
        if (/DELETE FROM "pr_adjudications" WHERE "pr_key" = \?/.test(sql)) throw new Error("boom: reset DELETE failed");
        throw new Error(`unexpected exec sql: ${sql}`);
      },
      // The tx channel is unused here — the submit fails at the adjudication reset, after the
      // dependency registration — but the double must still offer it (registerDependencies runs
      // its DELETE+INSERTs through `tx` since the round-3 atomicity fix).
      tx: async (fn: (q: { query: () => Promise<any[]>; exec: (sql: string, params?: any[]) => Promise<{ changed: number }> }) => Promise<unknown>) =>
        fn({
          query: async () => stores.pr_dependencies.rows,
          exec: async (sql: string, params: any[] = []) => {
            if (/^DELETE FROM "pr_dependencies" WHERE "pr_key" = \?$/.test(sql)) return { changed: 0 };
            if (/^INSERT INTO "pr_dependencies"/.test(sql)) {
              stores.pr_dependencies.rows.push({ pr_key: params[0], depends_on_key: params[1], created_at: params[2] });
              return { changed: 1 };
            }
            if (/"repo_locks"/.test(sql)) return { changed: 0 };
            throw new Error(`unexpected tx exec sql: ${sql}`);
          },
        }),
    });
    const data = { table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)), open: failingOpen } as any;
    const cancelled: string[] = [];
    const engine = {
      createInstance: () => Promise.resolve({ processInstanceKey: "PI-NEW" }),
      cancelInstance: (input: { processInstanceKey: string }) => {
        cancelled.push(input.processInstanceKey);
        return Promise.resolve();
      },
    } as any;

    let threw = false;
    try {
      await submitPr(data, engine, { repo: "owner/repo", number: 42, url: "https://github.com/owner/repo/pull/42", prKey: PR_KEY });
    } catch {
      threw = true;
    }
    assertEquals(threw, true, "a failed reset propagates so the caller can retry");
    assertEquals(cancelled, ["PI-NEW"], "the just-created instance is terminated (rolled back), never left live with stale memory");
  });
});

// can hit an engine incident that parks the token; until `pollIncidents` nothing on the PR row
// reflected it, so the grid kept showing "converging" while the run was dead in the water. This
// drives the pass's reconciliation core against a stubbed `/v2/incidents/search`:
//   1. an ACTIVE incident is mirrored onto `incident_key` + `incident_message` (status untouched),
//   2. once the engine reports no active incident, the columns are cleared idempotently,
//   3. a PR with no live instance (no process_key / terminal status) is never queried and any
//      stale incident on it is cleared.
function incidentFetch(byInstance: Record<string, unknown[]>) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = typeof url === "string" ? url : url.toString();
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
function jobActivationFetch(byInstance: Record<string, unknown[]>, opts: { ignoreTypeFilter?: boolean } = {}) {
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

function jobActivationData(rows: unknown[]) {
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows, key: "pr_key" },
  };
  return {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
}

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

test("submitPr stringifies a numeric processInstanceKey (contract: string | null)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#7";
    const stores: Record<string, { rows: unknown[]; key: string }> = {
      pull_requests: { rows: [], key: "pr_key" },
      escalations: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
    } as any;
    const engine = {
      // A large key delivered as a JS number — the exact case that breaks dev response validation
      // (number vs the `string | null` contract). Kept within MAX_SAFE_INTEGER so the fixture
      // itself is exact; true 64-bit keys travel as strings for the same precision reason.
      createInstance: () => Promise.resolve({ processInstanceKey: 2251799813685249 }),
    } as any;

    const res = await submitPr(data, engine, {
      repo: "owner/repo",
      number: 7,
      url: "https://github.com/owner/repo/pull/7",
      prKey: PR_KEY,
    });

    const processKey = (res as any).processKey;
    assertEquals(typeof processKey, "string");
    assertEquals(processKey, "2251799813685249");
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.process_key, "2251799813685249");
  });
});

// Phantom-enrollment guard (#704/#497, PR #809 review): `submitPr` INSERTS the `pull_requests` row
// (`status='converging'`, `process_key` NULL) BEFORE `createInstance` and writes `process_key` only
// after it returns. A create-instance failure/crash in that window strands a NON-terminal row with NO
// `process_key` and NO live instance. Such a row must NOT be classified `alreadyRunning` (that would
// wedge it forever, and `pollFeatureDelivery` edge (1) would skip it as non-terminal) — it must fall
// through and RE-ENROLL, exactly as a genuinely-live row (non-terminal + `process_key` present) is
// still short-circuited to `alreadyRunning`.
test("submitPr re-enrolls a phantom row (non-terminal, process_key NULL) rather than reporting alreadyRunning (#704/#497)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#77";
    const phantom = { pr_key: PR_KEY, repo: "owner/repo", number: 77, status: "converging", process_key: null };
    const stores: Record<string, { rows: unknown[]; key: string }> = {
      pull_requests: { rows: [phantom], key: "pr_key" },
      escalations: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
      open: () => memOpen(stores as any),
    } as any;
    let created = 0;
    const engine = {
      createInstance: () => {
        created++;
        return Promise.resolve({ processInstanceKey: "PI-77" });
      },
    } as any;

    const res = await submitPr(data, engine, {
      repo: "owner/repo",
      number: 77,
      url: "https://github.com/owner/repo/pull/77",
      prKey: PR_KEY,
    });

    assertEquals((res as any).alreadyRunning, undefined, "a phantom row is not short-circuited as alreadyRunning");
    assertEquals(created, 1, "the phantom row is re-enrolled with a fresh instance");
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.process_key, "PI-77", "the previously-missing process_key is installed");
  });
});

test("submitPr still short-circuits a genuinely-live non-terminal row (process_key present) as alreadyRunning (#704/#497)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#78";
    const live = { pr_key: PR_KEY, repo: "owner/repo", number: 78, status: "converging", process_key: "PI-live" };
    const stores: Record<string, { rows: unknown[]; key: string }> = {
      pull_requests: { rows: [live], key: "pr_key" },
      escalations: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
      // The up-front lock-set discovery (issue #1366 review) reads `repo_locks`: this PR holds none.
      open: () => ({ query: async () => [] }),
    } as any;
    let created = 0;
    const engine = {
      createInstance: () => {
        created++;
        return Promise.resolve({ processInstanceKey: "PI-new" });
      },
    } as any;

    const res = await submitPr(data, engine, {
      repo: "owner/repo",
      number: 78,
      url: "https://github.com/owner/repo/pull/78",
      prKey: PR_KEY,
    });

    assertEquals((res as any).alreadyRunning, true, "a live enrolled PR is still short-circuited");
    assertEquals(created, 0, "no duplicate instance is created for a live PR");
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.process_key, "PI-live", "the live PR's process_key is untouched");
  });
});

// Adoption reconciliation (issue #1007 review, F2): adopting a live loop must apply THIS caller's
// dependencies, lineage root, and merge policy — not silently keep the earlier submit's. Drives the
// `alreadyRunning` branch against an in-memory data layer.
test("submitPr adopting a live loop reconciles dependencies, lineage root, and a review-only merge policy (#1007 F2)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#90";
    // A live, auto-merging, self-rooted convergence loop an operator started by hand.
    const live = {
      pr_key: PR_KEY, repo: "owner/repo", number: 90, status: "converging", process_key: "PI-live",
      root_request_key: null, merge_requested: 1, converged_at: null,
    };
    const stores: Record<string, { rows: unknown[]; key: string }> = {
      pull_requests: { rows: [live], key: "pr_key" },
      escalations: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
      open: () => memOpen(stores),
    } as any;
    const setVarsCalls: { scopeKey: string; variables: Record<string, unknown> }[] = [];
    const engine = {
      createInstance: () => Promise.resolve({ processInstanceKey: "PI-new" }),
      searchProcessInstances: () =>
        Promise.resolve([{ processInstanceKey: "PI-live", state: "ACTIVE", processDefinitionId: "convergence-loop" }]),
      setVariables: (req: { scopeKey: string; variables: Record<string, unknown> }) => {
        setVarsCalls.push(req);
        return Promise.resolve({});
      },
    } as any;

    // An epic slice converges the SAME PR with autoMerge=false (the operator's epic opt-out), a
    // dependency, and the epic root. `convergeOnly=true` is the legacy inverse of autoMerge=false.
    const res = await submitPr(
      data, engine,
      { repo: "owner/repo", number: 90, url: "https://github.com/owner/repo/pull/90", prKey: PR_KEY },
      ["owner/repo#89"], // dependsOn
      20, // maxRounds
      true, // convergeOnly (review-only)
      "owner/repo#1", // rootRequestKey = the epic
    );

    assertEquals((res as any).alreadyRunning, true, "the live loop is adopted, not duplicated");
    // Dependencies reconciled to this caller's set.
    const depRows = stores.pr_dependencies.rows as { pr_key: string; depends_on_key: string }[];
    assertEquals(depRows.map((d) => d.depends_on_key), ["owner/repo#89"], "the adopted loop takes on the caller's dependencies");
    // Lineage root coalesced onto the epic.
    assertEquals((stores.pull_requests.rows[0] as any).root_request_key, "owner/repo#1", "the adopted loop joins the epic's lineage");
    // Merge policy narrowed to review-only on BOTH the live loop's variables and the durable projection.
    assertEquals(
      setVarsCalls.some((c) => c.scopeKey === "PI-live" && c.variables.autoMerge === false && c.variables.convergeOnly === true),
      true,
      "the live loop's merge intent is narrowed to converge-only",
    );
    assertEquals((stores.pull_requests.rows[0] as any).merge_requested, 0, "the durable merge-policy projection is narrowed too");
  });
});

// The widening direction is deliberately NOT applied to a live loop: a review-only live loop adopted
// by an auto-merge caller keeps its converge-only intent (its `pr.finalize` already read it), so the
// operator's opt-out is never silently overridden.
test("submitPr adopting a live review-only loop does NOT widen it to auto-merge (#1007 F2)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#91";
    const live = {
      pr_key: PR_KEY, repo: "owner/repo", number: 91, status: "converging", process_key: "PI-live",
      root_request_key: "owner/repo#1", merge_requested: 0, converged_at: null,
    };
    const stores: Record<string, { rows: unknown[]; key: string }> = {
      pull_requests: { rows: [live], key: "pr_key" },
      escalations: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
      open: () => memOpen(stores),
    } as any;
    const setVarsCalls: unknown[] = [];
    const engine = {
      createInstance: () => Promise.resolve({ processInstanceKey: "PI-new" }),
      searchProcessInstances: () =>
        Promise.resolve([{ processInstanceKey: "PI-live", state: "ACTIVE", processDefinitionId: "convergence-loop" }]),
      setVariables: (req: unknown) => {
        setVarsCalls.push(req);
        return Promise.resolve({});
      },
    } as any;

    // An auto-merge caller adopts the review-only live loop.
    const res = await submitPr(
      data, engine,
      { repo: "owner/repo", number: 91, url: "https://github.com/owner/repo/pull/91", prKey: PR_KEY },
      [], 20, false, "owner/repo#1",
    );

    assertEquals((res as any).alreadyRunning, true);
    assertEquals(setVarsCalls.length, 0, "no setVariables — the live loop's review-only intent is preserved");
    assertEquals((stores.pull_requests.rows[0] as any).merge_requested, 0, "the durable projection stays review-only");
  });
});

// Issue #1125: a LEGACY live row (`merge_requested` NULL) resolves its merge intent through the same
// engine reader `/status` uses, so the adoption report's before/after autoMerge agrees with `/status`
// (not "unknown"), and the row is hydrated from the engine vars.
for (const [label, engineVars, expected] of [
  ["autoMerge var", { autoMerge: "false", humanApproval: "false" }, false],
  ["convergeOnly alias", { convergeOnly: "true", humanApproval: "false" }, false],
  ["autoMerge true", { autoMerge: "true", humanApproval: "false" }, true],
] as const) {
  test(`submitPr adopting a legacy live loop reports + hydrates the engine merge intent (${label}, #1125)`, async () => {
    await withGithubOff(async () => {
      const PR_KEY = "owner/repo#92";
      const live = {
        pr_key: PR_KEY, repo: "owner/repo", number: 92, status: "converging", process_key: "PI-legacy",
        root_request_key: "owner/repo#1", merge_requested: null, converged_at: null,
      };
      const stores: Record<string, { rows: unknown[]; key: string }> = {
        pull_requests: { rows: [live], key: "pr_key" },
        escalations: { rows: [], key: "id" },
        pr_dependencies: { rows: [], key: "pr_key" },
      };
      const data = {
        table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
        open: () => memOpen(stores as any),
      } as any;
      const vars: Record<string, string> = engineVars;
      const engine = {
        createInstance: () => Promise.reject(new Error("a live PR is adopted, never re-created")),
        searchProcessInstances: () =>
          Promise.resolve([{ processInstanceKey: "PI-legacy", state: "ACTIVE", processDefinitionId: "convergence-loop" }]),
        searchVariables: ({ name }: { name: string }) =>
          Promise.resolve(
            name in vars ? [{ name, processInstanceKey: "PI-legacy", scopeKey: "PI-legacy", value: vars[name] }] : [],
          ),
        setVariables: () => Promise.resolve({}),
      } as any;

      // A caller whose intent matches the engine's (so no narrowing/widening muddies the report).
      const res: any = await submitPr(
        data, engine,
        { repo: "owner/repo", number: 92, url: "https://github.com/owner/repo/pull/92", prKey: PR_KEY },
        [], 20, !expected, "owner/repo#1",
      );

      assertEquals(res.alreadyRunning, true);
      assertEquals(res.adoption.before.autoMerge, expected, "before reports the engine intent, not unknown");
      assertEquals(res.adoption.after.autoMerge, expected, "after reports the engine intent, not unknown");
      assertEquals((stores.pull_requests.rows[0] as any).merge_requested, expected ? 1 : 0, "the legacy row is hydrated");
    });
  });
}

// Round-3 hardening (issue #1007 review): adoption must never CLEAR a dependency another channel
// recorded — a `Depends-on:` PR-body line or a `pr.record-dependency` edge survives a caller whose
// `dependsOn` omits it. The adopted loop's dep set is the UNION, so a repeated submission can never
// drop a prerequisite and let the PR merge early.
test("submitPr adopting a live loop UNIONS dependencies — body and recorded blockers survive (#1007 round 3)", async () => {
  const PR_KEY = "owner/repo#92";
  const live = {
    pr_key: PR_KEY, repo: "owner/repo", number: 92, status: "converging", process_key: "PI-live",
    root_request_key: null, merge_requested: 1, converged_at: null,
  };
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [live], key: "pr_key" },
    escalations: { rows: [], key: "id" },
    // A blocker a merge-stage agent discovered earlier via pr.record-dependency.
    pr_dependencies: { rows: [{ pr_key: PR_KEY, depends_on_key: "owner/repo#77", created_at: "2026-01-01" }], key: "pr_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
  const engine = {
    createInstance: () => Promise.resolve({ processInstanceKey: "PI-new" }),
    searchProcessInstances: () =>
      Promise.resolve([{ processInstanceKey: "PI-live", state: "ACTIVE", processDefinitionId: "convergence-loop" }]),
    setVariables: () => Promise.resolve({}),
  } as any;
  // The PR body declares a `Depends-on:` ref the caller's dependsOn omits.
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "tok";
  const prevFetch = globalThis.fetch;
  globalThis.fetch = ((url: string | URL | Request) => {
    const u = String(url);
    if (u.includes("/pulls/92")) {
      return Promise.resolve(new Response(JSON.stringify({
        title: "t", head: { ref: "feat" }, base: { ref: "main" }, body: "Depends-on: owner/repo#88",
      }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  }) as typeof fetch;
  try {
    const res = await submitPr(
      data, engine,
      { repo: "owner/repo", number: 92, url: "https://github.com/owner/repo/pull/92", prKey: PR_KEY },
      ["owner/repo#99"], // the caller's own dep
      20, false, "owner/repo#1",
    );
    assertEquals((res as any).alreadyRunning, true);
    const got = (stores.pr_dependencies.rows as { depends_on_key: string }[]).map((d) => d.depends_on_key).sort();
    assertEquals(got, ["owner/repo#77", "owner/repo#88", "owner/repo#99"],
      "the recorded edge, the body-declared edge, and the caller's edge all survive");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode !== undefined) process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    else delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    if (prevTok !== undefined) process.env["GITHUB_TOKEN"] = prevTok;
    else delete process.env["GITHUB_TOKEN"];
  }
});

// Round-3 hardening (issue #1007 review): an operator-started loop SELF-ROOTS on its prKey
// (`effectiveRoot` below), so a NULL-only adoption condition left it outside the epic's lineage.
// A self-rooted loop is adoptable; a loop rooted at a DIFFERENT request is not re-parented.
test("submitPr adopting a SELF-ROOTED live loop re-roots it onto the epic (#1007 round 3)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#93";
    const live = {
      pr_key: PR_KEY, repo: "owner/repo", number: 93, status: "converging", process_key: "PI-live",
      root_request_key: PR_KEY, merge_requested: 1, converged_at: null, // self-rooted, as effectiveRoot stamps
    };
    const stores: Record<string, { rows: unknown[]; key: string }> = {
      pull_requests: { rows: [live], key: "pr_key" },
      escalations: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
      open: () => memOpen(stores),
    } as any;
    const engine = {
      createInstance: () => Promise.resolve({ processInstanceKey: "PI-new" }),
      searchProcessInstances: () =>
        Promise.resolve([{ processInstanceKey: "PI-live", state: "ACTIVE", processDefinitionId: "convergence-loop" }]),
      setVariables: () => Promise.resolve({}),
    } as any;

    const res = await submitPr(
      data, engine,
      { repo: "owner/repo", number: 93, url: "https://github.com/owner/repo/pull/93", prKey: PR_KEY },
      [], 20, false, "owner/repo#1",
    );
    assertEquals((res as any).alreadyRunning, true);
    assertEquals((stores.pull_requests.rows[0] as any).root_request_key, "owner/repo#1", "a self-rooted loop joins the adopting epic");
  });
});

test("submitPr adopting a loop rooted at ANOTHER request keeps that root (#1007 round 3)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#94";
    const live = {
      pr_key: PR_KEY, repo: "owner/repo", number: 94, status: "converging", process_key: "PI-live",
      root_request_key: "owner/repo#2", merge_requested: 1, converged_at: null, // another epic's member
    };
    const stores: Record<string, { rows: unknown[]; key: string }> = {
      pull_requests: { rows: [live], key: "pr_key" },
      escalations: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
      open: () => memOpen(stores),
    } as any;
    const engine = {
      createInstance: () => Promise.resolve({ processInstanceKey: "PI-new" }),
      searchProcessInstances: () =>
        Promise.resolve([{ processInstanceKey: "PI-live", state: "ACTIVE", processDefinitionId: "convergence-loop" }]),
      setVariables: () => Promise.resolve({}),
    } as any;

    const res = await submitPr(
      data, engine,
      { repo: "owner/repo", number: 94, url: "https://github.com/owner/repo/pull/94", prKey: PR_KEY },
      [], 20, false, "owner/repo#1",
    );
    assertEquals((res as any).alreadyRunning, true);
    assertEquals((stores.pull_requests.rows[0] as any).root_request_key, "owner/repo#2", "a loop under another epic is not re-parented");
  });
});

// Per-request review-only override: `submitPr` carries `convergeOnly` onto the convergence
// instance so `pr.finalize` can stop at `converged` without handing off to the merge-loop. Default
// false (so the global auto-merge default governs); true when the caller pins review-only.
function captureConvergeOnly() {
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [], key: "pr_key" },
    escalations: { rows: [], key: "id" },
    pr_dependencies: { rows: [], key: "pr_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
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

test("submitPr threads convergeOnly=true onto the instance as a process variable", async () => {
  await withGithubOff(async () => {
    const { data, engine, get } = captureConvergeOnly();
    await submitPr(
      data,
      engine,
      { repo: "owner/repo", number: 8, url: "https://github.com/owner/repo/pull/8", prKey: "owner/repo#8" },
      [],
      20,
      true,
    );
    assertEquals(get(), true);
  });
});

test("submitPr defaults convergeOnly to false so the global auto-merge default governs", async () => {
  await withGithubOff(async () => {
    const { data, engine, get } = captureConvergeOnly();
    await submitPr(data, engine, {
      repo: "owner/repo",
      number: 9,
      url: "https://github.com/owner/repo/pull/9",
      prKey: "owner/repo#9",
    });
    assertEquals(get(), false);
  });
});

// Issue #916: the loop must ALSO carry the POSITIVE `autoMerge` variable — an operator searching a
// live convergence loop's variables for `autoMerge` previously found nothing (only the inverted
// `convergeOnly`), and concluded auto-merge had been dropped. `submitPr` seeds both, keeping them
// consistent: `autoMerge` is canonical, `convergeOnly` its inverse mirror for in-flight compat.
test("submitPr seeds the positive autoMerge variable alongside the convergeOnly mirror (issue #916)", async () => {
  await withGithubOff(async () => {
    const pr = (n: number) => ({ repo: "owner/repo", number: n, url: `https://github.com/owner/repo/pull/${n}`, prKey: `owner/repo#${n}` });
    // Legacy positional form: convergeOnly=true ⇒ autoMerge=false (both seeded, consistent).
    const legacy = captureVars();
    await submitPr(legacy.data, legacy.engine, pr(30), [], 20, true);
    assertEquals(legacy.get()?.autoMerge, false);
    assertEquals(legacy.get()?.convergeOnly, true);
    // Default (no override): merge intent on — the global default governs.
    const dflt = captureVars();
    await submitPr(dflt.data, dflt.engine, pr(31));
    assertEquals(dflt.get()?.autoMerge, true);
    assertEquals(dflt.get()?.convergeOnly, false);
    // The positive trailing form wins over the legacy alias when both are supplied.
    const both = captureVars();
    await submitPr(both.data, both.engine, pr(32), [], 20, true, null, false, false, true);
    assertEquals(both.get()?.autoMerge, true);
    assertEquals(both.get()?.convergeOnly, false);
  });
});

// #796 auto-ack budget seeding: `submitPr` is the ONLY production write that makes the retry budget
// available to a fresh convergence instance — the engine behaviour tests seed `ackRetryRound` /
// `ackRetryMax` directly and never exercise `submitPr`, so a regression dropping or misconfiguring
// this seed would leave deployed loops on the escalation default while every added behaviour test
// still passes. Assert both the initial counter and the configured max propagate onto the instance.
function captureVars() {
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [], key: "pr_key" },
    escalations: { rows: [], key: "id" },
    pr_dependencies: { rows: [], key: "pr_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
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

test("submitPr seeds the #796 auto-ack budget onto the instance (ackRetryRound=0, ackRetryMax=MAX_ACK_RETRIES)", async () => {
  await withGithubOff(async () => {
    const { data, engine, get } = captureVars();
    await submitPr(data, engine, {
      repo: "owner/repo",
      number: 10,
      url: "https://github.com/owner/repo/pull/10",
      prKey: "owner/repo#10",
    });
    const vars = get();
    assertEquals(vars?.ackRetryRound, 0);
    assertEquals(vars?.ackRetryMax, MAX_ACK_RETRIES);
  });
});

test("submitPr seeds the #844 adversarial-review budget (advPass=0, advMax=MAX_ADVERSARIAL_PASSES)", async () => {
  await withGithubOff(async () => {
    const { data, engine, get } = captureVars();
    await submitPr(data, engine, {
      repo: "owner/repo",
      number: 14,
      url: "https://github.com/owner/repo/pull/14",
      prKey: "owner/repo#14",
    });
    const vars = get();
    assertEquals(vars?.advPass, 0);
    assertEquals(vars?.advMax, MAX_ADVERSARIAL_PASSES);
  });
});

test("submitPr seeds humanApproval (issue #826), pinned off for a converge-only run that never merges", async () => {
  await withGithubOff(async () => {
    const pr = (n: number) => ({ repo: "owner/repo", number: n, url: `https://github.com/owner/repo/pull/${n}`, prKey: `owner/repo#${n}` });
    const merging = captureVars();
    await submitPr(merging.data, merging.engine, pr(11), [], 20, false, null, true);
    assertEquals(merging.get()?.humanApproval, true);
    const convergeOnly = captureVars();
    await submitPr(convergeOnly.data, convergeOnly.engine, pr(12), [], 20, true, null, true);
    assertEquals(convergeOnly.get()?.humanApproval, false);
    const unset = captureVars();
    await submitPr(unset.data, unset.engine, pr(13));
    assertEquals(unset.get()?.humanApproval, false);
  });
});

// Adoption (issue #826, Copilot review): `submitPr` returns `alreadyRunning` for a PR whose loop is
// live, so a gated caller adopting an UNGATED loop would inherit its auto-merge. `humanApproval` is
// monotonic: the gated caller narrows the live loop (idempotent, so a retry against its own gated loop
// is a no-op). A PR already finalized (`converged_at` set) is past its approval point: `startMerge`
// re-pointed its `process_key` at the LIVE merge-loop, which must never be written to.
function adoptLoop(status: string, loopState: string, convergedAt: string | null = null) {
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
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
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

test("a gated submitPr stamps an OUTSTANDING approval matching the engine seed (PR #950 review)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores, vars } = captureRoot();
    await submitPr(
      data,
      engine,
      { repo: "owner/repo", number: 25, url: "https://github.com/owner/repo/pull/25", prKey: "owner/repo#25" },
      [],
      20,
      false,
      null,
      true, // humanApproval
    );
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.merge_human_approval, vars()?.humanApproval === true ? 1 : 0, "projection agrees with the engine seed");
    assertEquals(pr.merge_human_approval, 1, "a gated run projects the outstanding gate");
  });
});

test("a gated submitPr adopting a live loop narrows it to humanApproval (issue #826)", async () => {
  await withGithubOff(async () => {
    const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
    const live = adoptLoop("converging", "ACTIVE");
    assertEquals(adoptHead(await submitPr(live.data, live.engine, pr, [], 20, false, null, true)), { prKey: pr.prKey, alreadyRunning: true });
    assertEquals(live.narrowed, [{ scopeKey: "PI-LOOP", variables: { humanApproval: true } }]);

    const ungated = adoptLoop("converging", "ACTIVE");
    await submitPr(ungated.data, ungated.engine, pr);
    assertEquals(ungated.narrowed, [], "an ungated adopter leaves the loop's mode alone");

    const convergeOnly = adoptLoop("converging", "ACTIVE");
    await submitPr(convergeOnly.data, convergeOnly.engine, pr, [], 20, true, null, true);
    // F2 (#1007 review): a converge-only adopter never GATES (no humanApproval — it won't merge), but it
    // DOES narrow the adopted loop's merge policy to converge-only so the operator's opt-out wins over
    // the loop's stale auto-merge. That is a separate write from the humanApproval gate.
    assertEquals(
      convergeOnly.narrowed,
      [{ scopeKey: "PI-LOOP", variables: { autoMerge: false, convergeOnly: true } }],
      "a converge-only adopter narrows the merge policy (no humanApproval gate)",
    );

    const merging = adoptLoop("waiting_deps", "ACTIVE", "2026-01-01T00:00:00.000Z");
    assertEquals(adoptHead(await submitPr(merging.data, merging.engine, pr, [], 20, false, null, true)), { prKey: pr.prKey, alreadyRunning: true });
    assertEquals(merging.narrowed, [], "the live merge-loop of a finalized PR is never written to");

    const ended = adoptLoop("converging", "COMPLETED");
    await submitPr(ended.data, ended.engine, pr, [], 20, false, null, true);
    assertEquals(ended.narrowed, [], "a loop the engine no longer reports running is left alone");
  });
});

// Issue #1140: `--autoMerge=false` against a loop already in its MERGE stage (converged, `process_key`
// re-pointed at the merge-loop, which reads no merge-intent variable) must withdraw merge intent on the
// durable projection that /status, the merge poller and the land-time worker read — camunda-schema-
// bundler#67 answered "reconciled" yet kept `merge.effective=true` and merged.
test("a review-only adopter withdraws merge intent from a loop in its merge stage (issue #1140)", async () => {
  await withGithubOff(async () => {
    const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
    const merging = adoptLoop("waiting_merge", "ACTIVE", "2026-01-01T00:00:00.000Z");
    const rows = merging.data.table("pull_requests", "pr_key") as any;
    await rows.update(pr.prKey, { merge_requested: 1 });
    assertEquals(adoptHead(await submitPr(merging.data, merging.engine, pr, [], 20, false, null, false, false, false)), { prKey: pr.prKey, alreadyRunning: true });
    assertEquals((await rows.get(pr.prKey))?.merge_requested, 0, "merge intent withdrawn on the merge stage");
    assertEquals(merging.narrowed, [], "the merge-loop instance itself is not written to");
    assertEquals((await rows.get(pr.prKey))?.auto_resolve_escalations ?? 0, 0, "the steward opt-in is untouched");

    // A plain resubmit (no explicit autoMerge) does NOT release the hold; an explicit autoMerge=true does.
    await submitPr(merging.data, merging.engine, pr);
    assertEquals((await rows.get(pr.prKey))?.merge_requested, 0, "an implicit default never releases the hold");
    // An INHERITED autoMerge=true from an automated caller (e.g. a resumed delivery connector) must not.
    await submitPr(merging.data, merging.engine, pr, [], 20, false, null, false, false, true);
    assertEquals((await rows.get(pr.prKey))?.merge_requested, 0, "inherited autoMerge=true never releases the hold");
    await submitPr(merging.data, merging.engine, pr, [], 20, false, null, false, false, true, null, null, null, null, true);
    assertEquals((await rows.get(pr.prKey))?.merge_requested, 1, "an operator's explicit autoMerge=true releases the hold");
  });
});

// PR #1314 review: adopting with a dependency waits on the PR's dependency lock (`unionDependencies`),
// which the land-time `pr.merge` worker holds through landing. The hold must be applied BEFORE that
// wait, so a worker still holding the lock re-reads `merge_requested = 0` at its late intent checks.
test("a review-only adopter applies the merge-stage hold before waiting on the dependency lock (issue #1140)", async () => {
  await withGithubOff(async () => {
    const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
    const merging = adoptLoop("waiting_merge", "ACTIVE", "2026-01-01T00:00:00.000Z");
    const rows = merging.data.table("pull_requests", "pr_key") as any;
    await rows.update(pr.prKey, { merge_requested: 1 });
    let release: () => void = () => {};
    let seenByWorker: unknown;
    const worker = withDependencyLock(pr.prKey, async () => {
      await new Promise<void>((r) => (release = r));
      seenByWorker = (await rows.get(pr.prKey))?.merge_requested;
    });
    const adopting = submitPr(merging.data, merging.engine, pr, ["owner/repo#15"], 20, false, null, false, false, false);
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    assertEquals((await rows.get(pr.prKey))?.merge_requested, 0, "hold applied while the merge worker holds the lock");
    release();
    await worker;
    assertEquals(adoptHead(await adopting), { prKey: pr.prKey, alreadyRunning: true });
    assertEquals(seenByWorker, 0, "the lock-holding worker's late intent check sees the withdrawal");
  });
});

// PR #1311 review: a legacy merge-stage row (`max_rounds` NULL) pays a reporting-only engine read of
// `maxRounds`. That read must never delay the withdrawal: the land-time intent check runs while it is
// still pending and must already see `merge_requested = 0`.
test("a review-only adopter withdraws merge intent before awaiting deferred legacy reporting reads (issue #1125)", async () => {
  await withGithubOff(async () => {
    const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
    const merging = adoptLoop("waiting_merge", "ACTIVE", "2026-01-01T00:00:00.000Z");
    const rows = merging.data.table("pull_requests", "pr_key") as any;
    await rows.update(pr.prKey, { merge_requested: 1, max_rounds: null });
    let release: () => void = () => {};
    let reads = 0;
    (merging.engine as any).searchVariables = async (q: any) => {
      reads++;
      await new Promise<void>((r) => (release = r));
      return q.name === "maxRounds" ? [{ name: "maxRounds", processInstanceKey: q.processInstanceKey, scopeKey: q.processInstanceKey, value: "7" }] : [];
    };
    const adopting = submitPr(merging.data, merging.engine, pr, [], 20, false, null, false, false, false);
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    assertEquals(reads > 0, true, "the reporting read is in flight");
    assertEquals((await rows.get(pr.prKey))?.merge_requested, 0, "land-time intent check sees the withdrawal while the read is pending");
    release();
    const res: any = await adopting;
    assertEquals(adoptHead(res), { prKey: pr.prKey, alreadyRunning: true });
    assertEquals(res.adoption.before.maxRoundsSource, "legacy-engine", "the report still carries the pre-withdrawal engine budget");
    assertEquals(res.adoption.before.maxRounds, 7);
  });
});

// PR #1311 review: a LEGACY convergence-stage row (`merge_requested` NULL) awaits its reporting-only
// merge-intent read before narrowing. That wait must happen under the owner's policy lock, so a
// concurrent `pr.finalize` (which takes the same lock for its policy read + merge handoff) cannot hand
// off with `merge_requested = 1` in the gap and land before the withdrawal.
test("a legacy convergence-stage withdrawal holds the policy lock across its reporting read (issue #1125)", async () => {
  await withGithubOff(async () => {
    const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
    const loop = adoptLoop("converging", "ACTIVE");
    const rows = loop.data.table("pull_requests", "pr_key") as any;
    await rows.update(pr.prKey, { merge_requested: null, max_rounds: 20 });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let reads = 0;
    (loop.engine as any).searchVariables = async (q: any) => {
      reads++;
      await gate;
      return q.name === "autoMerge" ? [{ name: "autoMerge", processInstanceKey: "PI-LOOP", scopeKey: "PI-LOOP", value: "true" }] : [];
    };
    const adopting = submitPr(loop.data, loop.engine, pr, [], 20, false, null, false, false, false);
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    assertEquals(reads > 0, true, "the legacy reporting read is in flight");
    // A concurrent finalize takes the owner's policy lock and reads the intent for its handoff.
    let seenByFinalize: unknown = "not-run";
    const finalize = withMergePolicyLock("PI-LOOP", async () => {
      seenByFinalize = (await rows.get(pr.prKey))?.merge_requested;
    });
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    assertEquals(seenByFinalize, "not-run", "finalize cannot hand off while the withdrawal holds the lock");
    release();
    await adopting;
    await finalize;
    assertEquals(seenByFinalize, 0, "finalize's policy read sees the withdrawal");
  });
});

// PR #1314 review: adoption racing the finalize handoff (`startMerge` re-pointed `process_key` to the
// merge loop but `converged_at` is not stamped yet) must retry and still apply the hold, never answer
// "reconciled" with the hold silently skipped.
test("a review-only adopter mid-finalize-handoff retries until the merge-stage hold lands (issue #1140)", async () => {
  await withGithubOff(async () => {
    const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
    const loop = adoptLoop("waiting_merge", "ACTIVE", null);
    const rows = loop.data.table("pull_requests", "pr_key") as any;
    await rows.update(pr.prKey, { merge_requested: 1 });
    let searches = 0;
    loop.engine.searchProcessInstances = async () => {
      searches++;
      // The handoff completes while the adopter is reading: the owner is the merge loop.
      await rows.update(pr.prKey, { converged_at: "2026-01-01T00:00:00.000Z" });
      return [{ processInstanceKey: "PI-LOOP", state: "ACTIVE", processDefinitionId: "merge-loop" }];
    };
    assertEquals(adoptHead(await submitPr(loop.data, loop.engine, pr, [], 20, false, null, false, false, false)), { prKey: pr.prKey, alreadyRunning: true });
    assertEquals(searches >= 1, true);
    assertEquals((await rows.get(pr.prKey))?.merge_requested, 0, "hold applied on the merge stage after the handoff");
  });
});

// PR #1314 review: the handoff can complete BETWEEN the row read and the engine lookup, so the captured
// convergence instance reads COMPLETED while the row already belongs to a live merge loop. A terminal
// owner must only settle when ownership is unchanged; otherwise re-read and apply the merge-stage hold.
test("a terminal convergence owner after a completed handoff re-reads and applies the merge-stage hold (issue #1140)", async () => {
  await withGithubOff(async () => {
    const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
    const loop = adoptLoop("waiting_merge", "ACTIVE", null);
    const rows = loop.data.table("pull_requests", "pr_key") as any;
    await rows.update(pr.prKey, { merge_requested: 1 });
    const oldKey = (await rows.get(pr.prKey)).process_key;
    loop.engine.searchProcessInstances = async () => {
      await rows.update(pr.prKey, { process_key: "PI-MERGE", converged_at: "2026-01-01T00:00:00.000Z" });
      return [{ processInstanceKey: oldKey, state: "COMPLETED", processDefinitionId: "convergence-loop" }];
    };
    assertEquals(adoptHead(await submitPr(loop.data, loop.engine, pr, [], 20, false, null, false, false, false)), { prKey: pr.prKey, alreadyRunning: true });
    assertEquals((await rows.get(pr.prKey))?.merge_requested, 0, "hold applied to the new merge-loop owner");
  });
});

// Steward opt-in is monotonic too (issue #889 review): an opted-in caller adopting a live loop widens
// the durable subject row to opted-in (the steward reads `auto_resolve_escalations` off the row, not a
// process variable), and a non-opted-in retry must never downgrade an already-opted-in row. This is
// safety-critical propagation — without it an opted-in adopter silently inherits a non-opted-in loop and
// its escalations stay human-only. These pin both directions of the monotonic write at service.ts.
test("steward opt-in adoption is monotonic: an opted-in adopter upgrades a live opted-out row (issue #889)", async () => {
  await withGithubOff(async () => {
    const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
    // Live loop started WITHOUT the opt-in (auto_resolve_escalations unset → 0).
    const live = adoptLoop("converging", "ACTIVE");
    // An opted-in adopter (autoResolveEscalations = true, the 9th arg) must widen the row to opted-in.
    const adopted = await submitPr(live.data, live.engine, pr, [], 20, false, null, false, true);
    assertEquals(adoptHead(adopted), { prKey: pr.prKey, alreadyRunning: true });
    assertEquals((adopted as any).autoResolveEscalationsAdopted, true);
    const row = (await live.data.table("pull_requests", "pr_key").get(pr.prKey)) as { auto_resolve_escalations?: number } | null;
    assertEquals(row?.auto_resolve_escalations, 1, "opted-in adopter upgrades the live row to opted-in");
  });
});

test("steward opt-in adoption never downgrades: an opted-out retry leaves an opted-in row alone (issue #889)", async () => {
  await withGithubOff(async () => {
    const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
    // Live loop already opted in.
    const live = adoptLoop("converging", "ACTIVE");
    (live.data.table("pull_requests", "pr_key") as any).update(pr.prKey, { auto_resolve_escalations: 1 });
    // A non-opted-in adopter (autoResolveEscalations = false) must NOT clear the existing opt-in.
    assertEquals(adoptHead(await submitPr(live.data, live.engine, pr, [], 20, false, null, false, false)), { prKey: pr.prKey, alreadyRunning: true });
    const row = (await live.data.table("pull_requests", "pr_key").get(pr.prKey)) as { auto_resolve_escalations?: number } | null;
    assertEquals(row?.auto_resolve_escalations, 1, "an opted-out retry never downgrades an opted-in row");
  });
});

// PR #1371 review: with the project default ON, a resubmission that OMITS the field must not widen a live
// loop's explicit opt-out (or a loop with no recorded source — fail closed); it widens only a loop whose
// 0 itself came from the default.
test("default-derived adoption never overrides a live loop's explicit opt-out (issue #1357)", async () => {
  const prev = process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
  process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = "true";
  try {
    await withGithubOff(async () => {
      const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
      for (const [recorded, expected] of [["explicit", 0], [null, 0], ["default", 1]] as const) {
        const live = adoptLoop("converging", "ACTIVE");
        if (recorded != null) {
          await (live.data.table("auto_resolve_escalations_sources", "subject_key") as any).insert({ subject_key: `pr:${pr.prKey}`, source: recorded, updated_at: "t" });
        }
        const r: any = await submitPr(live.data, live.engine, pr, [], 20, false, null, false, undefined);
        const row = (await live.data.table("pull_requests", "pr_key").get(pr.prKey)) as { auto_resolve_escalations?: number } | null;
        assertEquals(row?.auto_resolve_escalations ?? 0, expected, `recorded=${recorded}`);
        // The adoption warning reads this ACTUAL outcome, not the raw (omitted) request field.
        assertEquals(r.autoResolveEscalationsAdopted === true, expected === 1, `recorded=${recorded}`);
      }
    });
  } finally {
    if (prev === undefined) delete process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
    else process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = prev;
  }
});

// PR #1371 review: an explicit `false` onto a live loop whose 0 came from the default records explicit
// provenance, so a later omitted-field resubmission with the default ON cannot widen it.
test("a same-value explicit opt-out on a default-derived live loop persists explicit provenance (PR #1371)", async () => {
  const prev = process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
  try {
    await withGithubOff(async () => {
      const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
      const live = adoptLoop("converging", "ACTIVE");
      const sources = live.data.table("auto_resolve_escalations_sources", "subject_key") as any;
      await sources.insert({ subject_key: `pr:${pr.prKey}`, source: "default", updated_at: "t" });
      process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = "false";
      await submitPr(live.data, live.engine, pr, [], 20, false, null, false, false);
      assertEquals((await sources.get(`pr:${pr.prKey}`))?.source, "explicit");
      process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = "true";
      await submitPr(live.data, live.engine, pr, [], 20, false, null, false, undefined);
      const row = (await live.data.table("pull_requests", "pr_key").get(pr.prKey)) as { auto_resolve_escalations?: number } | null;
      assertEquals(row?.auto_resolve_escalations ?? 0, 0, "the explicit opt-out survives a default-on resubmission");
    });
  } finally {
    if (prev === undefined) delete process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
    else process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = prev;
  }
});

test("human approval is pinned off when NANO_PR_AUTO_MERGE is off — the PR never merges (issue #826)", async () => {
  // `AUTO_MERGE` is read once at import, so load a fresh copy of the module under the env.
  const prev = process.env["NANO_PR_AUTO_MERGE"];
  process.env["NANO_PR_AUTO_MERGE"] = "0";
  try {
    const mod: typeof import("./service.ts") = await import(`./service.ts?autoMergeOff=${Date.now()}`);
    await withGithubOff(async () => {
      const fresh = captureVars();
      const pr15 = { repo: "owner/repo", number: 15, url: "https://github.com/owner/repo/pull/15", prKey: "owner/repo#15" };
      await mod.submitPr(fresh.data, fresh.engine, pr15, [], 20, false, null, true);
      assertEquals(fresh.get()?.humanApproval, false, "no approval task for a merge that never happens");

      const live = adoptLoop("converging", "ACTIVE");
      const pr14 = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
      await mod.submitPr(live.data, live.engine, pr14, [], 20, false, null, true);
      assertEquals(live.narrowed, [], "nor is an adopted loop narrowed");
    });
  } finally {
    if (prev === undefined) delete process.env["NANO_PR_AUTO_MERGE"];
    else process.env["NANO_PR_AUTO_MERGE"] = prev;
  }
});

// Lineage threading (issue #245): `submitPr` persists the origin `root_request_key` on the PR row
// and carries it onto the convergence instance; `startMerge` reads it back off the row onto the
// merge instance. A human/webhook submit that supplies no root self-roots on the `pr_key` (its own
// root), and a resubmit that omits the root must not clobber a root already learned.
function captureRoot() {
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [], key: "pr_key" },
    escalations: { rows: [], key: "id" },
    pr_dependencies: { rows: [], key: "pr_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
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

test("submitPr persists root_request_key and threads it onto the convergence instance", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores, get } = captureRoot();
    await submitPr(
      data,
      engine,
      { repo: "owner/repo", number: 8, url: "https://github.com/owner/repo/pull/8", prKey: "owner/repo#8" },
      [],
      20,
      false,
      "owner/repo#1",
    );
    assertEquals(get(), "owner/repo#1");
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.root_request_key, "owner/repo#1");
  });
});

test("submitPr self-roots root_request_key on the pr_key for a human/webhook submit (its own root)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores, get } = captureRoot();
    await submitPr(data, engine, {
      repo: "owner/repo",
      number: 9,
      url: "https://github.com/owner/repo/pull/9",
      prKey: "owner/repo#9",
    });
    assertEquals(get(), "owner/repo#9");
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.root_request_key, "owner/repo#9");
  });
});

test("submitPr resubmit does not clobber an already-learned root when omitted", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores, get } = captureRoot();
    (stores.pull_requests.rows as unknown[]).push({
      pr_key: "owner/repo#8",
      repo: "owner/repo",
      number: 8,
      url: "https://github.com/owner/repo/pull/8",
      status: "abandoned", // terminal -> re-open path
      current_round: 3,
      root_request_key: "owner/repo#1",
    });
    await submitPr(data, engine, {
      repo: "owner/repo",
      number: 8,
      url: "https://github.com/owner/repo/pull/8",
      prKey: "owner/repo#8",
    });
    assertEquals(get(), "owner/repo#1", "resubmit re-threads the learned root");
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.root_request_key, "owner/repo#1");
  });
});

test("startMerge reads root_request_key off the PR row onto the merge instance", async () => {
  await withGithubOff(async () => {
    const { data, engine, get } = captureRoot();
    await submitPr(
      data,
      engine,
      { repo: "owner/repo", number: 8, url: "https://github.com/owner/repo/pull/8", prKey: "owner/repo#8" },
      [],
      20,
      false,
      "owner/repo#1",
    );
    await startMerge(data, engine, {
      repo: "owner/repo",
      number: 8,
      url: "https://github.com/owner/repo/pull/8",
      prKey: "owner/repo#8",
      round: 2,
    });
    assertEquals(get(), "owner/repo#1");
  });
});

test("startMerge reads the CURRENT root at create time, not the one captured during preparation (issue #1366 review)", async () => {
  await withGithubOff(async () => {
    const { data, engine, get } = captureRoot();
    const pr = { repo: "owner/repo", number: 8, url: "https://github.com/owner/repo/pull/8", prKey: "owner/repo#8" };
    await submitPr(data, engine, pr, [], 20, false, "owner/repo#1");
    const prep = await prepareMergeStart(data, engine, { ...pr, round: 2 });
    // An epic adoption re-roots the owner while preparation's GitHub read was in flight.
    await data.table("pull_requests", "pr_key").update(pr.prKey, { root_request_key: "owner/repo#99" });
    await startMerge(data, engine, { ...pr, round: 2 }, prep);
    assertEquals(get(), "owner/repo#99");
  });
});

test("prepareMergeStart is side-effect-free: a tokenless row's abandon token is persisted only at create, and a replacement's token wins (issue #1366 review)", async () => {
  await withGithubOff(async () => {
    const { data, engine, vars } = captureRoot();
    const pr = { repo: "owner/repo", number: 8, url: "https://github.com/owner/repo/pull/8", prKey: "owner/repo#8" };
    await submitPr(data, engine, pr, [], 20, false, "owner/repo#1");
    const table = data.table("pull_requests", "pr_key");
    await table.update(pr.prKey, { abandon_token: null });
    const prep = await prepareMergeStart(data, engine, { ...pr, round: 2 });
    // biome-ignore lint/plugin: test read of the data-layer row shape
    const tokenOf = async () => ((await table.get(pr.prKey)) as { abandon_token?: string | null } | undefined)?.abandon_token ?? null;
    assertEquals(await tokenOf(), null);
    // A replacement run seeds its own token while the stale preparation was in flight.
    await table.update(pr.prKey, { abandon_token: "replacement-token" });
    await startMerge(data, engine, { ...pr, round: 2 }, prep);
    assertEquals(await tokenOf(), "replacement-token");
    assertEquals(String(vars()?.abandonUrl ?? "").includes("replacement-token"), true);
  });
});

test("startMerge seeds the merge-policy triple so /status needs no per-instance probes (PR #937)", async () => {
  await withGithubOff(async () => {
    const { data, engine, vars } = captureRoot();
    await startMerge(data, engine, {
      repo: "owner/repo",
      number: 9,
      url: "https://github.com/owner/repo/pull/9",
      prKey: "owner/repo#9",
      round: 1,
    });
    const seeded = vars() ?? {};
    assertEquals([seeded.autoMerge, seeded.convergeOnly, seeded.humanApproval], [true, false, false]);
  });
});

// ── Issue #947: the durable merge-policy projection the writers stamp ────────────────────────────
// `/status` serves the merge policy off the `pull_requests` row (zero engine reads) — these pin the
// writer side of that contract: every path that KNOWS the policy must stamp it.

test("submitPr stamps the merge-policy projection on the row (insert path)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores } = captureRoot();
    await submitPr(data, engine, {
      repo: "owner/repo",
      number: 21,
      url: "https://github.com/owner/repo/pull/21",
      prKey: "owner/repo#21",
    });
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.merge_requested, 1, "the default submit requests the merge");
    assertEquals(pr.merge_human_approval, 0, "an ungated run mirrors the engine seed humanApproval:false (PR #950 review)");
  });
});

test("submitPr stamps a review-only intent as merge_requested 0 (convergeOnly)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores } = captureRoot();
    await submitPr(
      data,
      engine,
      { repo: "owner/repo", number: 22, url: "https://github.com/owner/repo/pull/22", prKey: "owner/repo#22" },
      [],
      20,
      true, // convergeOnly
    );
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.merge_requested, 0, "a review-only run projects requested=false with no engine read");
    assertEquals(pr.merge_human_approval, 0, "no gate on a review-only run");
  });
});

test("submitPr reopen restamps the projection to the FRESH run's intent (run-scoped reset)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores } = captureRoot();
    (stores.pull_requests.rows as unknown[]).push({
      pr_key: "owner/repo#23",
      repo: "owner/repo",
      number: 23,
      url: "https://github.com/owner/repo/pull/23",
      status: "converged", // terminal -> reopen path
      current_round: 2,
      process_key: "PI-OLD",
      // The PRIOR run's projection: review-only, approval decided. A fresh default submit must
      // overwrite both — a carried-over stamp would misreport the new run's policy.
      merge_requested: 0,
      merge_human_approval: 0,
    });
    await submitPr(data, engine, {
      repo: "owner/repo",
      number: 23,
      url: "https://github.com/owner/repo/pull/23",
      prKey: "owner/repo#23",
    });
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.merge_requested, 1, "the fresh run's intent wins");
    assertEquals(pr.merge_human_approval, 0, "the approval state mirrors the fresh ungated seed");
  });
});

test("a gated submitPr adopting a live loop stamps merge_human_approval on the row (issue #947)", async () => {
  await withGithubOff(async () => {
    const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
    const live = adoptLoop("converging", "ACTIVE");
    await submitPr(live.data, live.engine, pr, [], 20, false, null, true);
    const row = (await live.data.table("pull_requests", "pr_key").get(pr.prKey)) as {
      merge_human_approval?: number | null;
      human_approval_submitted?: number | null;
    } | null;
    assertEquals(row?.merge_human_approval, 1, "the gate is mirrored onto the /status projection");
    assertEquals(row?.human_approval_submitted, 1, "adoption records the submitted gate for run lookup");

    const ungated = adoptLoop("converging", "ACTIVE");
    await submitPr(ungated.data, ungated.engine, pr);
    const ungatedRow = (await ungated.data.table("pull_requests", "pr_key").get(pr.prKey)) as {
      merge_human_approval?: number | null;
    } | null;
    assertEquals(ungatedRow?.merge_human_approval ?? null, null, "an ungated adopter leaves the projection undecided");
  });
});

test("a gated adopter never gates a merge-loop or a row re-pointed mid-handoff (PR #950 review)", async () => {
  await withGithubOff(async () => {
    const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
    // Variant 1: the key already resolves to the merge-loop (startMerge re-pointed it, converged_at unset).
    const merge = adoptLoop("converging", "ACTIVE");
    merge.engine.searchProcessInstances = () =>
      Promise.resolve([{ processInstanceKey: "PI-LOOP", state: "ACTIVE", processDefinitionId: "merge-loop" }]);
    await submitPr(merge.data, merge.engine, pr, [], 20, false, null, true);
    const mergeRow = (await merge.data.table("pull_requests", "pr_key").get(pr.prKey)) as any;
    assertEquals(mergeRow?.merge_human_approval ?? null, null, "merge-loop policy untouched");
    assertEquals(merge.narrowed.length, 0, "no humanApproval set on the merge-loop");
    // Variant 2: the handoff re-points the row between the engine read and the stamp.
    const race = adoptLoop("converging", "ACTIVE");
    race.engine.setVariables = async () => {
      const row = (await race.data.table("pull_requests", "pr_key").get(pr.prKey)) as any;
      row.process_key = "PI-MERGE";
      row.merge_human_approval = 0;
    };
    await submitPr(race.data, race.engine, pr, [], 20, false, null, true);
    const raceRow = (await race.data.table("pull_requests", "pr_key").get(pr.prKey)) as any;
    assertEquals(raceRow?.merge_human_approval, 0, "the handoff's merge-stage policy survives");
  });
});

test("startMerge stamps the merge-stage policy on the row (issue #947)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores } = captureRoot();
    (stores.pull_requests.rows as unknown[]).push({
      pr_key: "owner/repo#24",
      repo: "owner/repo",
      number: 24,
      url: "https://github.com/owner/repo/pull/24",
      status: "converged",
      current_round: 1,
      process_key: "PI-CONV",
      merge_requested: 1,
      merge_human_approval: 1, // the convergence-stage gate — decided by the merge hand-off
    });
    await startMerge(data, engine, {
      repo: "owner/repo",
      number: 24,
      url: "https://github.com/owner/repo/pull/24",
      prKey: "owner/repo#24",
      round: 1,
    });
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.merge_requested, 1, "a merge loop only starts for a requested merge");
    assertEquals(pr.merge_human_approval, 0, "…and an approved one — the gate is behind it");
  });
});

// ── Issue #956 review: the operator-steering TEXT is durable and survives the merge handoff ──────
// Copilot threads 4547353262 / 4547353302: the #956 projection carried only the boolean
// `custom_instructions` flag — the TEXT lived solely on the convergence instance's variables, so
// every re-enrollment path that re-enters `submitPr` without it (merge→reconvergence handoff,
// `handoffWaitingMergeToConvergence`, the poller's feature-delivery re-enroll) silently dropped the
// steering and reset the flag. The text is now persisted on the row (`custom_instructions_text`)
// and re-seeded by `startMerge`, so a steered run stays steered across the whole lifecycle.

test("submitPr persists maxRounds on the row at submit and keeps it across the merge handoff (#1088)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores, vars } = captureRoot();
    const parsed = { repo: "owner/repo", number: 35, url: "https://github.com/owner/repo/pull/35", prKey: "owner/repo#35" };
    await submitPr(data, engine, parsed, [], 3);
    const row = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(row.max_rounds, 3, "the submitted budget is durable on the row");
    assertEquals(vars().maxRounds, 3);
    row.process_key = "PI-MERGE";
    await submitPr(data, engine, parsed, [], persistedMaxRounds(row), false, null, false, false, undefined, "PI-MERGE");
    assertEquals(vars().maxRounds, 3, "the handed-back loop gets the persisted budget");
    assertEquals((stores.pull_requests.rows[0] as Record<string, unknown>).max_rounds, 3);
    assertEquals(persistedMaxRounds({ max_rounds: null }), MAX_ROUNDS, "NULL reads as the default");
  });
});

test("PERSISTED_MAX_ROUNDS resolves the budget from the row under the submit lock, not a stale snapshot (#1088 review)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores, vars } = captureRoot();
    const parsed = { repo: "owner/repo", number: 36, url: "https://github.com/owner/repo/pull/36", prKey: "owner/repo#36" };
    // A competing submit stamped 3 rounds then lost its instance (keyless partial enrollment).
    await submitPr(data, engine, parsed, [], 3);
    const row = stores.pull_requests.rows[0] as Record<string, unknown>;
    row.process_key = null;
    // The recovery (e.g. the poller re-enroll, or the merge hand-back) asks for the persisted budget.
    await submitPr(data, engine, parsed, [], PERSISTED_MAX_ROUNDS);
    assertEquals(vars().maxRounds, 3, "the live row's budget seeds the instance");
    assertEquals((stores.pull_requests.rows[0] as Record<string, unknown>).max_rounds, 3, "never overwritten by the default");
    // Merge hand-back with the sentinel keeps it too.
    (stores.pull_requests.rows[0] as Record<string, unknown>).process_key = "PI-MERGE";
    await submitPr(data, engine, parsed, [], PERSISTED_MAX_ROUNDS, false, null, false, false, undefined, "PI-MERGE");
    assertEquals(vars().maxRounds, 3);
  });
});

test("submitPr persists the instruction TEXT on the row (insert path) (#956 review)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores } = captureRoot();
    await submitPr(
      data,
      engine,
      { repo: "owner/repo", number: 31, url: "https://github.com/owner/repo/pull/31", prKey: "owner/repo#31" },
      [],
      20,
      false,
      null,
      false,
      false,
      undefined,
      null,
      null,
      "  prefer Deno; keep the diff small  ",
    );
    const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(pr.custom_instructions, 1, "the presence flag is stamped");
    assertEquals(pr.custom_instructions_text, "prefer Deno; keep the diff small", "the TRIMMED text is durable on the row");
  });
});

test("submitPr's run-scoped reopen carries a re-supplied text (and a handoff re-supplying the row's text keeps it) (#956 review)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores, vars } = captureRoot();
    const parsed = { repo: "owner/repo", number: 32, url: "https://github.com/owner/repo/pull/32", prKey: "owner/repo#32" };
    await submitPr(data, engine, parsed, [], 20, false, null, false, false, undefined, null, null, "steer me");
    const firstVars = vars();
    assertEquals(firstVars.customInstructions, "steer me", "the first submission seeds the steering");
    // A merge→reconvergence handoff re-enters `submitPr` on the LIVE row, and by then the merge
    // loop OWNS it (`startMerge` re-points `process_key` at the merge instance). Simulate that
    // owner: without this, `handoffFrom: "PI-MERGE"` fails the live-owner gate and the call
    // short-circuits as `alreadyRunning` — never exercising the reopen this test exists for.
    const row = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(row.process_key, "PI-1", "the first submission owns the row");
    row.process_key = "PI-MERGE";
    const handedBack = await submitPr(
      data,
      engine,
      parsed,
      [],
      20,
      false,
      null,
      false,
      true,
      undefined,
      "PI-MERGE",
      null,
      row.custom_instructions_text as string,
    );
    const { effective: _effective, ...handedBackKeys } = handedBack as Record<string, unknown>;
    assertEquals(handedBackKeys, { prKey: "owner/repo#32", processKey: "PI-1" }, "the owning merge loop's hand-back mints a SUCCESSOR, not alreadyRunning");
    const after = stores.pull_requests.rows[0] as Record<string, unknown>;
    assertEquals(after.custom_instructions, 1, "the flag survives the handoff reopen");
    assertEquals(after.custom_instructions_text, "steer me", "the text survives the handoff reopen");
    const successorVars = vars();
    // Issue #1059: the echoed `effective` equals the variables seeded on the successor instance.
    assertEquals(_effective, {
      converge: null,
      autoMerge: successorVars.autoMerge,
      convergeOnly: successorVars.convergeOnly,
      maxRounds: successorVars.maxRounds,
      blockedOn: null,
      readiness: null,
      autoResolveEscalationsSource: "explicit",
      autoResolveEscalations: successorVars.autoResolveEscalations === true,
      customInstructions: { present: true, length: "steer me".length },
      baseBranch: null,
      agentSla: { timeout: successorVars.agentSlaTimeout, source: successorVars.agentSlaSource },
      implementAgentSla: null,
    });
    assertEquals(successorVars.customInstructions, "steer me", "the fresh convergence instance is re-seeded with the steering");
    assert(successorVars !== firstVars, "a successor instance was actually created (not the first submission's captured variables)");
    assertEquals(after.process_key, "PI-1", "the successor instance now owns the row (the fake engine mints PI-1 per capture)");
  });
});

test("startMerge re-seeds the merge-loop instance with the row's custom instructions (#956 review)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores, vars } = captureRoot();
    (stores.pull_requests.rows as unknown[]).push({
      pr_key: "owner/repo#33",
      repo: "owner/repo",
      number: 33,
      url: "https://github.com/owner/repo/pull/33",
      status: "converged",
      current_round: 2,
      process_key: "PI-CONV",
      merge_requested: 1,
      merge_human_approval: 1,
      custom_instructions: 1,
      custom_instructions_text: "commit as josh.wulf@camunda.com",
    });
    await startMerge(data, engine, {
      repo: "owner/repo",
      number: 33,
      url: "https://github.com/owner/repo/pull/33",
      prKey: "owner/repo#33",
      round: 2,
    });
    assertEquals(vars()?.customInstructions, "commit as josh.wulf@camunda.com", "the merge stage carries the steering (and a reconverge can re-read it)");
  });
});

test("startMerge seeds customInstructions null on an unsteered row (prompts stay byte-identical)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores, vars } = captureRoot();
    (stores.pull_requests.rows as unknown[]).push({
      pr_key: "owner/repo#34",
      repo: "owner/repo",
      number: 34,
      url: "https://github.com/owner/repo/pull/34",
      status: "converged",
      current_round: 1,
      process_key: "PI-CONV",
      custom_instructions: 0,
      custom_instructions_text: null,
    });
    await startMerge(data, engine, {
      repo: "owner/repo",
      number: 34,
      url: "https://github.com/owner/repo/pull/34",
      prKey: "owner/repo#34",
      round: 1,
    });
    assertEquals(vars()?.customInstructions ?? null, null, "no steering → null, never a blank string");
  });
});

// The repository envelope drives the c8ctl harness's isolated workspace provisioning: it is
// emitted under the reserved `io.nanobpm.agentTask` namespace with the PR head branch as the
// checkout ref, and omitted entirely when the head branch couldn't be resolved (so the harness
// falls back to the legacy launch-dir behavior instead of cloning the wrong default branch).
test("repoEnvelopeVars emits the repository envelope keyed on the PR head branch", () => {
  const vars = repoEnvelopeVars("owner/repo", "feat/issue-12", "main");
  const env = (vars as any)["io.nanobpm.agentTask"];
  assertEquals(env.repository.url, "https://github.com/owner/repo.git");
  assertEquals(env.repository.ref, "feat/issue-12");
  assertEquals(env.repository.provider, "github");
  // Branch-scoped, blobless partial clone (issue #287): large monorepos provision within the clone
  // timeout while the full commit graph is kept so `git diff origin/<base>...HEAD` has a merge-base.
  assertEquals(env.repository.singleBranch, true);
  assertEquals(env.repository.filter, "blob:none");
  // The base branch is emitted so the harness fetches its tip, keeping `origin/<base>` reachable.
  assertEquals(env.repository.baseRef, "main");
  // The clone timeout is raised above the harness's 120s default for large-repo provisioning (#694).
  assertEquals(env.repository.cloneTimeoutMs, 600000);
});

// Repo-provisioning auth gate (issue #770): c8ctl-plugin-nano (≥1.60.2) only resolves the git
// credential (GITHUB_TOKEN, or the `gh` default when it's absent) for repository provisioning when
// `task.allowPr` is truthy. Without it a repo-backed clone dies with `unable to get password from
// user` before the agent starts. Every repo-backed envelope must therefore carry `task.allowPr:
// true`; the repoless (unresolved) path emits nothing, so it carries no `task` and is unchanged.
test("repoEnvelopeVars emits task.allowPr:true on every repo-backed envelope (#770)", () => {
  // PR-based path (review-round / fix-ci / rebase).
  const pr = (repoEnvelopeVars("owner/repo", "feat/issue-12", "main") as any)["io.nanobpm.agentTask"];
  assertEquals(pr.task.allowPr, true, "the PR-based envelope opts the harness into auth-resolved provisioning");
  // Pre-PR implementation path (feature.bpmn / plan-fanout's implement-cell, #684).
  const prePr = (repoEnvelopeVars("owner/repo", "main", null, null, "feat/issue-7") as any)["io.nanobpm.agentTask"];
  assertEquals(prePr.task.allowPr, true, "the pre-PR envelope opts in too");
  // A repoless / unresolved input emits NOTHING — no envelope, and so no `task` (auth posture
  // unchanged: the launch-dir fallback needs no repo credential).
  assertEquals(Object.keys(repoEnvelopeVars("owner/repo", null)).length, 0, "unresolved head → no envelope, no task");
  assertEquals(Object.keys(repoEnvelopeVars("not-owner-repo", "feat/x")).length, 0, "malformed repo → no envelope, no task");
});

test("repoEnvelopeVars emits cloneTimeoutMs from NANO_PR_CLONE_TIMEOUT_MS, default 600000 (#694)", () => {
  // Default (knob unset): 600000ms = 10 min, raising the harness's 120000ms default so a
  // branch-scoped blobless clone of a large monorepo provisions instead of dying at 120s.
  const prev = process.env.NANO_PR_CLONE_TIMEOUT_MS;
  delete process.env.NANO_PR_CLONE_TIMEOUT_MS;
  try {
    const def = (repoEnvelopeVars("owner/repo", "feat/x", "main") as any)["io.nanobpm.agentTask"];
    assertEquals(def.repository.cloneTimeoutMs, 600000);
    // Override wins.
    process.env.NANO_PR_CLONE_TIMEOUT_MS = "900000";
    const over = (repoEnvelopeVars("owner/repo", "feat/x", "main") as any)["io.nanobpm.agentTask"];
    assertEquals(over.repository.cloneTimeoutMs, 900000);
    // A non-positive / non-numeric override degrades to the registered default rather than emitting
    // a bogus 0/NaN the harness would treat as "use the 120s default".
    process.env.NANO_PR_CLONE_TIMEOUT_MS = "0";
    assertEquals(
      ((repoEnvelopeVars("owner/repo", "feat/x", "main") as any)["io.nanobpm.agentTask"]).repository.cloneTimeoutMs,
      600000,
    );
    process.env.NANO_PR_CLONE_TIMEOUT_MS = "notanumber";
    assertEquals(
      ((repoEnvelopeVars("owner/repo", "feat/x", "main") as any)["io.nanobpm.agentTask"]).repository.cloneTimeoutMs,
      600000,
    );
  } finally {
    if (prev === undefined) delete process.env.NANO_PR_CLONE_TIMEOUT_MS;
    else process.env.NANO_PR_CLONE_TIMEOUT_MS = prev;
  }
});

test("repoEnvelopeVars omits baseRef when the base branch is unresolved", () => {
  const env = (repoEnvelopeVars("owner/repo", "feat/issue-12") as any)["io.nanobpm.agentTask"];
  // The single-branch/blobless partial-clone request still stands without a base ref…
  assertEquals(env.repository.singleBranch, true);
  assertEquals(env.repository.filter, "blob:none");
  // …but `baseRef` is omitted entirely rather than emitted as null (no key at all).
  assertEquals("baseRef" in env.repository, false);
  // The clone timeout is still emitted (it's base-ref-independent).
  assertEquals(env.repository.cloneTimeoutMs, 600000);
});

test("repoEnvelopeVars emits nothing when the head branch is unresolved", () => {
  assertEquals(Object.keys(repoEnvelopeVars("owner/repo", null)).length, 0);
});

test("repoEnvelopeVars emits nothing for a malformed repo (not owner/repo)", () => {
  // Defence in depth: a repo that isn't exactly `owner/repo` would build a bogus clone URL, so the
  // helper emits no envelope (harness falls back to the launch dir) rather than a malformed URL.
  for (const bad of [
    "",
    "noslash",
    "a/b/c",
    "owner /repo",
    "owner/re po",
    "/repo",
    "owner/",
    // A trailing `.git` would build a double-suffixed clone URL (…/owner/repo.git.git).
    "owner/repo.git",
    "owner/repo.GIT",
    // Query/fragment/host-injection characters must never reach the clone URL.
    "owner/repo?x",
    "owner/repo#frag",
    "owner/repo:x",
    "owner/re~po",
    // Owner is a GitHub login: no dots or underscores allowed there.
    "own.er/repo",
    "own_er/repo",
  ]) {
    assertEquals(Object.keys(repoEnvelopeVars(bad, "feat/x")).length, 0, `expected no envelope for "${bad}"`);
  }
  // Well-formed repos still emit (guard is not over-eager): hyphens, dots and underscores
  // are legal in the repo-name segment, mixed case is preserved.
  for (const good of ["owner/repo", "my-org/my.repo", "Owner123/Repo_2", "a-b/c-d"]) {
    assertEquals(
      ((repoEnvelopeVars(good, "feat/x") as any)["io.nanobpm.agentTask"].repository.url),
      `https://github.com/${good}.git`,
      `expected envelope for "${good}"`,
    );
  }
});

test("repoEnvelopeVars emits the push-checkpoint under the harness-read `sha` key, only for a well-formed 40-hex SHA (world-restore, #324/#695)", () => {
  const sha = "77ee0993cc6ad4493da0f7551212ef16722135db";
  const env = (repoEnvelopeVars("owner/repo", "feat/x", "main", sha) as any)["io.nanobpm.agentTask"];
  // The emitted key MUST be `sha` — the field the c8ctl harness `provisionRepo` reads to drive
  // `git fetch origin <sha>` + `git checkout --detach <sha>`. A prior `commitSha` key was a silent
  // no-op the harness never read (issue #695), so guard the exact wire name here, not just presence.
  assertEquals(env.repository.sha, sha, "a valid 40-hex SHA is threaded through under the harness-read `sha` key");
  assertEquals("commitSha" in env.repository, false, "the retired `commitSha` key must never be emitted (silent no-op, #695)");
  // A non-SHA ref, an abbreviated SHA, or a whitespace-tainted value is dropped (no `sha` key): it is
  // forwarded to the harness as an EXACT checkout target, so a bad value could reconstruct to a moved
  // branch tip or fail provisioning. Omission degrades to the pre-#324 head-branch-tip clone.
  for (const bad of ["main", "feat/x", "77ee099", `${sha} `, ` ${sha}`, `${sha}\n`, "z".repeat(40), `${sha}0`, ""]) {
    const r = (repoEnvelopeVars("owner/repo", "feat/x", "main", bad) as any)["io.nanobpm.agentTask"].repository;
    assertEquals("sha" in r, false, `expected no sha for "${JSON.stringify(bad)}"`);
  }
  // Omitted entirely when there is no checkpoint SHA at all (the common first-activation case).
  const none = (repoEnvelopeVars("owner/repo", "feat/x", "main") as any)["io.nanobpm.agentTask"].repository;
  assertEquals("sha" in none, false);
});

// Pre-PR provisioning (issue #684): the implementation path has no head branch yet, so it passes
// `ref = base` + a `branchCreate` so the harness clones the base and cuts the deterministic
// `feat/<task.id>` feature branch off it. `branch.create` is emitted only for a non-blank branch.
// The PR-based paths (review-round / fix-ci / rebase) now pass `branchCreate = headRef` too (equal
// to `ref`) so the harness commits/pushes to the PR head branch instead of cutting a throwaway
// `nano/agent-work/*` fallback (jwulf/c8ctl-plugin-nano#231); see the PR-path test below.
test("repoEnvelopeVars emits branch.create only for a non-blank pre-PR branch (#684)", () => {
  const envelope = repoEnvelopeVars("owner/repo", "main", null, null, "feat/issue-7") as any;
  const ns = envelope["io.nanobpm.agentTask"];
  const repo = ns.repository;
  assertEquals(repo.ref, "main", "the pre-PR envelope checks out the BASE branch as its ref");
  // `branch` is a TOP-LEVEL sibling of `repository` (issue #882) — the harness reads it from the
  // envelope root, NOT from `repository.branch`.
  assertEquals(ns.branch.create, "feat/issue-7", "the harness cuts the deterministic feature branch off the base");
  assertEquals("branch" in repo, false, "branch must NOT be nested under repository — the harness never reads it there");
  // Still branch-scoped and blobless like the PR-based envelope.
  assertEquals(repo.singleBranch, true);
  assertEquals(repo.filter, "blob:none");
  // A whitespace-tainted branch is trimmed; a blank/absent one omits the `branch` key entirely so the
  // PR-based paths (and any caller that doesn't pre-create a branch) are unaffected.
  assertEquals(
    (repoEnvelopeVars("owner/repo", "main", null, null, "  feat/issue-9  ") as any)["io.nanobpm.agentTask"]
      .branch.create,
    "feat/issue-9",
  );
  for (const blank of [null, undefined, "", "   "]) {
    const r = (repoEnvelopeVars("owner/repo", "main", null, null, blank as any) as any)["io.nanobpm.agentTask"];
    assertEquals("branch" in r, false, `expected no branch key for ${JSON.stringify(blank)}`);
  }
  // The default (4-arg) PR-based call never emits a branch.create.
  assertEquals("branch" in (repoEnvelopeVars("owner/repo", "feat/x", "main") as any)["io.nanobpm.agentTask"], false);
});

// PR-path provisioning (jwulf/c8ctl-plugin-nano#231): the review-round / fix-ci / rebase call sites
// pass `branchCreate = headRef` (equal to `ref`, the PR head). Without it the harness's base-branch
// guard treats the checkout as base-like and cuts a throwaway `nano/agent-work/<base>-<run>` fallback,
// stranding the round's commits OFF the PR (the head never advances → no-progress escalation). With
// `ref == create == head` the harness does a no-op `checkout -B <head>` and commits/pushes to the PR
// head branch itself.
test("repoEnvelopeVars emits branch.create = head on the PR path (ref == create == head) (#231)", () => {
  const ns = (repoEnvelopeVars("owner/repo", "feat/issue-12", "main", null, "feat/issue-12") as any)[
    "io.nanobpm.agentTask"
  ];
  const repo = ns.repository;
  assertEquals(repo.ref, "feat/issue-12", "the PR-path envelope checks out the head branch");
  // `branch` is a TOP-LEVEL sibling of `repository` (issue #882), read by the harness from the root.
  assertEquals(ns.branch.create, "feat/issue-12", "and asks the harness to work on that same head branch, not a fallback");
  // Still branch-scoped and blobless, and the base tip stays reachable for the 3-dot diff.
  assertEquals(repo.singleBranch, true);
  assertEquals(repo.filter, "blob:none");
  assertEquals(repo.baseRef, "main");
});

// Regression guard for the ACTUAL call sites (Copilot PR #817 review): the helper test above would
// still pass if `submitPr`/`startMerge` dropped the 5th `branchCreate` argument, because
// `repoEnvelopeVars` accepted it before this change. Drive both PUBLIC entry points with a mocked
// PR-head response and assert the seeded `createInstance` envelope carries `branch.create === headRef`
// — i.e. the call sites really thread the PR head into the branch-create slot (jwulf/c8ctl-plugin-nano#231).
// Both `fetchPrMeta` (submit) and `fetchPrHead` (merge) read the same token-transport pulls endpoint,
// so one fetch stub returning `head.ref` covers both.
function withGithubHead(headRef: string, baseRef: string, run: () => Promise<void>, headRepo = "owner/repo", maintainerCanModify = false): Promise<void> {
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

test("submitPr threads the resolved PR head into the envelope branch.create (#231)", async () => {
  await withGithubHead("feat/issue-12", "main", async () => {
    const { data, engine, get } = captureVars();
    await submitPr(data, engine, {
      repo: "owner/repo",
      number: 12,
      url: "https://github.com/owner/repo/pull/12",
      prKey: "owner/repo#12",
    });
    const ns = get()?.["io.nanobpm.agentTask"] as any;
    assertEquals(ns?.repository?.ref, "feat/issue-12", "submitPr checks out the PR head branch");
    assertEquals(ns?.branch?.create, "feat/issue-12", "submitPr passes headRef as branch.create, not a fallback");
  });
});

test("startMerge threads the resolved PR head into the envelope branch.create (#231)", async () => {
  await withGithubHead("feat/issue-13", "main", async () => {
    const { data, engine, get } = captureVars();
    await data.table("pull_requests", "pr_key").insert({
      pr_key: "owner/repo#13",
      repo: "owner/repo",
      number: 13,
      url: "https://github.com/owner/repo/pull/13",
      status: "converged",
      abandon_token: "tok-13",
      root_request_key: "owner/repo#13",
    });
    await startMerge(data, engine, {
      repo: "owner/repo",
      number: 13,
      url: "https://github.com/owner/repo/pull/13",
      prKey: "owner/repo#13",
      round: 2,
    });
    const ns = get()?.["io.nanobpm.agentTask"] as any;
    assertEquals(ns?.repository?.ref, "feat/issue-13", "startMerge checks out the PR head branch");
    assertEquals(ns?.branch?.create, "feat/issue-13", "startMerge passes headRef as branch.create, not a fallback");
  });
});

test("startMerge refuses (fails closed) a fork PR it can't push to instead of provisioning the BASE repo (#1441 review)", async () => {
  for (const [headRef, maintainerCanModify] of [["patch-1", false], ["main", true]] as const) {
    await withGithubHead(headRef, "main", async () => {
      const { data, engine, get } = captureVars();
      await assertRejects(
        () => startMerge(data, engine, { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14", round: 1 }),
        Error,
        "cannot be merged",
      );
      assertEquals(get(), undefined, "no merge instance is created for an unservable fork");
    }, "contrib/repo", maintainerCanModify);
  }
});

// `submitPr`/`startMerge` thread into `repoEnvelopeVars` — hands the harness the last push-checkpoint
// ONLY when the enrolled fleet advertises `durable-resume`. With no participant it degrades to null,
// so the round redrives from scratch (exactly as today). Proven against a REAL in-memory SQLite db
// with the world (049) + enrolment (052) schemas applied.
test("worldRestoreSha is gated on the durable-resume enrolment: participant → SHA, none → null", async () => {
  const { data } = memDataFor(["049_world_checkpoint.sql", "052_worker_durable_resume.sql", "115_world_checkpoint_process_key.sql"]);
  const PR = "owner/repo#7";
  const sha = "77ee0993cc6ad4493da0f7551212ef16722135db";
  await new WorldStore(data).recordCheckpoint({ prKey: PR, roundNo: 1, commitSha: sha });

  // No participant enrolled yet — graceful degradation: no resume marker even though a checkpoint exists.
  assertEquals(await worldRestoreSha(data, PR), null, "no participant → redrive from scratch");

  // A non-participant enrolment still does not open the gate (a fleet of only non-participants).
  await new DurableResumeRegistry(data).recordEnrolment("legacy-1", false);
  assertEquals(await worldRestoreSha(data, PR), null, "only non-participants → still scratch");

  // One participant makes the mixed fleet resume-capable: the checkpoint SHA is now emitted.
  await new DurableResumeRegistry(data).recordEnrolment("modern-1", true);
  assertEquals(await worldRestoreSha(data, PR), sha, "a participant → resume at the checkpoint SHA");
});

test("worldRestoreSha is null when a participant is enrolled but the PR has no checkpoint yet", async () => {
  const { data } = memDataFor(["049_world_checkpoint.sql", "052_worker_durable_resume.sql", "115_world_checkpoint_process_key.sql"]);
  await new DurableResumeRegistry(data).recordEnrolment("modern-1", true);
  assertEquals(await worldRestoreSha(data, "owner/repo#8"), null, "nothing to reconstruct on a first activation");
});

// `parsePr` is total on any input: it is called unguarded from several workers (progress-check,
// persist-round, persist-escalation, record-dependency) with a process variable that a regression
// — or an older in-flight instance — could carry as a non-string. `.trim()` on a non-string throws,
// which would turn a should-fail-open caller into a retrying job. A non-string must resolve to
// `null` (fail closed) so every caller's fail-open path runs instead of the handler crashing.
test("parsePr fails closed to null on a non-string input (no throw)", () => {
  for (const bad of [undefined, null, 123, {}, [], true] as unknown[]) {
    assertEquals(parsePr(bad as any), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test("parsePr still resolves a well-formed prKey and PR URL", () => {
  assertEquals(parsePr("owner/repo#42")?.prKey, "owner/repo#42");
  assertEquals(parsePr("  owner/repo#42  ")?.number, 42);
  assertEquals(parsePr("https://github.com/owner/repo/pull/7")?.repo, "owner/repo");
});

// #857 (Copilot "Previously missed" advisory, app/readiness.ts:829/852): the canonical PR-URL
// branch's host regex was UNANCHORED, so `github.com` matched as a substring of another host
// (`notgithub.com`), as userinfo of a different host (`github.com@evil.com`), or anywhere inside a
// prose-wrapped string — the pr/epic probe would then silently poll the embedded `owner/repo`
// (a DIFFERENT target than the submitted value) or time out. Fail CLOSED on every non-canonical
// host/wrap; anchoring the ONE grammar fixes both `parsePrTarget` and `parsePlanKey` at once.
test("#857 parsePr REJECTS a spoofed/non-github host, userinfo trick, or prose-wrapped URL (anchored)", () => {
  for (const bad of [
    "https://notgithub.com/o/r/pull/7",
    "https://evilgithub.com/o/r/pull/7",
    "https://github.com.evil.com/o/r/pull/7",
    "https://github.com@evil.com/o/r/pull/7",
    "see https://github.com/o/r/pull/7",
    "https://github.com/o/r/pull/7 and more text",
    "ftp://github.com/o/r/pull/7",
  ]) {
    assertEquals(parsePr(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test("#857 parsePr still ACCEPTS canonical GitHub PR URLs incl. supported suffixes", () => {
  assertEquals(parsePr("https://github.com/owner/repo/pull/7")?.prKey, "owner/repo#7");
  assertEquals(parsePr("github.com/owner/repo/pull/7")?.prKey, "owner/repo#7");
  assertEquals(parsePr("https://www.github.com/owner/repo/pull/7")?.prKey, "owner/repo#7");
  assertEquals(parsePr("https://github.com/owner/repo/pull/7/files")?.prKey, "owner/repo#7");
  assertEquals(parsePr("https://github.com/owner/repo/pull/7?diff=split")?.prKey, "owner/repo#7");
  assertEquals(parsePr("https://github.com/owner/repo/pull/7#issuecomment-1")?.prKey, "owner/repo#7");
});

// #857 (Copilot review, app/prParse.ts): the SHORTHAND branch's repo capture (`[^/]+/[^#]+`) admitted
// EXTRA `/` characters, so a URL-shaped value (`https://example.com/o/r#7`) or a multi-slash path
// (`a/b/c#9`) parsed to a "PR" whose repo is the whole multi-slash string — and readiness/worker
// callers treat this parser as canonical, so that malformed target reached `gh` and polled the wrong
// repository. The documented grammar is EXACTLY `owner/repo#N` (one slash) or a GitHub PR URL — fail
// closed on every extra-slash impersonator. This also retires the slash-count discriminator
// `parsePlanKey` carried (app/readiness.ts): the grammar now IS one-slash.
test("#857 parsePr REJECTS a shorthand whose repo carries extra slashes (exactly owner/repo#N)", () => {
  for (const bad of [
    "https://example.com/o/r#7", // the exact advisory case — a non-GitHub URL via the shorthand branch
    "https://github.com/o/r#7", // a GitHub URL that is NOT the /pull/<n> spelling
    "//host/o/r#7", // scheme-relative URL-shaped
    "a/b/c#9", // a multi-slash path is not owner/repo
    "a/b/c/d#9",
  ]) {
    assertEquals(parsePr(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test("#857 parsePr still ACCEPTS the canonical one-slash shorthand (incl. a repo literally named github.com)", () => {
  assertEquals(parsePr("owner/repo#7")?.prKey, "owner/repo#7");
  // A repo literally named `github.com` is ONE slash — the grammar keys on the slash count, not the
  // host substring, so this legitimate shorthand is not collateral damage (parseIssue relies on it).
  assertEquals(parsePr("owner/github.com#42")?.prKey, "owner/github.com#42");
});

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
function subscriptionFetch(open: Set<string>) {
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

// Guards the false-positive failure class flagged in review: `waveMergedSubscriptionOpen` must treat
// a search item with a missing/null/mismatched `messageName`, `correlationKey`, or
// `messageSubscriptionState` as NOT-open. Defaulting an unverifiable field to its expected value
// would publish `wave-merged` into a subscription we never confirmed open — buffering a message that
// trips a LATER wave's barrier, i.e. re-introducing the exact #262 wedge this change prevents. A
// false negative only costs a retry next pass; a false positive is a wedge, so unknown ⇒ don't match.
function ambiguousSubscriptionFetch(items: unknown[]) {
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
function closedMemberFetch(open: Set<string>, closedNumbers: Set<number>) {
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

// #352 review: `abandonClosedPr` must be genuinely idempotent. It is reached from BOTH observers of a
// closed-unmerged member (merge worker + wave gate) and can be retried by the poller, so an
// unconditional `merges` insert would spam the audit with duplicate `outcome:"abandoned"/method:
// "pr-closed"` rows and skew reporting. Re-running it re-stamps the terminal status but writes the
// audit row only once.
test("abandonClosedPr is idempotent — the terminal merges audit row is written at most once (#352)", async () => {
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [{ pr_key: "owner/repo#70", status: "converging" }], key: "pr_key" },
    plan_tasks: { rows: [{ id: "owner/repo#67:b", plan_key: "owner/repo#67", wave: 2, status: "opened", pr_key: "owner/repo#70" }], key: "id" },
    merges: { rows: [], key: "id" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;

  await abandonClosedPr(data, "owner/repo#70", "closed without merging");
  await abandonClosedPr(data, "owner/repo#70", "closed without merging"); // retry / second observer

  // Terminal status re-stamped, but exactly one audit row despite two calls.
  assertEquals(stores.pull_requests.rows.find((r) => r.pr_key === "owner/repo#70")?.status, "abandoned");
  assertEquals(stores.plan_tasks.rows.find((r) => r.id === "owner/repo#67:b")?.status, "abandoned");
  assertEquals(stores.merges.rows.length, 1, "no duplicate abandoned/pr-closed audit rows on retry");
  assertEquals((stores.merges.rows[0] as any).method, "pr-closed");
});

// #1023 review (previously-missed advisory app/service.ts:1979): the PR row's `abandoned` status is
// the completion marker `hasPendingTerminalFinalization` keys on, so `abandonClosedPr` must write it
// LAST. If a plan_tasks update fails, the PR row must stay non-final so a later pass retries.
test("abandonClosedPr leaves the PR row non-final when a plan_tasks update fails (#1023)", async () => {
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [{ pr_key: "owner/repo#72", status: "converging" }], key: "pr_key" },
    plan_tasks: { rows: [{ id: "owner/repo#67:d", plan_key: "owner/repo#67", wave: 1, status: "opened", pr_key: "owner/repo#72" }], key: "id" },
    merges: { rows: [], key: "id" },
  };
  let failTasks = true;
  const base = withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key));
  const data = {
    table: (name: string, key: string) => {
      const tbl: any = base(name, key);
      if (name !== "plan_tasks") return tbl;
      return { ...tbl, find: tbl.find.bind(tbl), update: async (id: any, patch: any) => {
        if (failTasks) throw new Error("boom: task update failed");
        return tbl.update(id, patch);
      } };
    },
    open: () => memOpen(stores),
  } as any;

  await assertRejects(() => abandonClosedPr(data, "owner/repo#72", "closed without merging"));
  assertEquals(stores.pull_requests.rows.find((r) => r.pr_key === "owner/repo#72")?.status, "converging", "PR row not marked final before task bookkeeping");
  failTasks = false;
  await abandonClosedPr(data, "owner/repo#72", "closed without merging");
  assertEquals(stores.plan_tasks.rows.find((r) => r.id === "owner/repo#67:d")?.status, "abandoned");
  assertEquals(stores.pull_requests.rows.find((r) => r.pr_key === "owner/repo#72")?.status, "abandoned");
  assertEquals(stores.merges.rows.length, 1);
});

// #352 review (suppressed advisory app/service.ts:863): `abandonClosedPr` writes the terminal
// `merges` audit row — an FK child of `pull_requests.pr_key` — and must not assume the parent row
// exists. The merge-worker caller pre-heals with `ensurePr`, but the wave-gate self-heal path
// (`pollWaveGatesImpl`) does NOT, so in an engine/app.db desync the canonical writer could observe a
// closed member whose `pull_requests` row is missing and hit a `FOREIGN KEY constraint failed`,
// wedging the poller pass. The canonical writer must self-heal the parent (idempotent `ensurePr`)
// before the FK-child insert, symmetrically for BOTH callers. Read-model witness: with a missing
// parent row the old code's `prs.update` was a silent no-op, so the PR was never reconciled terminal.
test("abandonClosedPr self-heals a missing pull_requests parent row before the FK-child audit insert (#352)", async () => {
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [], key: "pr_key" }, // desync: parent row is MISSING
    plan_tasks: { rows: [{ id: "owner/repo#67:c", plan_key: "owner/repo#67", wave: 3, status: "opened", pr_key: "owner/repo#71" }], key: "id" },
    merges: { rows: [], key: "id" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;

  await abandonClosedPr(data, "owner/repo#71", "closed without merging");

  // The parent row is reconstructed AND flipped terminal, so the FK-child audit row has a parent.
  const parent = stores.pull_requests.rows.find((r) => r.pr_key === "owner/repo#71");
  assertEquals(parent?.status, "abandoned", "missing parent pull_requests row is self-healed and reconciled terminal");
  assertEquals(parent?.repo, "owner/repo", "reconstructed parent carries the parsed repo");
  assertEquals(parent?.number, 71, "reconstructed parent carries the parsed number");
  assertEquals(stores.plan_tasks.rows.find((r) => r.id === "owner/repo#67:c")?.status, "abandoned");
  assertEquals(stores.merges.rows.length, 1, "terminal audit row written once");
});

// #352 review (suppressed advisory app/service.ts:861): the self-heal only runs when `parsePr(prKey)`
// succeeds, so a MALFORMED prKey (engine/app.db desync, a process-variable regression) would skip
// the heal yet still reach `merges.insert` — which, with a missing parent, fails with an opaque
// `FOREIGN KEY constraint failed`, the exact incident this helper exists to prevent. The canonical
// writer must fail closed with a clear, actionable error naming the bad key, not leak an FK incident.
test("abandonClosedPr rejects a malformed prKey with a clear error before any FK-child insert (#352)", async () => {
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [], key: "pr_key" },
    plan_tasks: { rows: [], key: "id" },
    merges: { rows: [], key: "id" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;

  const err = await assertRejects(() => abandonClosedPr(data, "not-a-valid-pr-key", "closed without merging"));
  assertStringIncludes((err as Error).message, "malformed prKey");
  assertStringIncludes((err as Error).message, "not-a-valid-pr-key");
  // No audit row and no terminal side effects leaked before the guard fired.
  assertEquals(stores.merges.rows.length, 0, "no FK-child audit insert attempted on a malformed prKey");
  assertEquals(stores.pull_requests.rows.length, 0, "no parent row written on a malformed prKey");
});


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

function capsSubscriptionFetch(openKeys: Set<string>) {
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
function capsProbeExec(ready: boolean) {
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

function capsDataLayer(stores: Record<string, { rows: any[]; key: string }>) {
  return {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
}

function capsEngine() {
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

// Issue #939: the merge loop hands a PR with head-current review findings back to convergence via
// `submitPr`. The OWNING merge-loop instance (the row's `process_key`) is live while it calls, so the
// hand-off must bypass the alreadyRunning gate — but ONLY for that exact owner; any other caller still
// dedupes against the live merge loop.
test("submitPr handoffFrom: only the owning merge-loop instance may re-enter convergence (#939)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#77";
    const mk = () => {
      const stores: Record<string, { rows: any[]; key: string }> = {
        pull_requests: {
          rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 77, url: "https://github.com/owner/repo/pull/77", title: "t", status: "waiting_merge", current_round: 4, process_key: "PI-MERGE" }],
          key: "pr_key",
        },
        escalations: { rows: [], key: "id" },
        pr_adjudications: { rows: [], key: "id" },
        pr_dependencies: { rows: [], key: "pr_key" },
      };
      const data = { table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)), open: () => memOpen(stores) } as any;
      return { stores, data };
    };
    let calls = 0;
    const engine = { createInstance: async () => ({ processInstanceKey: `PI-CONV-${++calls}` }) } as any;
    const parsed = { repo: "owner/repo", number: 77, url: "https://github.com/owner/repo/pull/77", prKey: PR_KEY };

    const a = mk();
    const plain = await submitPr(a.data, engine, parsed);
    assertEquals((plain as any).alreadyRunning, true, "a plain submit dedupes against the live merge loop");
    const foreign = await submitPr(a.data, engine, parsed, [], undefined, false, null, false, false, true, "PI-OTHER");
    assertEquals((foreign as any).alreadyRunning, true, "a non-owner hand-off still dedupes");
    assertEquals(calls, 0);

    const owned = await submitPr(a.data, engine, parsed, [], undefined, false, null, false, false, true, "PI-MERGE");
    assertEquals((owned as any).alreadyRunning, undefined);
    assertEquals(calls, 1);
    const row = a.stores.pull_requests.rows[0];
    assertEquals(row.status, "converging");
    assertEquals(row.process_key, "PI-CONV-1");
  });
});

test("submitPr handoffFrom: the merge->convergence handoff keeps the SUBMITTED human-approval setting (#1054)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#78";
    for (const submitted of [1, 0, null]) {
      const stores: Record<string, { rows: any[]; key: string }> = {
        pull_requests: {
          rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 78, url: "https://github.com/owner/repo/pull/78", title: "t", status: "waiting_merge", current_round: 4, process_key: "PI-MERGE", human_approval_submitted: submitted }],
          key: "pr_key",
        },
        escalations: { rows: [], key: "id" },
        pr_adjudications: { rows: [], key: "id" },
        pr_dependencies: { rows: [], key: "pr_key" },
      };
      const data = { table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)), open: () => memOpen(stores) } as any;
      const engine = { createInstance: async () => ({ processInstanceKey: "PI-CONV" }) } as any;
      const parsed = { repo: "owner/repo", number: 78, url: "https://github.com/owner/repo/pull/78", prKey: PR_KEY };
      // The internal handoff passes humanApproval=false (the gate was already decided) — that must not
      // rewrite what the run was SUBMITTED with, or /run reports approval as disabled.
      await submitPr(data, engine, parsed, [], undefined, false, null, false, false, undefined, "PI-MERGE");
      const row = stores.pull_requests.rows[0];
      assertEquals(row.process_key, "PI-CONV");
      assertEquals(row.human_approval_submitted, submitted, `handoff preserves submitted=${submitted}`);
    }
  });
});

test("submitPr handoffFrom: an internal hand-off preserves the stored escalation-steward flag AND its source (PR #1371 review)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#79";
    for (const [flag, source] of [[0, "default"], [1, "default"], [0, "explicit"], [1, "explicit"]] as const) {
      const stores: Record<string, { rows: any[]; key: string }> = {
        pull_requests: {
          rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 79, url: "https://github.com/owner/repo/pull/79", title: "t", status: "waiting_merge", current_round: 4, process_key: "PI-MERGE", auto_resolve_escalations: flag }],
          key: "pr_key",
        },
        escalations: { rows: [], key: "id" },
        pr_adjudications: { rows: [], key: "id" },
        pr_dependencies: { rows: [], key: "pr_key" },
        auto_resolve_escalations_sources: { rows: [{ subject_key: `pr:${PR_KEY}`, source, updated_at: "t" }], key: "subject_key" },
      };
      const data = { table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)), open: () => memOpen(stores) } as any;
      let seeded: any = null;
      const engine = { createInstance: async (req: any) => { seeded = req.variables; return { processInstanceKey: "PI-CONV" }; } } as any;
      const parsed = { repo: "owner/repo", number: 79, url: "https://github.com/owner/repo/pull/79", prKey: PR_KEY };
      // The reconverge worker forwards the stored flag as a plain boolean — an inherited value, not an override.
      await submitPr(data, engine, parsed, [], undefined, false, null, false, flag === 1, undefined, "PI-MERGE");
      assertEquals(stores.pull_requests.rows[0].process_key, "PI-CONV");
      assertEquals(stores.pull_requests.rows[0].auto_resolve_escalations, flag);
      assertEquals(stores.auto_resolve_escalations_sources.rows[0].source, source, `handoff keeps ${flag}/${source}`);
      assertEquals(seeded?.autoResolveEscalationsSource, source);
    }
  });
});

test("submitPr keyless recovery (PERSISTED_MAX_ROUNDS, null handoffFrom) preserves the stored escalation-steward flag AND its source (PR #1371 review)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#80";
    for (const [flag, source] of [[0, "default"], [1, "default"], [0, "explicit"], [1, "explicit"]] as const) {
      const stores: Record<string, { rows: any[]; key: string }> = {
        pull_requests: {
          rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 80, url: "https://github.com/owner/repo/pull/80", title: "t", status: "pending", current_round: 0, process_key: null, max_rounds: 7, auto_resolve_escalations: flag }],
          key: "pr_key",
        },
        escalations: { rows: [], key: "id" },
        pr_adjudications: { rows: [], key: "id" },
        pr_dependencies: { rows: [], key: "pr_key" },
        auto_resolve_escalations_sources: { rows: [{ subject_key: `pr:${PR_KEY}`, source, updated_at: "t" }], key: "subject_key" },
      };
      const data = { table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)), open: () => memOpen(stores) } as any;
      let seeded: any = null;
      const engine = { createInstance: async (req: any) => { seeded = req.variables; return { processInstanceKey: "PI-REC" }; } } as any;
      const parsed = { repo: "owner/repo", number: 80, url: "https://github.com/owner/repo/pull/80", prKey: PR_KEY };
      // The poller's keyless recovery forwards the run's flag as a plain boolean (inverted here to prove it is ignored).
      await submitPr(data, engine, parsed, [], PERSISTED_MAX_ROUNDS, false, null, false, flag !== 1, undefined, null);
      assertEquals(stores.pull_requests.rows[0].auto_resolve_escalations, flag);
      assertEquals(stores.auto_resolve_escalations_sources.rows[0].source, source, `recovery keeps ${flag}/${source}`);
      assertEquals(seeded?.autoResolveEscalationsSource, source);
    }
  });
});

// Issue #941 review: a redelivered `pr.reconverge` can arrive AFTER its successor has already
// settled the PR (merged/abandoned). The stale job still carries the OLD merge-loop instance key as
// `handoffFrom`, and the settled row's `process_key` still names that same instance, so an owner
// match ALONE would let the bypass treat the dead job as the row's live owner and restart
// convergence, clearing the settled state. The internal hand-off channel is fenced against a
// TERMINAL row outright: it dedupes idempotently and never resubmits. Only a DELIBERATE PUBLIC
// submission (no `handoffFrom`) may re-open a settled PR.
test("submitPr handoffFrom: a stale hand-off against a settled row is fenced, a public resubmit still re-opens (#941)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#78";
    const mk = () => {
      const stores: Record<string, { rows: any[]; key: string }> = {
        pull_requests: {
          // The successor convergence run MERGED the PR; the row is terminal (`merged`) but its
          // `process_key` still names the OLD merge-loop instance the redelivered job belongs to.
          rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 78, url: "https://github.com/owner/repo/pull/78", title: "t", status: "merged", current_round: 5, process_key: "PI-MERGE" }],
          key: "pr_key",
        },
        escalations: { rows: [], key: "id" },
        pr_adjudications: { rows: [], key: "id" },
        pr_dependencies: { rows: [], key: "pr_key" },
      };
      const data = { table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)), open: () => memOpen(stores) } as any;
      return { stores, data };
    };
    const parsed = { repo: "owner/repo", number: 78, url: "https://github.com/owner/repo/pull/78", prKey: PR_KEY };

    // The stale hand-off (owner key matches, but the row is terminal) is FENCED: it dedupes
    // idempotently, mints no instance, and leaves the settled row byte-for-byte untouched.
    const a = mk();
    let calls = 0;
    const engine = { createInstance: async () => ({ processInstanceKey: `PI-CONV-${++calls}` }) } as any;
    const stale = await submitPr(a.data, engine, parsed, [], undefined, false, null, false, false, true, "PI-MERGE");
    assertEquals((stale as any).alreadyRunning, true, "a stale hand-off against a terminal row dedupes instead of re-entering convergence");
    assertEquals(calls, 0, "no fresh instance is minted for the stale hand-off");
    assertEquals(a.stores.pull_requests.rows[0].status, "merged", "the settled row's state is untouched");
    assertEquals(a.stores.pull_requests.rows[0].process_key, "PI-MERGE", "the settled row's owner is untouched");

    // A deliberate PUBLIC resubmission of the same settled PR (no handoffFrom) still re-opens it —
    // the fence only closes the internal hand-off channel, never the terminal→resubmittable path.
    const b = mk();
    const resubmit = await submitPr(b.data, engine, parsed);
    assertEquals((resubmit as any).alreadyRunning, undefined);
    assertEquals(calls, 1);
    assertEquals(b.stores.pull_requests.rows[0].status, "converging");
    assertEquals(b.stores.pull_requests.rows[0].process_key, "PI-CONV-1");
  });
});

// Issue #941 review: if the adjudication reset fails AFTER the atomic reopen advanced `process_key`
// to the new convergence instance, the rollback cancels that instance — but leaving its key on the
// row would make the cancelled run the row's "owner". Once tracking derives `abandoned`, the stale
// hand-off fence would treat the reconverge retry as settled and end the merge loop with no live
// convergence owner. The rollback must RESTORE the prior row (owner key + status), so the retry is
// still the owning hand-off and re-enters convergence.
test("submitPr handoffFrom: a failed reset restores the prior owner so the hand-off retry re-enters (#941)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#79";
    const stores: Record<string, { rows: any[]; key: string }> = {
      pull_requests: {
        rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 79, url: "https://github.com/owner/repo/pull/79", title: "t", status: "waiting_merge", current_round: 4, process_key: "PI-MERGE", merge_requested: 0, merge_human_approval: 1 }],
        key: "pr_key",
      },
      escalations: { rows: [], key: "id" },
      pr_adjudications: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    let failReset = true;
    const open = () => {
      const real = memOpen(stores);
      return {
        ...real,
        exec: async (sql: string, ...rest: unknown[]) => {
          if (failReset && /DELETE FROM "pr_adjudications"/.test(sql)) throw new Error("boom: reset failed");
          return (real as any).exec(sql, ...rest);
        },
      };
    };
    const data = { table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)), open } as any;
    let calls = 0;
    const cancelled: string[] = [];
    const engine = {
      createInstance: async () => ({ processInstanceKey: `PI-CONV-${++calls}` }),
      cancelInstance: async (i: { processInstanceKey: string }) => {
        cancelled.push(i.processInstanceKey);
      },
    } as any;
    const parsed = { repo: "owner/repo", number: 79, url: "https://github.com/owner/repo/pull/79", prKey: PR_KEY };

    let threw = false;
    try {
      await submitPr(data, engine, parsed, [], undefined, false, null, false, false, true, "PI-MERGE");
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
    assertEquals(cancelled, ["PI-CONV-1"]);
    const row = stores.pull_requests.rows[0];
    assertEquals(row.process_key, "PI-MERGE", "rollback restores the prior owner, never leaves the cancelled key");
    assertEquals(row.status, "waiting_merge", "rollback restores the prior status");
    assertEquals(row.current_round, 4);
    // PR #950 review: the merge-policy projection is restored WITH ownership, never left as the
    // failed run's policy under the old owner (which /status would serve as authoritative).
    assertEquals(row.merge_requested, 0, "rollback restores the prior merge intent");
    assertEquals(row.merge_human_approval, 1, "rollback restores the prior approval state");

    failReset = false;
    const retry = await submitPr(data, engine, parsed, [], undefined, false, null, false, false, true, "PI-MERGE");
    assertEquals((retry as any).alreadyRunning, undefined, "the retried hand-off re-enters convergence");
    assertEquals(stores.pull_requests.rows[0].process_key, "PI-CONV-2");
  });
});

// Issue #1160: the per-run agent SLA — explicit > inherited (feature run) > own record > default — is
// seeded on the convergence loop, persisted, and re-seeded on the merge loop.
test("submitPr seeds + persists the per-run agent SLA; startMerge re-seeds it (#1160)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores, vars } = captureRoot();
    stores.run_agent_sla = { rows: [], key: "subject_key" };
    const parsed = { repo: "owner/repo", number: 61, url: "https://github.com/owner/repo/pull/61", prKey: "owner/repo#61" };
    await submitPr(data, engine, parsed, [], 20, false, null, false, false, undefined, null, null, null, { timeout: "PT6H", source: "explicit" });
    assertEquals(vars()?.agentSlaTimeout, "PT6H");
    assertEquals(vars()?.agentSlaSource, "explicit");
    assertEquals((stores.run_agent_sla.rows[0] as Record<string, unknown>).timeout, "PT6H");
    const row = stores.pull_requests.rows[0] as Record<string, unknown>;
    row.status = "converged";
    row.current_round = 1;
    await startMerge(data, engine, { ...parsed, round: 1 });
    assertEquals(vars()?.agentSlaTimeout, "PT6H", "the merge loop re-seeds the run's SLA");
    assertEquals(vars()?.agentSlaSource, "explicit");
  });
});

test("submitPr: a feature's PR inherits its run's SLA; no record falls back to the global default (#1160)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores, vars } = captureRoot();
    stores.run_agent_sla = {
      rows: [{ subject_key: "owner/repo#7", timeout: "PT4H", source: "label:size:large", updated_at: "x" }],
      key: "subject_key",
    };
    const pr = { repo: "owner/repo", number: 62, url: "https://github.com/owner/repo/pull/62", prKey: "owner/repo#62" };
    await submitPr(data, engine, pr, [], 20, false, "owner/repo#7");
    assertEquals(vars()?.agentSlaTimeout, "PT4H");
    assertEquals(vars()?.agentSlaSource, "label:size:large");
    const other = { repo: "owner/repo", number: 63, url: "https://github.com/owner/repo/pull/63", prKey: "owner/repo#63" };
    await submitPr(data, engine, other, [], 20, false, null);
    assertEquals(vars()?.agentSlaTimeout, AGENT_SLA_TIMEOUT);
    assertEquals(vars()?.agentSlaSource, "default");
  });
});

// PR #1163 review: a fresh start never reuses a prior run's record; a continuation keeps the PR's own.
test("submitPr: fresh starts re-resolve the SLA; hand-offs/re-enrollments keep the PR's own record (#1160)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores, vars } = captureRoot();
    stores.run_agent_sla = {
      rows: [
        { subject_key: "owner/repo#7", timeout: "PT4H", source: "label:size:large", updated_at: "x" },
        { subject_key: "owner/repo#64", timeout: "PT6H", source: "explicit", updated_at: "x" },
        { subject_key: "owner/repo#65", timeout: "PT6H", source: "explicit", updated_at: "x" },
      ],
      key: "subject_key",
    };
    const standalone = { repo: "owner/repo", number: 64, url: "https://github.com/owner/repo/pull/64", prKey: "owner/repo#64" };
    await submitPr(data, engine, standalone, [], 20, false, null);
    assertEquals(vars()?.agentSlaTimeout, AGENT_SLA_TIMEOUT, "a fresh restart without override falls back to the default");
    assertEquals(vars()?.agentSlaSource, "default");
    const linked = { repo: "owner/repo", number: 65, url: "https://github.com/owner/repo/pull/65", prKey: "owner/repo#65" };
    await submitPr(data, engine, linked, [], PERSISTED_MAX_ROUNDS, false, "owner/repo#7");
    assertEquals(vars()?.agentSlaTimeout, "PT6H", "a continuation keeps the PR's own explicit budget over the feature's");
    assertEquals(vars()?.agentSlaSource, "explicit");
  });
});

test("startMerge seeds mergeState so a dependency-timeout retry can read it (PR #1137 review)", async () => {
  await withGithubOff(async () => {
    const { data, engine, vars } = captureRoot();
    await startMerge(data, engine, {
      repo: "owner/repo",
      number: 9,
      url: "https://github.com/owner/repo/pull/9",
      prKey: "owner/repo#9",
      round: 1,
    });
    const v = vars() ?? {};
    assertEquals("mergeState" in v, true, "mergeState must be defined before the first wait-deps timeout");
    assertEquals(v.mergeState, null);
  });
});

// Issue #1223: Adopt reuses submitPr's per-prKey dedupe — adopting the same unmanaged PR twice (two
// operator clicks, or a click racing the auto-adopt pass) starts EXACTLY one loop, and drops the row.
test("adoptUnmanagedPr starts exactly one convergence loop and drops the unmanaged row (#1223)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#42";
    const stores: Record<string, { rows: any[]; key: string }> = {
      pull_requests: { rows: [], key: "pr_key" },
      escalations: { rows: [], key: "id" },
      pr_adjudications: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
      unmanaged_prs: { rows: [{ pr_key: PR_KEY, repo: "owner/repo" }], key: "pr_key" },
    };
    const data = { table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)), open: () => memOpen(stores), source: policySqlite().source } as any;
    let calls = 0;
    const engine = {
      createInstance: async () => {
        const id = ++calls;
        await new Promise((r) => setTimeout(r, 5));
        return { processInstanceKey: `PI-${id}` };
      },
    } as any;
    const parsed = { repo: "owner/repo", number: 42, url: "https://github.com/owner/repo/pull/42", prKey: PR_KEY };
    const results = await Promise.all([adoptUnmanagedPr(data, engine, parsed, undefined), adoptUnmanagedPr(data, engine, parsed, undefined)]);
    assertEquals(calls, 1, "two adopts of one PR create exactly one convergence instance");
    assertEquals(results.filter((r: any) => r.alreadyRunning === true).length, 1);
    assertEquals(stores.unmanaged_prs.rows.length, 0, "the adopted PR leaves the unmanaged list");
  });
});

// Issue #1223 review: Adopt must (a) never restart a converged PR, (b) actually restart a
// reconcile-orphaned row that still holds its dead `process_key` (and only drop the row once a loop
// owns it), and (c) clear a previous run's stale per-run auto-accept override for a NEW run.
function adoptFixture(row: any | null, policy: any[] = []) {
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
  const data = { table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)), open: () => memOpen(stores), source: policyDb.source } as any;
  let calls = 0;
  const engine = { createInstance: async () => ({ processInstanceKey: `PI-${++calls}` }), searchProcessInstances: async () => [] } as any;
  const parsed = { repo: "owner/repo", number: 43, url: "https://github.com/owner/repo/pull/43", prKey: PR_KEY };
  return { stores, data, engine, parsed, calls: () => calls, policyRows: policyDb.rows };
}

test("adoptUnmanagedPr: a fresh adoption inherits the project autoResolveEscalations default (PR #1371 review)", async () => {
  const prev = process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
  process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = "true";
  try {
    await withGithubOff(async () => {
      const f = adoptFixture(null);
      await adoptUnmanagedPr(f.data, f.engine, f.parsed, undefined, async () => null, async () => false);
      assertEquals(f.calls(), 1);
      assertEquals(f.stores.pull_requests.rows[0].auto_resolve_escalations, 1);
    });
  } finally {
    if (prev === undefined) delete process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
    else process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = prev;
  }
});

test("adoptUnmanagedPr does not restart an already-converged PR (#1223 review)", async () => {
  await withGithubOff(async () => {
    const f = adoptFixture({ status: "converged", process_key: "PI-old", merge_requested: 0 });
    const r: any = await adoptUnmanagedPr(f.data, f.engine, f.parsed, true);
    assertEquals(r.alreadyRunning, true);
    assertEquals(f.calls(), 0, "no new loop for a converged PR");
    assertEquals(f.stores.pull_requests.rows[0].merge_requested, 0, "its converge-only intent is untouched");
  });
});

test("adoptUnmanagedPr restarts a locally-merged row GitHub still reports OPEN, but not a confirmed merge (#1223 review)", async () => {
  await withGithubOff(async () => {
    const stale = adoptFixture({ status: "merged", process_key: "PI-old", merged_at: "x" });
    await adoptUnmanagedPr(stale.data, stale.engine, stale.parsed, undefined, async () => null, async () => false);
    assertEquals(stale.calls(), 1, "an open PR with a stale local merged state is restarted");
    assertEquals(stale.stores.unmanaged_prs.rows.length, 0);
    assertEquals(
      stale.stores.merges.rows.map((r: any) => r.outcome),
      ["merged-contradicted", "queued"],
      "the contradicted merged audit is retired so the canonical derivation no longer reads `merged`",
    );
    const done = adoptFixture({ status: "merged", process_key: "PI-old", merged_at: "x" });
    const r: any = await adoptUnmanagedPr(done.data, done.engine, done.parsed, undefined, async () => null, async () => true);
    assertEquals(r.alreadyRunning, true, "a confirmed merge holds the replay guard");
    assertEquals(done.calls(), 0);
    assertEquals(done.stores.merges.rows[0].outcome, "merged", "a confirmed merge keeps its audit");
    // An UNKNOWN confirmation is a retryable error: no loop, no audit change, and the row stays listed.
    const unk = adoptFixture({ status: "merged", process_key: "PI-old", merged_at: "x" });
    await assertRejects(() => adoptUnmanagedPr(unk.data, unk.engine, unk.parsed, undefined, async () => null, async () => null), Error, "merge state");
    assertEquals(unk.calls(), 0);
    assertEquals(unk.stores.merges.rows[0].outcome, "merged");
    assertEquals(unk.stores.unmanaged_prs.rows.length, 1, "an unknown merge confirmation never drops the unmanaged row");
  });
});

test("#1379 automatic adoptUnmanagedPr re-checks releases under the lock, throws, and never clears a release", async () => {
  await withGithubOff(async () => {
    const releaseSql: string[] = [];
    const withReleases = (f: ReturnType<typeof adoptFixture>, released: string[]) => {
      const base = f.data.open;
      f.data.open = () => {
        const o = base();
        return {
          ...o,
          query: async (sql: string, params: any[] = []) => {
            if (/pr_releases/.test(sql)) return released.map((pr_key) => ({ pr_key }));
            if (/task_completions|feature_escalations/.test(sql)) return [];
            return o.query(sql, params);
          },
          exec: async (sql: string, params: any[] = []) => {
            if (/pr_releases/.test(sql)) {
              releaseSql.push(sql);
              return { changed: 0 };
            }
            return o.exec(sql, params);
          },
        };
      };
      return f;
    };
    // Released (a leave answer won during the preflight): no loop, a THROW so the scan keeps the row.
    const rel = withReleases(adoptFixture(null), ["owner/repo#43"]);
    await assertRejects(() => adoptUnmanagedPr(rel.data, rel.engine, rel.parsed, undefined, async () => null, async () => false, true), Error, "leave answer");
    assertEquals(rel.calls(), 0);
    assertEquals(rel.stores.unmanaged_prs.rows.length, 1, "the unmanaged row stays listed for a manual Adopt");
    // Not released: automatic enrollment starts the loop but writes NO convergence cutoff.
    const ok = withReleases(adoptFixture(null), []);
    await adoptUnmanagedPr(ok.data, ok.engine, ok.parsed, undefined, async () => null, async () => false, true);
    assertEquals(ok.calls(), 1);
    assertEquals(releaseSql.length, 0, "automatic adoption never clears a release");
    // The explicit (operator) door still re-enters the PR and clears releases.
    const manual = withReleases(adoptFixture(null), ["owner/repo#43"]);
    await adoptUnmanagedPr(manual.data, manual.engine, manual.parsed, undefined, async () => null, async () => false);
    assertEquals(manual.calls(), 1);
    assert(releaseSql.length > 0, "an explicit adopt clears the release");
  });
});

test("#1379 automatic adoptUnmanagedPr re-checks committed operator cancels under the lock (a cancel during the preflight wins)", async () => {
  await withGithubOff(async () => {
    const withCancels = (f: ReturnType<typeof adoptFixture>, cancelled: string[]) => {
      const base = f.data.open;
      f.data.open = () => {
        const o = base();
        return {
          ...o,
          query: async (sql: string, params: any[] = []) => {
            if (/run_cancellations/.test(sql)) return cancelled.map((k) => ({ k }));
            if (/pr_releases|task_completions|feature_escalations/.test(sql)) return [];
            return o.query(sql, params);
          },
        };
      };
      return f;
    };
    const can = withCancels(adoptFixture({ status: "abandoned", process_key: "PI-old" }), ["PI-old"]);
    await assertRejects(() => adoptUnmanagedPr(can.data, can.engine, can.parsed, undefined, async () => null, async () => false, true), Error, "cancelled by an operator");
    assertEquals(can.calls(), 0, "no loop replaces the cancelled process key");
    assertEquals(can.stores.pull_requests.rows[0].process_key, "PI-old");
    assertEquals(can.stores.unmanaged_prs.rows.length, 1, "the row stays listed for a manual Adopt");
    // An unrelated cancellation does not block, and the explicit door still restarts a cancelled PR.
    const other = withCancels(adoptFixture({ status: "abandoned", process_key: "PI-old" }), ["PI-x"]);
    await adoptUnmanagedPr(other.data, other.engine, other.parsed, undefined, async () => null, async () => false, true);
    assertEquals(other.calls(), 1);
    const manual = withCancels(adoptFixture({ status: "abandoned", process_key: "PI-old" }), ["PI-old"]);
    await adoptUnmanagedPr(manual.data, manual.engine, manual.parsed, undefined, async () => null, async () => false);
    assertEquals(manual.calls(), 1);
  });
});

test("adoptUnmanagedPr via an alternate-case reference drops the scan's row (#1223 review)", async () => {
  await withGithubOff(async () => {
    const f = adoptFixture(null);
    f.stores.unmanaged_prs.rows = [{ pr_key: "Owner/Repo#43", repo: "Owner/Repo" }];
    await adoptUnmanagedPr(f.data, f.engine, f.parsed, undefined, async () => null);
    assertEquals(f.calls(), 1);
    assertEquals(f.stores.unmanaged_prs.rows.length, 0, "case-insensitive delete");
  });
});

test("adoptUnmanagedPr restarts a reconcile-orphaned row that keeps its dead process_key (#1223 review)", async () => {
  await withGithubOff(async () => {
    const f = adoptFixture({ status: "orphaned", process_key: "PI-dead" });
    const r: any = await adoptUnmanagedPr(f.data, f.engine, f.parsed, undefined);
    assertEquals(f.calls(), 1, "a fresh loop is started");
    assertEquals(r.alreadyRunning === true, false);
    assertEquals(f.stores.unmanaged_prs.rows.length, 0, "dropped only once a loop owns it");
  });
});

test("adoptUnmanagedPr clears a previous run's stale auto-accept override for a new run (#1223 review)", async () => {
  await withGithubOff(async () => {
    const f = adoptFixture({ status: "abandoned", process_key: "PI-old" }, [{ subject_key: "owner/repo#43", after_rounds: 3 }]);
    await adoptUnmanagedPr(f.data, f.engine, f.parsed, undefined);
    assertEquals(f.calls(), 1);
    assertEquals(f.policyRows().length, 0, "the new run inherits no stale override");
  });
});

// Issue #1223 review: a fork PR must be rejected BEFORE enrollment (capture-head throws for it), and the
// unmanaged row must stay listed so a human sees it.
test("adoptUnmanagedPr rejects a cross-repo (fork) PR and keeps it listed (#1223 review)", async () => {
  await withGithubOff(async () => {
    for (const headRepo of ["someone/repo", null]) {
      const f = adoptFixture(null);
      await assertRejects(
        () => adoptUnmanagedPr(f.data, f.engine, f.parsed, undefined, async () => ({ headRef: "patch-1", headRepo })),
        Error,
        "fork",
      );
      assertEquals(f.calls(), 0, "no loop for a fork");
      assertEquals(f.stores.unmanaged_prs.rows.length, 1, "the fork stays in the unmanaged list");
    }
    // Issue #1441: a fork whose author allows maintainer edits IS adoptable (its workspace clones the fork).
    const pushable = adoptFixture(null);
    await adoptUnmanagedPr(pushable.data, pushable.engine, pushable.parsed, undefined, async () => ({ headRef: "patch-1", headRepo: "someone/repo", headDefaultBranch: "main", maintainerCanModify: true }));
    assertEquals(pushable.calls(), 1, "a pushable fork is adopted");
    const same = adoptFixture(null);
    await adoptUnmanagedPr(same.data, same.engine, same.parsed, undefined, async () => ({ headRef: "x", headRepo: "OWNER/Repo" }));
    assertEquals(same.calls(), 1, "a same-repo head (case-insensitive) is adoptable");
  });
});

// Issue #1223 review: concurrent first-time adopts of case variants resolve identity INSIDE the shared
// lowercase policy lock, so exactly one loop starts.
test("concurrent case-variant adopts start exactly one loop (#1223 review)", async () => {
  await withGithubOff(async () => {
    const f = adoptFixture(null);
    const upper = { repo: "Owner/Repo", number: 43, url: "https://github.com/Owner/Repo/pull/43", prKey: "Owner/Repo#43" };
    const results: any[] = await Promise.all([adoptUnmanagedPr(f.data, f.engine, f.parsed, undefined, async () => null), adoptUnmanagedPr(f.data, f.engine, upper, undefined, async () => null)]);
    assertEquals(f.calls(), 1, "one loop across case variants");
    assertEquals(f.stores.pull_requests.rows.length, 1);
    assertEquals(results.filter((r) => r.alreadyRunning === true).length, 1);
  });
});

// PR #1314 review: a KEYLESS internal handoff retry (the first attempt wrote `process_key = null`) is
// no longer owner-matched, but it is still the internal handoff carrying the stale `autoMerge=true` —
// it must preserve the operator's durable merge hold, never reset `merge_requested` to 1.
test("submitPr handoffFrom: a keyless handoff retry preserves the operator merge hold (issue #1140)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#80";
    const stores: Record<string, { rows: any[]; key: string }> = {
      pull_requests: {
        rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 80, url: "https://github.com/owner/repo/pull/80", title: "t", status: "waiting_review", current_round: 4, process_key: null, merge_requested: 0, merge_human_approval: 0 }],
        key: "pr_key",
      },
      escalations: { rows: [], key: "id" },
      pr_adjudications: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const data = { table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)), open: () => memOpen(stores) } as any;
    const engine = { createInstance: async () => ({ processInstanceKey: "PI-CONV-9" }), cancelInstance: async () => {} } as any;
    const parsed = { repo: "owner/repo", number: 80, url: "https://github.com/owner/repo/pull/80", prKey: PR_KEY };
    await submitPr(data, engine, parsed, [], undefined, false, null, false, false, true, "PI-MERGE");
    assertEquals(stores.pull_requests.rows[0].process_key, "PI-CONV-9");
    assertEquals(stores.pull_requests.rows[0].merge_requested, 0, "the hold survives the keyless retry");
  });
});

// Issue #1071: before a feature opens its PR, the implement-cell agent's lease must be projected onto
// the feature row (resolved through the feature's callActivity child instance).
function featureActivationFetch(children: Record<string, string[]>, jobs: Record<string, unknown[]>) {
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

function featureLeaseFixture(run: Record<string, unknown>) {
  const stores: Record<string, { rows: unknown[]; key: string }> = { feature_runs: { rows: [run], key: "feature_key" } };
  return {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;
}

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
// Issue #1125: a repeat submit of a live loop through the convergence door is 200 OK with the LIVE
// processInstanceKey, `effective` read back from the row projection (`merge_requested` & co — what
// `/status` and finalize read), and an accurate applied/unchanged/ignored split. Includes an
// `autoMerge:true` request against a review-only loop, whose merge intent is fixed once set.
test("startConvergenceLoop repeat submit adopts the live loop with an accurate reconcile report (#1125)", async () => {
  const { default: startConvergenceLoop } = await import("../operations/startConvergenceLoop.ts");
  const { noopLog } = await import("../test/log.ts");
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#91";
    const live = {
      pr_key: PR_KEY, repo: "owner/repo", number: 91, status: "converging", process_key: "PI-live",
      root_request_key: PR_KEY, merge_requested: 0, converged_at: null, max_rounds: 5,
      auto_resolve_escalations: 0, custom_instructions: 0, custom_instructions_text: null,
    };
    const policyDb = policySqlite();
    const stores: Record<string, { rows: unknown[]; key: string }> = {
      pull_requests: { rows: [live], key: "pr_key" },
      escalations: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
      run_agent_sla: { rows: [{ subject_key: PR_KEY, timeout: "PT3H", source: "label:size/L" }], key: "subject_key" },
      // The ONE policy resolver (issue #1139) journals and commits through the table seam.
      auto_accept_policies: { rows: [], key: "subject_key" },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
      open: () => memOpen(stores),
      source: policyDb.source,
    } as any;
    const engine = {
      createInstance: () => Promise.reject(new Error("must not start a second loop")),
      searchProcessInstances: () =>
        Promise.resolve([{ processInstanceKey: "PI-live", state: "ACTIVE", processDefinitionId: "convergence-loop" }]),
      setVariables: () => Promise.resolve({}),
    } as any;
    const app = { data, engine, log: noopLog() } as any;
    const call = (body: Record<string, unknown>) =>
      startConvergenceLoop({ req: {} as any, params: {}, query: {}, body } as any, app) as Promise<any>;

    const res = await call({
      pr: PR_KEY, autoMerge: true, maxRounds: 9, autoResolveEscalations: true,
      customInstructions: "steer", dependsOn: ["owner/repo#89"],
    });
    assertEquals(res.status, 200);
    assertEquals(res.body.outcome, "adopted");
    assertEquals(res.body.processInstanceKey, "PI-live", "the caller is handed the live run");
    assertEquals(res.body.effective.autoMerge, false, "merge intent is fixed once set — still review-only");
    assertEquals(res.body.effective.convergeOnly, true);
    assertEquals(res.body.effective.maxRounds, 5);
    assertEquals(res.body.effective.autoResolveEscalations, true);
    assertEquals(res.body.effective.customInstructions.present, false);
    assertEquals(res.body.effective.agentSla, { timeout: "PT3H", source: "label:size/L" }, "the live run's persisted SLA is reported");
    assertEquals(res.body.warnings, [], "no free-text warning");
    assertEquals(res.body.reconciled.ignored.map((i: any) => i.field).sort(), ["autoMerge", "customInstructions", "maxRounds"]);
    assertEquals(res.body.reconciled.applied, [
      { field: "autoResolveEscalations", from: false, to: true },
      { field: "dependsOn", from: [], to: ["owner/repo#89"] },
    ]);
    assertEquals(res.body.reconciled.unchanged, []);

    // A review-only caller against an auto-merging loop: the narrowing IS applied and reported.
    (stores.pull_requests.rows[0] as any).merge_requested = 1;
    const narrowed = await call({ pr: PR_KEY, autoMerge: false, autoResolveEscalations: true, dependsOn: ["owner/repo#89"] });
    assertEquals(narrowed.status, 200);
    assertEquals(narrowed.body.effective.autoMerge, false);
    assertEquals(narrowed.body.reconciled.applied, [{ field: "autoMerge", from: true, to: false }]);
    assertEquals(narrowed.body.reconciled.unchanged.sort(), ["autoResolveEscalations", "dependsOn"]);
    assertEquals(narrowed.body.reconciled.ignored, []);

    // autoAcceptAfterRounds IS applied to the live run; an explicit agentSlaTimeout is ignored.
    const policy = await call({ pr: PR_KEY, autoAcceptAfterRounds: 3, agentSlaTimeout: "PT1H" });
    assertEquals(policy.status, 200);
    assertEquals(policy.body.reconciled.applied, [{ field: "autoAcceptAfterRounds", from: null, to: 3 }]);
    assertEquals(policy.body.reconciled.ignored.map((i: any) => i.field), ["agentSlaTimeout"]);
    const again = await call({ pr: PR_KEY, autoAcceptAfterRounds: 3 });
    assertEquals(again.body.reconciled.unchanged, ["autoAcceptAfterRounds"]);

    // `convergeOnly` alone (either value) is the merge-intent alias and is reconciled too.
    const aliasFalse = await call({ pr: PR_KEY, convergeOnly: false });
    // (the loop was narrowed to review-only above, so a widening alias is reported as ignored)
    assertEquals(aliasFalse.body.reconciled.ignored.map((i: any) => i.field), ["autoMerge"], "convergeOnly:false ⇒ autoMerge:true is reconciled, not dropped");
    const aliasTrue = await call({ pr: PR_KEY, convergeOnly: true });
    assertEquals(aliasTrue.body.reconciled.unchanged, ["autoMerge"]);
    // Both supplied: autoMerge wins and the adopted response carries the precedence warning.
    const both = await call({ pr: PR_KEY, autoMerge: false, convergeOnly: false });
    assertEquals(both.body.warnings, ["convergeOnly was ignored because autoMerge was also supplied (autoMerge wins)"]);

    // A legacy row (merge_requested NULL): unknown intent gets its own reason, not "fixed once set".
    (stores.pull_requests.rows[0] as any).merge_requested = null;
    const legacy = await call({ pr: PR_KEY, autoMerge: true });
    assertEquals(legacy.body.reconciled.ignored.length, 1);
    assertEquals(legacy.body.reconciled.ignored[0].field, "autoMerge");
    assertEquals(/unknown/.test(legacy.body.reconciled.ignored[0].reason), true);

    // Round budget: an explicit row value is reported as such; a repeat of the same value is unchanged.
    assertEquals(legacy.body.effective.maxRoundsSource, "explicit");
    const sameBudget = await call({ pr: PR_KEY, maxRounds: 5 });
    assertEquals(sameBudget.body.reconciled.unchanged, ["maxRounds"], "a repeated, equal maxRounds is a no-op, not ignored");
    assertEquals(sameBudget.body.reconciled.ignored, []);

    // A legacy row with no max_rounds and no readable engine var: the default budget, labelled as such.
    (stores.pull_requests.rows[0] as any).max_rounds = null;
    const legacyDefault = await call({ pr: PR_KEY, maxRounds: MAX_ROUNDS });
    assertEquals(legacyDefault.body.effective.maxRounds, MAX_ROUNDS);
    assertEquals(legacyDefault.body.effective.maxRoundsSource, "legacy-default");
    assertEquals(legacyDefault.body.reconciled.unchanged, ["maxRounds"]);
    const legacyDiffers = await call({ pr: PR_KEY, maxRounds: 2 });
    assertEquals(legacyDiffers.body.reconciled.ignored.map((i: any) => i.field), ["maxRounds"]);
    assertEquals(legacyDiffers.body.reconciled.ignored[0].reason.includes(`(${MAX_ROUNDS}, the legacy default)`), true);

    // A legacy row whose live instance was seeded with maxRounds=8: that is the effective budget.
    engine.searchVariables = (q: any) =>
      Promise.resolve(
        q.name === "maxRounds" ? [{ name: "maxRounds", processInstanceKey: "PI-live", scopeKey: "PI-live", value: "8" }] : [],
      );
    const legacyEngine = await call({ pr: PR_KEY, maxRounds: 8 });
    assertEquals(legacyEngine.body.effective.maxRounds, 8);
    assertEquals(legacyEngine.body.effective.maxRoundsSource, "legacy-engine");
    assertEquals(legacyEngine.body.reconciled.unchanged, ["maxRounds"]);
    const legacyEngineDiffers = await call({ pr: PR_KEY, maxRounds: 3 });
    assertEquals(legacyEngineDiffers.body.reconciled.ignored[0].reason.includes("(8, seeded on the legacy run)"), true);

    // A FAILED engine read is an error, never the legacy default: the budget is reported unknown with
    // the error, and an equal-to-default request is NOT classified unchanged (it fails clearly).
    engine.searchVariables = () => Promise.reject(new Error("engine down"));
    const failed = await call({ pr: PR_KEY, maxRounds: MAX_ROUNDS });
    assertEquals(failed.body.effective.maxRounds, null);
    assertEquals(failed.body.effective.maxRoundsSource, "unknown");
    assertEquals(/engine down/.test(failed.body.effective.maxRoundsError), true);
    assertEquals(failed.body.reconciled.unchanged, []);
    assertEquals(failed.body.reconciled.ignored.map((i: any) => i.field), ["maxRounds"]);
    assertEquals(/could not be read.*engine down/.test(failed.body.reconciled.ignored[0].reason), true);

    // Issue #1328: discarded dependency references are reported as ignored WITH a reason, end to end —
    // malformed, self-referencing (key and PR URL), and mixed with a valid new edge.
    const depKeys = () => stores.pr_dependencies.rows.map((r: any) => r.depends_on_key).sort();
    const mixed = await call({
      pr: PR_KEY,
      dependsOn: ["not-a-pr", PR_KEY, "https://github.com/owner/repo/pull/91", "owner/repo#90"],
    });
    assertEquals(mixed.status, 200);
    assertEquals(depKeys(), ["owner/repo#89", "owner/repo#90"], "only the valid ref becomes an edge");
    assertEquals(mixed.body.reconciled.applied, [
      { field: "dependsOn", from: ["owner/repo#89"], to: ["owner/repo#89", "owner/repo#90"] },
    ]);
    assertEquals(mixed.body.reconciled.ignored.map((i: any) => i.field), ["dependsOn"]);
    const reason = mixed.body.reconciled.ignored[0].reason;
    assertEquals(reason.includes('"not-a-pr" (not a PR reference'), true, reason);
    assertEquals(reason.includes(`"${PR_KEY}" (a PR cannot depend on itself)`), true, reason);
    assertEquals(reason.includes('"https://github.com/owner/repo/pull/91" (a PR cannot depend on itself)'), true, reason);
    assertEquals(mixed.body.reconciled.unchanged.includes("dependsOn"), false);
    // Only-invalid refs: nothing applied, ignored with reason, never folded into "unchanged".
    const onlyBad = await call({ pr: PR_KEY, dependsOn: ["garbage"] });
    assertEquals(depKeys(), ["owner/repo#89", "owner/repo#90"]);
    assertEquals(onlyBad.body.reconciled.applied, []);
    assertEquals(onlyBad.body.reconciled.unchanged, []);
    assertEquals(onlyBad.body.reconciled.ignored.map((i: any) => i.field), ["dependsOn"]);
  });
});
