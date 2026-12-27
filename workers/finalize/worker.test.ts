// Red/green for the per-request review-only override (`convergeOnly`). `pr.finalize` decides,
// on convergence, whether to hand the PR to the merge-loop (auto-merge) or rest it at `converged`
// (review-only). The global default is `NANO_PR_AUTO_MERGE` (on), but a single submission can pin
// review-only by carrying `convergeOnly: true` on the instance. These drive the worker against an
// in-memory data layer + a capturing engine and assert the hand-off happens iff auto-merge is on
// AND the request did not force convergence-only.
import { AsyncResource } from "node:async_hooks";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { EngineBackpressureError } from "../../app/engineCreate.ts";
import { noopLog } from "../../test/log.ts";
import { type ConvergedDraftPromoter, makeHandler } from "./worker.ts";
import { withMergePolicyLock } from "../../app/mergePolicyLock.ts";
import { MERGE_PROCESS_ID } from "../../app/serviceConfig.ts";
import { tryRepoLock, withRepoLock } from "../../app/repoLockStore.ts";
import { withCancelKeyLock } from "../../app/runTerminal.ts";
import { adjudicationFingerprint } from "../../app/adjudications.ts";
import { withAgentResult } from "../../app/supervisorPushBridge.ts";
import { scopeRulingQuestion } from "../../app/scopeRuling.ts";

// Never reach GitHub: the converged-draft promotion (issue #2051) is stubbed.
const handler = withAgentResult(makeHandler(async () => "not-applicable"));

function fakeApp() {
  const stores: Record<string, Record<string, unknown>[]> = {
    pull_requests: [],
    rounds: [],
  };
  const createdProcesses: string[] = [];
  const engineStates: Record<string, string> = {};
  const cancelled: string[] = [];
  return {
    cancelled,
    createdProcesses,
    engineStates,
    stores,
    app: {
      data: {
        // startMerge commits the lock rebind + owner update in one `serialTx` (PR #1331); this double
        // has no lock rows, so the raw SQL surface is inert (no prior owner → no rebind query runs).
        // The provisional-round withdrawal (#1821 review) is the one raw DELETE finalize issues: emulate it.
        open: () => ({
          tx: <T>(fn: (q: unknown) => Promise<T>) => fn({ exec: async () => ({ changed: 0 }), query: async () => [] }),
          exec: async (sql: string, args: unknown[] = []) => {
            if (!sql.startsWith(`DELETE FROM "rounds"`)) return { changed: 0 };
            const before = stores.rounds.length;
            stores.rounds = stores.rounds.filter((r) => !(r.pr_key === args[0] && r.round_no === args[1] && r.status === "converged" && r.process_instance_key === args[2]));
            return { changed: before - stores.rounds.length };
          },
          query: async () => [],
        }),
        table(name: string, key: string) {
          const store = (stores[name] ??= []);
          return {
            // biome-ignore lint/plugin: in-memory test double for the data layer
            get: (k: unknown) => Promise.resolve(store.find((r) => r[key] === k)),
            // biome-ignore lint/plugin: in-memory test double for the data layer
            find: (q: Record<string, unknown>) =>
              Promise.resolve(store.filter((r) => Object.entries(q).every(([f, v]) => r[f] === v))),
            // biome-ignore lint/plugin: in-memory test double for the data layer
            insert: (row: Record<string, unknown>) => {
              store.push(row);
              return Promise.resolve(store.length);
            },
            // biome-ignore lint/plugin: in-memory test double for the data layer
            update: (k: unknown, patch: Record<string, unknown>) => {
              const row = store.find((r) => r[key] === k);
              if (row) Object.assign(row, patch);
              return Promise.resolve(row);
            },
          };
        },
      },
      engine: {
        createInstance: (req: { processDefinitionId: string }) => {
          createdProcesses.push(req.processDefinitionId);
          return Promise.resolve({ processInstanceKey: "MERGE-1" });
        },
        cancelInstance: (req: { processInstanceKey: string }) => {
          cancelled.push(req.processInstanceKey);
          return Promise.resolve();
        },
        // Engine liveness for a provisional cancellation (PR #1613 review): absent = not found.
        searchProcessInstances: (req: { processInstanceKeys: string[] }) => {
          const k = req.processInstanceKeys[0] ?? "";
          const st = engineStates[k];
          if (st === "THROW") return Promise.reject(new Error("engine unreachable"));
          return Promise.resolve(st ? [{ processInstanceKey: k, state: st }] : []);
        },
      },
      log: noopLog(),
    },
  };
}

const BASE_VARS = {
  prKey: "owner/repo#5",
  repo: "owner/repo",
  prNumber: 5,
  prUrl: "https://github.com/owner/repo/pull/5",
  round: 2,
  summary: "looks good",
};

// Auto-retro reads plan tables this fixture doesn't populate; disable it so the terminal
// `converged` path doesn't spuriously probe for a retro. The hand-off decision under test is
// independent of retro. Auto-merge is left at its default (on): `AUTO_MERGE` is computed once at
// `app/service.ts` import time and captured by the imported handler, so toggling
// `NANO_PR_AUTO_MERGE` here would be a no-op — only `NANO_AUTO_RETRO` is read dynamically.
function withRetroOff(run: () => Promise<void>): Promise<void> {
  const prevRetro = process.env["NANO_AUTO_RETRO"];
  process.env["NANO_AUTO_RETRO"] = "0";
  return run().finally(() => {
    if (prevRetro == null) delete process.env["NANO_AUTO_RETRO"];
    else process.env["NANO_AUTO_RETRO"] = prevRetro;
  });
}

test("finalize with convergeOnly=true rests the PR at converged and never starts the merge-loop", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
    await handler({ variables: { ...BASE_VARS, convergeOnly: true } } as never, app as never);

    // No merge-loop instance started even though auto-merge is on globally …
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), false);
    // … and the PR rests at the review-only terminal status.
    const pr = stores.pull_requests[0];
    assertEquals(pr.status, "converged");
  });
});

test("finalize with convergeOnly absent hands off to the merge-loop when auto-merge is on", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
    await handler({ variables: { ...BASE_VARS } } as never, app as never);

    // The default (env-governed) path starts the merge-loop and parks the PR in the merge stage.
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), true);
    const pr = stores.pull_requests[0];
    assertEquals(pr.status, "waiting_deps");
  });
});

// Issue #916: `autoMerge` is the CANONICAL positive merge-intent variable on the convergence loop.
// `pr.finalize` reads it first and falls back to the legacy inverted `convergeOnly` only when
// `autoMerge` is absent — so an in-flight loop seeded before `autoMerge` existed keeps its behaviour.
test("finalize with autoMerge=false rests at converged even when the legacy convergeOnly mirror is absent", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
    await handler({ variables: { ...BASE_VARS, autoMerge: false } } as never, app as never);
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), false);
    assertEquals(stores.pull_requests[0].status, "converged");
  });
});

test("finalize with autoMerge=true hands off to the merge-loop (canonical positive variable)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
    await handler({ variables: { ...BASE_VARS, autoMerge: true } } as never, app as never);
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), true);
    assertEquals(stores.pull_requests[0].status, "waiting_deps");
  });
});

test("finalize prefers autoMerge over the legacy convergeOnly mirror when they disagree", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    // A contradictory pair (autoMerge=true, convergeOnly=true) can only arise from a hand-seeded or
    // half-migrated instance: the positive canonical variable wins.
    // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
    await handler({ variables: { ...BASE_VARS, autoMerge: true, convergeOnly: true } } as never, app as never);
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), true);
    assertEquals(stores.pull_requests[0].status, "waiting_deps");
  });
});

// Issue #1007 review round 3: an adoption narrowing (`submitPr` stamping `merge_requested = 0`)
// can land while a review/fix agent is live and the process variables still hold the older intent.
// `pr.finalize` must read the durable projection as the authoritative opt-out, so a stale
// `autoMerge: true` can never force a merge the operator explicitly pinned off.
test("finalize honours the durable merge_requested=0 projection over a stale autoMerge=true (#1007 round 3)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    // The PR row already exists (submitPr stamped it), narrowed to review-only by adoption.
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 0 });
    // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
    await handler({ variables: { ...BASE_VARS, autoMerge: true, convergeOnly: false } } as never, app as never);
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), false, "no merge-loop — the projection's opt-out wins over the restored variable");
    assertEquals(stores.pull_requests[0].status, "converged");
  });
});

// The projection also pins the POSITIVE intent: a row stamped merge_requested=1 merges even if the
// variables were narrowed after the stamp (the loop's own converge-only retry is not undone by a
// later guard restore either — the projection is the single durable intent).
test("finalize honours the durable merge_requested=1 projection over a restored stale autoMerge=false (#1007 round 3)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1 });
    // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
    await handler({ variables: { ...BASE_VARS, autoMerge: false, convergeOnly: true } } as never, app as never);
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), true);
    assertEquals(stores.pull_requests[0].status, "waiting_deps");
  });
});

// A legacy row written before the projection existed (`merge_requested` NULL) keeps the
// variable-derived behaviour — the fallback mirrors `mergePolicyFromRow`'s serve path.
test("finalize falls back to the process variables for a legacy row with merge_requested NULL (#1007 round 3)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: null });
    // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
    await handler({ variables: { ...BASE_VARS, autoMerge: false } } as never, app as never);
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), false);
    assertEquals(stores.pull_requests[0].status, "converged");
  });
});

// Controlled interleaving (#1007 review, round 6): a review-only adoption holding the owner's
// `withMergePolicyLock` stamps `merge_requested = 0` while finalization is mid-flight. Finalization
// must serialize its policy read + merge handoff behind that lock and honour the narrowed intent,
// never hand off on the stale `1` it would otherwise have read first.
test("finalize serializes the merge handoff behind a concurrent review-only adoption (#1007 round 6)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1" });
    let release: () => void = () => {};
    const adoption = withMergePolicyLock("LOOP-1", async () => {
      await new Promise<void>((r) => (release = r));
      stores.pull_requests[0].merge_requested = 0;
    });
    // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
    const finalizing = handler({ variables: { ...BASE_VARS, autoMerge: true } } as never, app as never);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    release();
    await adoption;
    await finalizing;
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), false);
    assertEquals(stores.pull_requests[0].status, "converged");
  });
});

test("a finalize re-owned (cancel/resubmit) while preparing skips the handoff AND the bookkeeping (#1366 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    let release: () => void = () => {};
    // Hold the stale owner's policy lock while a resubmit replaces the owner underneath the finalize.
    const replacement = withMergePolicyLock("LOOP-1", async () => {
      await new Promise<void>((r) => (release = r));
      Object.assign(stores.pull_requests[0], { process_key: "LOOP-2", status: "reviewing" });
    });
    // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
    const finalizing = handler({ variables: { ...BASE_VARS, autoMerge: true } } as never, app as never);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    release();
    await replacement;
    const out = await finalizing;
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), false);
    assertEquals(stores.pull_requests[0].status, "reviewing");
    assertEquals(stores.pull_requests[0].process_key, "LOOP-2");
    assertEquals(out, { finalizeStatus: "converged" });
  });
});

test("a DELAYED finalize arriving after a resubmit re-owned the PR is fenced on its own processInstanceKey (#1366 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    // The replacement owner is already installed BEFORE the stale job runs, so both row reads see LOOP-2.
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-2", status: "reviewing" });
    const out = await handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true } } as never,
      // biome-ignore lint/plugin: test double
      app as never,
    );
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), false);
    assertEquals(stores.pull_requests[0].status, "reviewing");
    assertEquals(stores.pull_requests[0].process_key, "LOOP-2");
    assertEquals(out, { finalizeStatus: "converged" });
  });
});

test("a finalize whose own run was CANCELLED while preparing (no resubmit) starts no merge (#1366 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    // The cancel door records its provenance row BEFORE terminating the engine instance; the PR row keeps
    // `process_key` (no resubmit), so ownership alone cannot see the cancel.
    stores.run_cancellations = [{ process_key: "LOOP-1", committed: 0 }];
    const out = await handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true } } as never,
      // biome-ignore lint/plugin: test double
      app as never,
    );
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), false);
    assertEquals(stores.pull_requests[0].status, "converging");
    assertEquals(out, { finalizeStatus: "converged" });
  });
});

test("the converged bookkeeping is written inside the repo mutex, before a queued re-owner runs (#1366 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    let statusSeenByReowner: unknown;
    let reowner: Promise<void> = Promise.resolve();
    const rootResource = new AsyncResource("reowner");
    const createInstance = app.engine.createInstance;
    // Queue a cancel/resubmit on the repo mutex WHILE finalize holds it (mid merge-loop start).
    app.engine.createInstance = (req) => {
      // A fresh async context (another request): the repo mutex is re-entrant within ours.
      reowner = rootResource.runInAsyncScope(() =>
        withRepoLock(BASE_VARS.repo, async () => {
        statusSeenByReowner = stores.pull_requests[0].status;
        Object.assign(stores.pull_requests[0], { process_key: "LOOP-2", status: "reviewing" });
      }),
      );
      return createInstance(req);
    };
    await handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true } } as never,
      // biome-ignore lint/plugin: test double
      app as never,
    );
    await reowner;
    // The re-owner ran after finalize's bookkeeping, and finalize never overwrote the replacement.
    assertEquals(statusSeenByReowner === "converging", false);
    assertEquals(stores.pull_requests[0].status, "reviewing");
  });
});

test("a merge policy enabled after the unlocked pre-read is prepared OUTSIDE the locks, then handed off (#1366 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    // Review-only at the unlocked pre-read; the policy flips to merge before the locked re-read.
    const row: Record<string, unknown> = { pr_key: BASE_VARS.prKey, merge_requested: 0, process_key: "LOOP-1", status: "converging" };
    stores.pull_requests.push(row);
    const rootResource = new AsyncResource("probe");
    const lockedDuringPrep: boolean[] = [];
    const table = app.data.table.bind(app.data);
    let reads = 0;
    app.data.table = (name: string, key: string) => {
      const t = table(name, key);
      if (name !== "pull_requests") return t;
      return {
        ...t,
        get: async (k: unknown) => {
          const policyRead = new Error().stack?.includes("readPolicyRow") === true;
          if (policyRead) reads++;
          if (new Error().stack?.includes("prepareMergeStart")) {
            // From an unrelated async context: undefined ⇔ another context holds the repo mutex.
            const free = await rootResource.runInAsyncScope(() => tryRepoLock(BASE_VARS.repo, async () => true));
            lockedDuringPrep.push(free === undefined);
          }
          const v = await t.get(k);
          const served = v ? { ...v } : v;
          if (policyRead && reads === 1) row.merge_requested = 1; // flipped only after the pre-read is served
          return served;
        },
      };
    };
    const out = await handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: false } } as never,
      // biome-ignore lint/plugin: test double
      app as never,
    );
    assertEquals(lockedDuringPrep.length > 0, true);
    assertEquals(lockedDuringPrep.includes(true), false);
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), true);
    assertEquals(out, { finalizeStatus: "waiting_deps" });
  });
});

test("a cancel of the owner that BEGINS during the merge handoff waits for it to finish (#1366 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    let cancelRanAt: { merged: boolean } | undefined;
    let cancel: Promise<void> = Promise.resolve();
    const rootResource = new AsyncResource("cancel");
    const createInstance = app.engine.createInstance;
    app.engine.createInstance = (req) => {
      // A cancel request for the old owner arrives while the successor is being created.
      cancel = rootResource.runInAsyncScope(() =>
        withCancelKeyLock("LOOP-1", async () => {
          cancelRanAt = { merged: createdProcesses.includes(MERGE_PROCESS_ID) && stores.pull_requests[0].status === "waiting_deps" };
        }),
      );
      return createInstance(req);
    };
    await handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true } } as never,
      // biome-ignore lint/plugin: test double
      app as never,
    );
    await cancel;
    // The cancel ran only after the handoff committed — it then sees (and tears down) the successor.
    assertEquals(cancelRanAt, { merged: true });
  });
});

test("a finalize arriving during a cancel the engine later REFUSES still hands off (#1366 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    let refuse!: () => void;
    const gate = new Promise<void>((r) => {
      refuse = r;
    });
    // The cancel door holds the owner's cancel lock with its provisional row written…
    const cancel = new AsyncResource("cancel").runInAsyncScope(() =>
      withCancelKeyLock("LOOP-1", async () => {
        stores.run_cancellations = [{ process_key: "LOOP-1", committed: 0 }];
        await gate;
        // …then the engine refuses and the door deletes its provisional row.
        stores.run_cancellations = [];
      }),
    );
    const out = handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true } } as never,
      // biome-ignore lint/plugin: test double
      app as never,
    );
    await new Promise((r) => setTimeout(r, 20));
    refuse();
    await cancel;
    assertEquals(await out, { finalizeStatus: "waiting_deps" });
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), true);
  });
});

test("a PROVISIONAL cancellation row left behind with the owner still ACTIVE does not skip the handoff (PR #1613 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses, engineStates } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    // A crash / failed rollback delete left an uncommitted row, but the engine never terminated the run.
    stores.run_cancellations = [{ process_key: "LOOP-1", committed: 0 }];
    engineStates["LOOP-1"] = "ACTIVE";
    const out = await handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true } } as never,
      // biome-ignore lint/plugin: test double
      app as never,
    );
    assertEquals(out, { finalizeStatus: "waiting_deps" });
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), true);
  });
});

test("a PROVISIONAL cancellation row with an unreadable engine fails the job instead of completing (PR #1613 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses, engineStates } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    stores.run_cancellations = [{ process_key: "LOOP-1", committed: 0 }];
    engineStates["LOOP-1"] = "THROW";
    let threw = false;
    try {
      await handler(
        // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
        { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true } } as never,
        // biome-ignore lint/plugin: test double
        app as never,
      );
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), false);
    assertEquals(stores.pull_requests[0].status, "converging");
  });
});

test("a COMMITTED cancellation is stale without consulting the engine (PR #1613 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses, engineStates } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    stores.run_cancellations = [{ process_key: "LOOP-1", committed: 1 }];
    engineStates["LOOP-1"] = "THROW";
    const out = await handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true } } as never,
      // biome-ignore lint/plugin: test double
      app as never,
    );
    assertEquals(out, { finalizeStatus: "converged" });
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), false);
  });
});

test("a finalize job RETRIED after the cancellation probe threw records its converged round only once (PR #1613 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, engineStates } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    stores.run_cancellations = [{ process_key: "LOOP-1", committed: 0 }];
    engineStates["LOOP-1"] = "THROW";
    // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
    const job = { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true } } as never;
    for (let i = 0; i < 2; i++) {
      // biome-ignore lint/plugin: test double
      await handler(job, app as never).catch(() => undefined);
    }
    engineStates["LOOP-1"] = "ACTIVE";
    // biome-ignore lint/plugin: test double
    await handler(job, app as never);
    assertEquals(stores.rounds.filter((r) => r.round_no === BASE_VARS.round && r.status === "converged").length, 1);
  });
});

// Issue #1821 review: a ruling corrected/revoked after `pr.scope-rulings-check` returned must never be
// committed as convergence — finalize re-derives the live rulings before AND under the handoff locks.
const rulingQ = scopeRulingQuestion({ repo: "owner/repo", prNumber: 5, req: { issue: 12, remainder: "CLI deferred", evidence: [] } });
const operatorRuling = (id: number) => ({
  id, pr_key: BASE_VARS.prKey, question_fingerprint: adjudicationFingerprint(rulingQ), answer: "close it", adjudicated_by: "op",
  adjudicated_kind: "human", adjudicated_at: "2026-01-01T00:00:00Z", invalidated_at: null, source_completion_id: 1, question: rulingQ,
});

test("finalize routes back to classification when the live rulings differ from the classified set (#1821 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    stores.pr_adjudications = [operatorRuling(1)];
    // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
    const out = await handler({ processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true, scopeRulings: null } } as never, app as never);
    assertEquals(out, { finalizeStatus: "rulings_changed" });
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), false);
    assertEquals(stores.pull_requests[0].status, "converging");
    assertEquals(stores.rounds.length, 0);
  });
});

test("a ruling REVOKED while finalize waits on the handoff locks commits nothing (#1821 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    const ruling = operatorRuling(1);
    stores.pr_adjudications = [ruling];
    // The classifier saw the live ruling: derive the exact view it would have been handed.
    const { loadLiveScopeRulings } = await import("../scope-rulings/worker.ts");
    const classified = await loadLiveScopeRulings(app.data as never, { prKey: BASE_VARS.prKey, scopeRulings: null });
    let release: () => void = () => {};
    const revoke = withMergePolicyLock("LOOP-1", async () => {
      await new Promise<void>((r) => (release = r));
      ruling.invalidated_at = "2026-01-02T00:00:00Z";
    });
    const finalizing = handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true, scopeRulings: classified.scopeRulings, scopeAdvisories: classified.scopeAdvisories } } as never,
      app as never,
    );
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    release();
    await revoke;
    assertEquals(await finalizing, { finalizeStatus: "rulings_changed" });
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), false);
    assertEquals(stores.pull_requests[0].status, "converging");
  });
});

test("a ruling revoked while the merge instance is being CREATED rolls the successor back (#1821 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses, cancelled } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    const ruling = operatorRuling(1);
    stores.pr_adjudications = [ruling];
    const { loadLiveScopeRulings } = await import("../scope-rulings/worker.ts");
    const classified = await loadLiveScopeRulings(app.data as never, { prKey: BASE_VARS.prKey, scopeRulings: null });
    const createInstance = app.engine.createInstance;
    app.engine.createInstance = (req) => {
      // The revert takes only the DB queue, not the handoff locks: it lands mid-creation.
      ruling.invalidated_at = "2026-01-02T00:00:00Z";
      return createInstance(req);
    };
    const out = await handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true, scopeRulings: classified.scopeRulings, scopeAdvisories: classified.scopeAdvisories } } as never,
      // biome-ignore lint/plugin: test double
      app as never,
    );
    assertEquals(out, { finalizeStatus: "rulings_changed" });
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), true);
    assertEquals(cancelled, ["MERGE-1"]);
    assertEquals(stores.pull_requests[0].status, "converging");
    assertEquals(stores.pull_requests[0].process_key, "LOOP-1");
    assertEquals(stores.rounds.length, 0);
  });
});

test("a RETRY after a completed merge handoff with changed rulings stays stale, never reclassifies (#1821 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores, createdProcesses } = fakeApp();
    // The earlier attempt handed off (owner re-pointed at the merge loop) but its completion was lost.
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "MERGE-1", status: "waiting_deps" });
    stores.pr_adjudications = [operatorRuling(1)];
    const out = await handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true, scopeRulings: null } } as never,
      // biome-ignore lint/plugin: test double
      app as never,
    );
    assertEquals(out, { finalizeStatus: "converged" });
    assertEquals(createdProcesses.includes(MERGE_PROCESS_ID), false);
    assertEquals(stores.pull_requests[0].status, "waiting_deps");
  });
});

test("a RETRY whose earlier attempt inserted a round then failed withdraws it on changed rulings (#1821 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    stores.rounds.push({ pr_key: BASE_VARS.prKey, round_no: BASE_VARS.round, status: "converged", process_instance_key: "LOOP-1" });
    stores.pr_adjudications = [operatorRuling(1)];
    const out = await handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true, scopeRulings: null } } as never,
      // biome-ignore lint/plugin: test double
      app as never,
    );
    assertEquals(out, { finalizeStatus: "rulings_changed" });
    assertEquals(stores.rounds.length, 0);
  });
});

// Revoke the ruling right AFTER the handoff's locked fence reads it, so only the terminal-write fence can see it.
function revokeAfterFirstFence(app: ReturnType<typeof fakeApp>["app"], ruling: { invalidated_at: string | null }) {
  const table = app.data.table.bind(app.data);
  let reads = 0;
  app.data.table = (name: string, key: string) => {
    const t = table(name, key);
    if (name !== "pr_adjudications") return t;
    return {
      ...t,
      find: async (q: Record<string, unknown>) => {
        const rows = await t.find(q);
        if (++reads === 2) ruling.invalidated_at = "2026-01-02T00:00:00Z";
        return rows.map((r) => ({ ...r }));
      },
    };
  };
}

test("a ruling revoked after the locked fence never lets REVIEW-ONLY mode commit converged (#1821 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 0, process_key: "LOOP-1", status: "converging" });
    const ruling = operatorRuling(1);
    stores.pr_adjudications = [ruling];
    const { loadLiveScopeRulings } = await import("../scope-rulings/worker.ts");
    const classified = await loadLiveScopeRulings(app.data as never, { prKey: BASE_VARS.prKey, scopeRulings: null });
    revokeAfterFirstFence(app, ruling);
    const out = await handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: false, scopeRulings: classified.scopeRulings, scopeAdvisories: classified.scopeAdvisories } } as never,
      app as never,
    );
    assertEquals(out, { finalizeStatus: "rulings_changed" });
    assertEquals(stores.pull_requests[0].status, "converging");
    assertEquals(stores.rounds.length, 0);
  });
});

test("a ruling revoked while a REJECTED merge creation is pending never commits converged (#1821 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    const ruling = operatorRuling(1);
    stores.pr_adjudications = [ruling];
    const { loadLiveScopeRulings } = await import("../scope-rulings/worker.ts");
    const classified = await loadLiveScopeRulings(app.data as never, { prKey: BASE_VARS.prKey, scopeRulings: null });
    app.engine.createInstance = () => {
      ruling.invalidated_at = "2026-01-02T00:00:00Z";
      return Promise.reject(Object.assign(new Error("creation rejected"), { status: 400 }));
    };
    const out = await handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true, scopeRulings: classified.scopeRulings, scopeAdvisories: classified.scopeAdvisories } } as never,
      app as never,
    );
    assertEquals(out, { finalizeStatus: "rulings_changed" });
    assertEquals(stores.pull_requests[0].status, "converging");
    assertEquals(stores.rounds.length, 0);
  });
});

test("a RETRY after a COMMITTED review-only finalize with changed rulings stays converged, never reclassifies (#1821 review)", async () => {
  await withRetroOff(async () => {
    const { app, stores } = fakeApp();
    // The earlier attempt committed the terminal `converged` write (same owner) but its completion was lost.
    stores.pull_requests.push({
      pr_key: BASE_VARS.prKey,
      merge_requested: 0,
      process_key: "LOOP-1",
      status: "converged",
      current_round: BASE_VARS.round,
      converged_at: "2026-01-01T00:00:00Z",
    });
    stores.rounds.push({ pr_key: BASE_VARS.prKey, round_no: BASE_VARS.round, status: "converged", process_instance_key: "LOOP-1" });
    stores.pr_adjudications = [operatorRuling(1)];
    const out = await handler(
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: false, scopeRulings: null } } as never,
      // biome-ignore lint/plugin: test double
      app as never,
    );
    assertEquals(out, { finalizeStatus: "converged" });
    assertEquals(stores.pull_requests[0].status, "converged");
    assertEquals(stores.rounds.length, 1);
  });
});

test("a merge-loop start refused under engine BACKPRESSURE fails the job for retry with no terminal bookkeeping (#1963)", async () => {
  await withRetroOff(async () => {
    const { app, stores, cancelled } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, merge_requested: 1, process_key: "LOOP-1", status: "converging" });
    let attempts = 0;
    app.engine.createInstance = () => {
      attempts += 1;
      return Promise.reject(Object.assign(new Error("RESOURCE_EXHAUSTED"), { status: 429 }));
    };
    let thrown: unknown;
    try {
      await handler(
        // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
        { processInstanceKey: "LOOP-1", variables: { ...BASE_VARS, autoMerge: true } } as never,
        app as never,
      );
    } catch (err) {
      thrown = err;
    }
    // The handler rethrows the backpressure refusal: the job fails and is retried later.
    assertEquals(thrown instanceof EngineBackpressureError, true);
    assertEquals(attempts, 1);
    // No terminal bookkeeping: the PR is neither converged nor handed to the merge stage, and the
    // owning run keeps the row (no ownership rebind / lock handoff to a successor).
    const pr = stores.pull_requests[0];
    assertEquals(pr.status, "converging");
    assertEquals(pr.process_key, "LOOP-1");
    assertEquals(pr.converged_at, undefined);
    assertEquals(cancelled.length, 0);
  });
});

test("issue #2051: a run that ends at `converged` promotes the kept draft; a merge handoff leaves it to the merge stage", async () => {
  await withRetroOff(async () => {
    const run = async (vars: Record<string, unknown>) => {
      const { app } = fakeApp();
      const owned: boolean[] = [];
      const promote: ConvergedDraftPromoter = async (_repo, _n, head, stillOwns) => {
        assertEquals(head, "h1");
        owned.push(await stillOwns());
        return "promoted";
      };
      // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
      await makeHandler(promote)({ variables: { ...BASE_VARS, convergeGateHead: "h1", ...vars } } as never, app as never);
      return owned;
    };
    assertEquals(await run({ autoMerge: false }), [true]);
    assertEquals(await run({ autoMerge: true }), []);
    assertEquals(await run({ autoMerge: false, convergeGateHead: null }), [], "no approved head: never promote blindly");
  });
});

test("issue #2051: a head that moved before the promotion goes back to the converge gate and commits nothing", async () => {
  await withRetroOff(async () => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: BASE_VARS.prKey, status: "converging", process_key: "77" });
    // biome-ignore lint/plugin: constructing the framework's job envelope for the handler under test
    const job = { processInstanceKey: "77", variables: { ...BASE_VARS, autoMerge: false, convergeGateHead: "h1" } } as never;
    const out = await makeHandler(async () => "head-moved")(job, app as never);
    assertEquals((out as { finalizeStatus?: string }).finalizeStatus, "head_moved");
    assertEquals(stores.pull_requests[0].status, "converging");
    assertEquals(stores.rounds.length, 0);
  });
});
