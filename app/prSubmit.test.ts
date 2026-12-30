// Tests for app/prSubmit.ts — split out of app/service.test.ts (issue #1473).

import { policySqlite } from "../test/policySqlite.ts";
import { withTrackingViews } from "../test/trackingViews.ts";
import { AGENT_SLA_TIMEOUT } from "./agentSla.ts";
import { withMergePolicyLock } from "./mergePolicyLock.ts";
import { parsePr } from "./prParse.ts";
import { persistedMaxRounds } from "./prProjection.ts";
import { recordRunPriority } from "./priority.ts";
import { prepareMergeStart, startMerge, submitPr } from "./prSubmit.ts";
import { repoEnvelopeVars } from "./repoEnvelope.ts";
import { MAX_ACK_RETRIES, MAX_ADVERSARIAL_PASSES, MAX_ROUNDS, PERSISTED_MAX_ROUNDS } from "./serviceConfig.ts";
import { assert, assertEquals, assertRejects } from "#test-assert";
import { test } from "node:test";
import { adoptHead, adoptLoop, captureConvergeOnly, captureRoot, captureVars, memOpen, memTable, rollbackOnThrow, withGithubHead, withGithubOff } from "../test/serviceHarness.ts";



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
        if (/"repo_locks"/.test(sql)) return { changed: 1 }; // the pre-create lock admission (PR #1778 review)
        throw new Error(`unexpected exec sql: ${sql}`);
      },
      // The tx channel is unused here — the submit fails at the adjudication reset, after the
      // dependency registration — but the double must still offer it (registerDependencies runs
      // its DELETE+INSERTs through `tx` since the round-3 atomicity fix).
      tx: async (fn: (q: { query: () => Promise<any[]>; exec: (sql: string, params?: any[]) => Promise<{ changed: number }> }) => Promise<unknown>) =>
        rollbackOnThrow(stores, () => fn({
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
        })),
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

// Issue #1782: the close+reopen intent is keyed by PR in `pr_close_intents`, so replacing the owner never
// moves, clears or restores it, and the run-scoped `fresh_head_run_head` carries over unchanged.
for (const marker of ["h1", "toggle-pending:h1@2", null] as const) {
  test(`submitPr resubmit never touches the close intent and keeps fresh_head_run_head (${marker})`, async () => {
    await withGithubOff(async () => {
      const { data, engine, stores } = captureRoot();
      (stores.pull_requests.rows as unknown[]).push({
        pr_key: "owner/repo#8",
        repo: "owner/repo",
        number: 8,
        url: "https://github.com/owner/repo/pull/8",
        status: "abandoned", // cancelled run -> re-open path
        current_round: 3,
        fresh_head_run_head: marker,
      });
      const intent = { pr_key: "owner/repo#8", state: "closed-observed", head: "h1", requested_at: "t", updated_at: "t" };
      stores.pr_close_intents = { rows: [intent], key: "pr_key" } as (typeof stores)[string];
      await submitPr(data, engine, { repo: "owner/repo", number: 8, url: "https://github.com/owner/repo/pull/8", prKey: "owner/repo#8" });
      const pr = stores.pull_requests.rows[0] as Record<string, unknown>;
      assertEquals(pr.fresh_head_run_head, marker);
      assertEquals(stores.pr_close_intents.rows, [intent]);
    });
  });
}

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

test("a PR takes the priority of the run that opened it, and its merge run keeps it (issue #2053)", async () => {
  await withGithubOff(async () => {
    const { data, engine, stores, vars } = captureRoot();
    stores.run_priorities = { rows: [], key: "subject_key" };
    const pr = { repo: "owner/repo", number: 8, url: "https://github.com/owner/repo/pull/8", prKey: "owner/repo#8" };
    await recordRunPriority(data, "owner/repo#1", { priority: 2, source: "label" });
    await submitPr(data, engine, pr, [], 20, false, "owner/repo#1");
    assertEquals(vars()?.priority, 2);
    const prep = await prepareMergeStart(data, engine, { ...pr, round: 2 });
    // An operator's change while the merge was prepared still counts.
    await recordRunPriority(data, pr.prKey, { priority: 1, source: "operator" });
    await startMerge(data, engine, { ...pr, round: 2 }, prep);
    assertEquals(vars()?.priority, 1);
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

// PR #1791 review: `reopenRow` never writes `fresh_head_run_head`, so a failed resubmission's rollback
// must not restore a stale snapshot of it — a nudge completed while the submit was in flight would
// be erased, and the next waiting pass could close/reopen the same SHA again.
test("submitPr rollback never restores a stale fresh_head_run_head over a concurrently completed nudge (#1782)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#81";
    const stores: Record<string, { rows: any[]; key: string }> = {
      pull_requests: {
        rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 81, url: "https://github.com/owner/repo/pull/81", title: "t", status: "waiting_merge", current_round: 4, process_key: "PI-MERGE", fresh_head_run_head: "old-head" }],
        key: "pr_key",
      },
      escalations: { rows: [], key: "id" },
      pr_adjudications: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    // A step AFTER the reopen commits fails (persisting the auto-resolve source), and a nudge for the new
    // head completed just before it — a committed concurrent write the rollback must not clobber.
    const mem = withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key));
    const table = (name: string, key: string) => {
      const t = mem(name, key);
      if (name !== "auto_resolve_escalations_sources") return t;
      const boom = () => {
        stores.pull_requests.rows[0].fresh_head_run_head = "new-head";
        return Promise.reject(new Error("boom: source persist failed"));
      };
      return { ...t, insert: boom, update: boom };
    };
    const data = { table, open: () => memOpen(stores) } as any;
    const engine = {
      createInstance: async () => ({ processInstanceKey: "PI-CONV-1" }),
      cancelInstance: async () => {},
    } as any;
    const parsed = { repo: "owner/repo", number: 81, url: "https://github.com/owner/repo/pull/81", prKey: PR_KEY };
    let threw = false;
    try {
      await submitPr(data, engine, parsed, [], undefined, false, null, false, false, true, "PI-MERGE");
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
    const row = stores.pull_requests.rows[0];
    assertEquals(row.process_key, "PI-MERGE");
    assertEquals(row.fresh_head_run_head, "new-head", "the completed nudge survives the rollback");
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

// PR #1809 review: the adjudication reset commits atomically WITH the owner publication, so a step that
// fails AFTER that commit (here: persisting the auto-resolve source) must restore BOTH the prior owner and
// the prior owner's saved rulings — the restored run must never silently lose its adjudications.
test("submitPr: a failure after the reopen commits restores the prior owner AND its adjudications (#1809)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#83";
    const ruling = { id: 7, pr_key: PR_KEY, question_fingerprint: "fp-a", answer: "close it", adjudicated_by: "op", adjudicated_kind: "human", adjudicated_at: "t", invalidated_at: null, source_completion_id: null };
    const stores: Record<string, { rows: any[]; key: string }> = {
      pull_requests: {
        rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 83, url: "https://github.com/owner/repo/pull/83", title: "t", status: "waiting_merge", current_round: 4, process_key: "PI-MERGE" }],
        key: "pr_key",
      },
      escalations: { rows: [], key: "id" },
      pr_adjudications: { rows: [{ ...ruling }, { ...ruling, id: 8, pr_key: "owner/repo#84" }], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const mem = withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key));
    const table = (name: string, key: string) => {
      const t = mem(name, key);
      if (name !== "auto_resolve_escalations_sources") return t;
      const boom = () => Promise.reject(new Error("boom: source persist failed"));
      return { ...t, insert: boom, update: boom };
    };
    const data = { table, open: () => memOpen(stores) } as any;
    const cancelled: string[] = [];
    const engine = {
      createInstance: async () => ({ processInstanceKey: "PI-CONV-1" }),
      cancelInstance: async (i: { processInstanceKey: string }) => {
        cancelled.push(i.processInstanceKey);
      },
    } as any;
    const parsed = { repo: "owner/repo", number: 83, url: "https://github.com/owner/repo/pull/83", prKey: PR_KEY };
    await assertRejects(() => submitPr(data, engine, parsed, [], undefined, false, null, false, false, true, "PI-MERGE"));
    assertEquals(cancelled, ["PI-CONV-1"]);
    const row = stores.pull_requests.rows[0];
    assertEquals(row.process_key, "PI-MERGE", "the prior owner is restored");
    assertEquals(row.status, "waiting_merge");
    const kept = stores.pr_adjudications.rows.filter((r) => r.pr_key === PR_KEY);
    assertEquals(kept, [ruling], "the prior owner's saved rulings are restored with its ownership");
    assertEquals(stores.pr_adjudications.rows.filter((r) => r.pr_key === "owner/repo#84").length, 1, "another PR's rulings are untouched");
  });
});

// Issue #1890: the wave poller abandons the PR (and its plan tasks) AFTER the reopen commits, then a later
// submit step fails. The rollback must NOT restore the old owner and rulings over the abandoned row — it
// restores only while the row still matches what the reopen wrote.
test("submitPr: an abandonment committed after the reopen wins over the failed submit's rollback (#1890)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#85";
    const ruling = { id: 9, pr_key: PR_KEY, question_fingerprint: "fp-a", answer: "close it", adjudicated_by: "op", adjudicated_kind: "human", adjudicated_at: "t", invalidated_at: null, source_completion_id: null };
    const stores: Record<string, { rows: any[]; key: string }> = {
      pull_requests: {
        rows: [{ pr_key: PR_KEY, repo: "owner/repo", number: 85, url: "https://github.com/owner/repo/pull/85", title: "t", status: "waiting_merge", current_round: 4, process_key: "PI-MERGE" }],
        key: "pr_key",
      },
      escalations: { rows: [], key: "id" },
      pr_adjudications: { rows: [{ ...ruling }], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const mem = withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key));
    const table = (name: string, key: string) => {
      const t = mem(name, key);
      if (name !== "auto_resolve_escalations_sources") return t;
      const boom = () => {
        // The poller's abandonment commits between the reopen and this failing step.
        Object.assign(stores.pull_requests.rows[0], { status: "abandoned" });
        return Promise.reject(new Error("boom: source persist failed"));
      };
      return { ...t, insert: boom, update: boom };
    };
    const data = { table, open: () => memOpen(stores) } as any;
    const engine = {
      createInstance: async () => ({ processInstanceKey: "PI-CONV-1" }),
      cancelInstance: async () => {},
    } as any;
    const parsed = { repo: "owner/repo", number: 85, url: "https://github.com/owner/repo/pull/85", prKey: PR_KEY };
    await assertRejects(() => submitPr(data, engine, parsed, [], undefined, false, null, false, false, true, "PI-MERGE"));
    const row = stores.pull_requests.rows[0];
    assertEquals(row.status, "abandoned", "the abandonment is not overwritten");
    assertEquals(row.process_key, "PI-CONV-1", "the old owner is not revived");
    assertEquals(stores.pr_adjudications.rows.length, 0, "the old rulings are not revived on an abandoned run");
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

test("a lock-set widening whose instance rollback FAILED is not retried (PR #1613 review)", async () => {
  const { nonRetryableUnlessRolledBack } = await import("./prSubmit.ts");
  const { RepoLockSetWidenedError } = await import("./repoLockStore.ts");
  const widened = new RepoLockSetWidenedError(["a/b", "c/d"]);
  // Confirmed rollback: the widening stays retryable by the outermost lock set.
  assertEquals(nonRetryableUnlessRolledBack(widened, true, "a/b#1"), widened);
  // Unconfirmed rollback: a retry would create a second instance alongside a possibly-live first one.
  const out = nonRetryableUnlessRolledBack(widened, false, "a/b#1");
  assertEquals(out instanceof RepoLockSetWidenedError, false);
  assert(out instanceof Error);
  assertEquals(out.cause, widened);
  // Any other error passes through unchanged either way.
  const other = new Error("boom");
  assertEquals(nonRetryableUnlessRolledBack(other, false, "a/b#1"), other);
});

// PR #1791 review: first-owner publication is serialised with an owner-bound abandon. When the abandon wins
// (the keyless row is already `abandoned` once the instance exists), the run never enrols onto the retired
// row: the publish is refused and the just-created instance is rolled back.
test("submitPr first-submit refuses to enrol onto a row abandoned during createInstance and rolls back", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#78";
    const stores: Record<string, { rows: any[]; key: string }> = {
      pull_requests: { rows: [], key: "pr_key" },
      escalations: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
    };
    const data = {
      table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
      open: () => memOpen(stores as any),
    } as any;
    const cancelled: string[] = [];
    const engine = {
      createInstance: () => {
        for (const r of stores.pull_requests.rows) if (r.pr_key === PR_KEY) r.status = "abandoned";
        return Promise.resolve({ processInstanceKey: "PI-78" });
      },
      cancelInstance: (input: { processInstanceKey: string }) => {
        cancelled.push(input.processInstanceKey);
        return Promise.resolve();
      },
    } as any;
    await assertRejects(() => submitPr(data, engine, { repo: "owner/repo", number: 78, url: "https://github.com/owner/repo/pull/78", prKey: PR_KEY }));
    assertEquals(cancelled, ["PI-78"]);
    assertEquals(stores.pull_requests.rows[0]?.process_key ?? null, null, "the abandoned row never gains the new owner");
  });
});
