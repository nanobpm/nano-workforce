// Repo-lock hardening follow-ups from PR 1331 (issue #1366): each test pins one failure class.
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { freshData } from "../test/reconcileDb.ts";
import {
  pendingDecisionWakers,
  acquireRepoLock,
  currentTrackedForTest,
  deferUntilUnlockedForTest,
  inBookkeepingForTest,
  withRepoLockBookkeepingForTest,
  implicitHolders,
  implicitHoldersFrom,
  rebindRepoLocks,
  regrantRepoLocks,
  releaseRepoLock,
  restoreLockRows,
  snapshotLockRowsIn,
  snapshotTrackedRuns,
  assertRepoLocksHeldIn,
  RepoLockSetWidenedError,
  withRepoLock,
  withRepoLocksOf,
  withTrackedRunsScanMemo,
} from "./repoLockStore.ts";
import { featureRunLiveness, queuedPrKeys } from "./runLockLiveness.ts";
import { serialTx } from "./serialTx.ts";

const REPO = "o/r";

function world() {
  const { data, raw } = freshData();
  raw.exec(`CREATE VIEW IF NOT EXISTS feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  raw.exec(`CREATE VIEW IF NOT EXISTS pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  raw.exec(`CREATE VIEW IF NOT EXISTS plans__tracking AS SELECT *, status AS derived_status FROM plans`);
  raw.exec(`CREATE VIEW IF NOT EXISTS delivery_graph_runs__tracking AS SELECT *, status AS derived_status FROM delivery_graph_runs`);
  const published: string[] = [];
  const engine = { publishMessage: async (m: { name: string; correlationKey?: string }) => void published.push(String(m.correlationKey)) };
  return { data, raw, engine, published };
}
function feature(raw: DatabaseSync, key: string, status: string, processKey: string, prKey: string | null = null) {
  raw
    .prepare(
      `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at)
       VALUES (?, ?, 1, 'u', 'main', ?, ?, ?, 't', 't')`,
    )
    .run(key, REPO, status, processKey, prKey);
}
function pr(raw: DatabaseSync, key: string, status: string, processKey: string | null = null) {
  raw
    .prepare(`INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES (?, ?, 1, 'u', ?, ?, 't', 't')`)
    .run(key, REPO, status, processKey);
}
const lockRows = (raw: DatabaseSync) =>
  raw.prepare(`SELECT run_key, mode, state, process_key FROM repo_locks ORDER BY run_key`).all().map((r) => ({ ...r }));

test("#1366 item 9: lock-granted is published only after the repo mutex is released", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p1");
  feature(raw, "o/r#2", "running", "p2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p1" });
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "shared", processKey: "p2" });
  let mutexFreeAtPublish: boolean | null = null;
  const probe = {
    publishMessage: async () => {
      // A probe admission that must NOT be blocked: if the publisher still held the mutex it would queue.
      let ran = false;
      const p = withRepoLock(REPO, async () => {
        ran = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      mutexFreeAtPublish = ran;
      await p;
    },
  };
  await releaseRepoLock(data, probe, { repo: REPO, runKey: "o/r#1", processKey: "p1" });
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(mutexFreeAtPublish, true);
});

/** Pause the acquire right after its pre-mutex tracked-PR read, until `resume` is called. */
function pausingFirstScan(data: ReturnType<typeof world>["data"]) {
  let resume: () => void = () => {};
  let reached: () => void = () => {};
  const atScan = new Promise<void>((r) => (reached = r));
  const gate = new Promise<void>((r) => (resume = r));
  let paused = false;
  const db = data.open();
  const wrapped = new Proxy(db, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r);
      if (k !== "query" || typeof v !== "function") return typeof v === "function" ? v.bind(t) : v;
      return async (sql: string, params?: unknown[]) => {
        const rows = await v.call(t, sql, params);
        // Pause AFTER the tracked-PR read returns: the snapshot is complete (and blind to later admissions).
        if (!paused && sql.includes("pull_requests__tracking")) {
          paused = true;
          reached();
          await gate;
        }
        return rows;
      };
    },
  });
  const paused$ = new Proxy(data, { get: (t, k, r) => (k === "open" ? () => wrapped : Reflect.get(t, k, r)) });
  return { data: paused$, atScan, resume };
}

test("#1366 items 8/10: an admission between the acquire's scan and its mutex entry is re-scanned", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#2", "running", "p2");
  const gated = pausingFirstScan(data);
  const acquiring = acquireRepoLock(gated.data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p2" });
  await gated.atScan;
  // The acquire's snapshot is mid-scan (no lockless PR yet); a lockless PR is admitted now.
  await withRepoLock(REPO, async () => pr(raw, "o/r#9", "converging", "p9"));
  gated.resume();
  assertEquals((await acquiring).granted, false);
  assertEquals(lockRows(raw).find((r) => r.run_key === "o/r#2")?.state, "queued");
});

test("#1366 review: a 'fresh' snapshot that outlives its critical section is never trusted", async () => {
  const { data, raw } = world();
  let snap: Awaited<ReturnType<typeof snapshotTrackedRuns>> | undefined;
  await withRepoLock(REPO, async () => {
    snap = await snapshotTrackedRuns(data, REPO);
  });
  assertEquals(snap?.fresh, true);
  // Another admission lands; the old snapshot (taken under an ENDED section) must not be reused.
  await withRepoLock(REPO, async () => pr(raw, "o/r#9", "converging", "p9"));
  const seen = await withRepoLock(REPO, async () => (snap ? currentTrackedForTest(data, snap) : undefined));
  assertEquals(seen?.prs.map((p) => p.pr_key), ["o/r#9"]);
});

test("#1366 review: a nested lock outliving its parent flushes the deferred publishes itself", async () => {
  const published: string[] = [];
  let releaseB: () => void = () => {};
  const bBusy = withRepoLock("o/b", () => new Promise<void>((r) => (releaseB = r)));
  let inner: Promise<void> | undefined;
  await withRepoLock("o/a", async () => {
    // Queue for B while holding A; A finishes before B is available.
    inner = withRepoLock("o/b", async () => {
      await deferUntilUnlockedForTest(async () => void published.push("wake"));
    });
  });
  await new Promise((r) => setTimeout(r, 5));
  releaseB();
  await bBusy;
  await inner;
  await new Promise((r) => setTimeout(r, 5));
  assertEquals(published, ["wake"]);
});

test("#1366 review: deferred publishes flushed by a bookkeeping section run outside the bookkeeping mark", async () => {
  const seen: boolean[] = [];
  await withRepoLockBookkeepingForTest("o/bk", async () => {
    await deferUntilUnlockedForTest(async () => void seen.push(inBookkeepingForTest()));
  });
  await new Promise((r) => setTimeout(r, 5));
  assertEquals(seen, [false]);
});

test("#1366 review: a parent finishing before an un-awaited nested lock does not publish while it is held", async () => {
  const published: string[] = [];
  let releaseInner: () => void = () => {};
  let innerHeld = false;
  let inner: Promise<void> | undefined;
  await withRepoLock("o/c", async () => {
    inner = withRepoLock("o/d", async () => {
      innerHeld = true;
      await deferUntilUnlockedForTest(async () => void published.push(innerHeld ? "while-held" : "after"));
      await new Promise<void>((r) => (releaseInner = r));
      innerHeld = false;
    });
    await new Promise((r) => setTimeout(r, 1));
  });
  await new Promise((r) => setTimeout(r, 5));
  assertEquals(published, []);
  releaseInner();
  await inner;
  await new Promise((r) => setTimeout(r, 5));
  assertEquals(published, ["after"]);
});

test("#1366 item 1: an unresolved feature handoff (opened, engine not settled) is an implicit holder", async () => {
  const { data, raw } = world();
  feature(raw, "o/r#5", "opened", "p5");
  assertEquals(await implicitHolders(data, REPO), ["o/r#5"]);
  raw.exec(`UPDATE feature_runs SET engine_completed_at = 't' WHERE feature_key = 'o/r#5'`);
  assertEquals(await implicitHolders(data, REPO), []);
});

test("#1366 item 1/7: a cancelled PR still in the landing queue is in flight; a dequeue settles it", async () => {
  const { data, raw } = world();
  pr(raw, "o/r#7", "cancelled");
  raw.prepare(`INSERT INTO merges (pr_key, outcome, at) VALUES ('o/r#7', 'queued', '2026-01-01T00:00:00Z')`).run();
  assertEquals([...(await queuedPrKeys(data, ["o/r#7"]))], ["o/r#7"]);
  assertEquals(await implicitHolders(data, REPO), ["o/r#7"]);
  raw.prepare(`INSERT INTO merges (pr_key, outcome, at) VALUES ('o/r#7', 'merged', '2026-01-01T00:01:00Z')`).run();
  assertEquals(await implicitHolders(data, REPO), []);
});

test("#1366 item 3: a feature, its PR and their process keys are one identity", () => {
  const tracked = {
    features: [{ feature_key: "o/r#1", pr_key: "o/r#50", process_key: "fp" }],
    prs: [{ pr_key: "o/r#50", process_key: "pp" }],
    prOwners: [{ feature_key: "o/r#1", pr_key: "o/r#50", feature_process_key: "fp", pr_process_key: "pp" }],
  };
  // A live hold keyed by the PR's PROCESS key (a rebind alias) covers the whole identity.
  const rows = [{ repo: REPO, run_key: "pp", mode: "exclusive", state: "held", requested_at: "t", granted_at: "t", process_key: "pp" }];
  assertEquals(implicitHoldersFrom(rows, tracked), []);
  // Lockless: one holder for the identity, not two.
  assertEquals(implicitHoldersFrom([], tracked), ["o/r#50"]);
});

test("#1366 item 11: a cross-repo child PR never keeps the parent's liveness (decided per repo)", () => {
  const ended = { derived_status: "opened", pr_key: "x/y#3", engine_completed_at: "t" };
  // The caller passes the PR only when it is in the repo being decided; cross-repo → own liveness.
  assertEquals(featureRunLiveness(ended, undefined), "ended");
  assertEquals(featureRunLiveness(ended, { derived_status: "converging" }), "live");
});

test("#1366 item 6: rollback restores each lock under its ORIGINAL identity", async () => {
  const { data, raw } = world();
  raw.exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES
    ('o/r', 'o/r#4', 'exclusive', 'held', 't', 't', 'old'),
    ('o/r', 'old', 'shared', 'queued', 't', NULL, 'old')`);
  const before = lockRows(raw);
  let snap: Awaited<ReturnType<typeof snapshotLockRowsIn>> = { keys: [], rows: [] };
  await serialTx(data.open(), async (q) => {
    snap = await snapshotLockRowsIn(q, ["old", "o/r#4"]);
  });
  await rebindRepoLocks(data, "old", "o/r#4", "new");
  await restoreLockRows(data, snap);
  assertEquals(lockRows(raw), before);
});

test("#1366: a target-keyed exclusive and shared row on different repo spellings coalesce on rebind", async () => {
  const { data, raw } = world();
  raw.exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES
    ('O/R', 'o/r#4', 'exclusive', 'queued', 't', NULL, 'p'),
    ('o/r', 'o/r#4', 'shared', 'held', 't', 't', 'p')`);
  await rebindRepoLocks(data, "gone-process", "o/r#4", "p");
  const live = raw.prepare(`SELECT mode FROM repo_locks WHERE run_key = 'o/r#4' AND state IN ('held','queued')`).all();
  // Coalesced to ONE live row (by the canonical coalesceLockRows rule), never two that the grant rule
  // — keyed by run key — would conflate.
  assertEquals(live.length, 1);
});

test("#1366 review: an UN-awaited same-repo nested body keeps the mutex until it settles", async () => {
  let releaseNested = (): void => undefined;
  const nestedGate = new Promise<void>((r) => {
    releaseNested = r;
  });
  const order: string[] = [];
  const outer = withRepoLock(REPO, async () => {
    void withRepoLock(REPO, async () => {
      await nestedGate;
      order.push("nested-done");
    });
    order.push("outer-body-done");
  });
  // The outer body returns at once; the independent section must still queue behind the nested body.
  const independent = withRepoLock(REPO, async () => void order.push("independent"));
  await new Promise((r) => setTimeout(r, 20));
  releaseNested();
  await Promise.all([outer, independent]);
  assertEquals(order, ["outer-body-done", "nested-done", "independent"]);
});

test("#1366 review: a rebind re-reads its repo set under the locks and waits for a repo added mid-discovery", async () => {
  const { data, raw } = world();
  raw.exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES ('o/r', 'old', 'shared', 'held', 't', 't', 'old')`);
  let injected = false;
  const open = data.open.bind(data);
  const racy = {
    ...data,
    open: () => {
      const h = open();
      return {
        ...h,
        tx: h.tx.bind(h),
        exec: h.exec.bind(h),
        query: async (sql: string, params?: unknown[]) => {
          const rows = await h.query(sql, params);
          if (!injected && sql.includes("SELECT DISTINCT")) {
            injected = true;
            // An acquire lands a row in ANOTHER repo between discovery and the transaction.
            raw.exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES ('x/y', 'old', 'shared', 'held', 't', 't', 'old')`);
          }
          return rows;
        },
      };
    },
  };
  let releaseXY = (): void => undefined;
  const xyGate = new Promise<void>((r) => {
    releaseXY = r;
  });
  const order: string[] = [];
  const holder = withRepoLock("x/y", async () => {
    await xyGate;
    order.push("x/y-holder");
  });
  // biome-ignore lint/plugin: test double of the DataLayer seam
  const rebind = rebindRepoLocks(racy as typeof data, "old", "o/r#9", "new").then(() => void order.push("rebind"));
  await new Promise((r) => setTimeout(r, 20));
  releaseXY();
  await Promise.all([holder, rebind]);
  assertEquals(order, ["x/y-holder", "rebind"]);
  const live = raw.prepare(`SELECT repo FROM repo_locks WHERE run_key = 'o/r#9' AND state IN ('held','queued') ORDER BY repo`).all();
  assertEquals(live.map((r) => r.repo), ["o/r", "x/y"]);
});

test("#1366 review: a same-repo RE-ENTRANT admission invalidates a snapshot taken earlier in the section", async () => {
  const { data, raw } = world();
  const seen = await withRepoLock(REPO, async () => {
    const snap = await snapshotTrackedRuns(data, REPO);
    assertEquals(snap.fresh, true);
    await withRepoLock(REPO, async () => pr(raw, "o/r#9", "converging", "p9"));
    return currentTrackedForTest(data, snap);
  });
  assertEquals(seen.prs.map((p) => p.pr_key), ["o/r#9"]);
});

test("#1366 review: a snapshot taken while a re-entrant body is in flight is never fresh", async () => {
  const { data, raw } = world();
  await withRepoLock(REPO, async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const admitting = withRepoLock(REPO, async () => {
      await gate;
      pr(raw, "o/r#9", "converging", "p9");
    });
    const snap = await snapshotTrackedRuns(data, REPO);
    assertEquals(snap.fresh, false);
    release();
    await admitting;
    assertEquals((await currentTrackedForTest(data, snap)).prs.map((p) => p.pr_key), ["o/r#9"]);
  });
});

test("#1366 review: rollback never tombstones a row in a repo outside the snapshot", async () => {
  const { data, raw } = world();
  raw.exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES
    ('o/r', 'o/r#4', 'exclusive', 'held', 't', 't', 'old')`);
  let snap: Awaited<ReturnType<typeof snapshotLockRowsIn>> = { keys: [], rows: [] };
  await serialTx(data.open(), async (q) => {
    snap = await snapshotLockRowsIn(q, ["old", "o/r#4"]);
  });
  // An independent acquire under a captured key, in ANOTHER repo, after the snapshot.
  raw.exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES
    ('x/y', 'o/r#4', 'shared', 'held', 't', 't', 'old')`);
  await restoreLockRows(data, snap);
  assertEquals(raw.prepare(`SELECT state FROM repo_locks WHERE repo = 'x/y'`).get()?.state, "held");
});

test("#1366 review: a completed feature handed off to a FOREIGN-repo PR is ended here, not an unknown holder", async () => {
  const run = { derived_status: "converging", pr_key: "x/y#3", engine_completed_at: "t" };
  assertEquals(featureRunLiveness(run, undefined, false, true), "ended");
  // Still unresolved while its own instance runs, and without the known foreign handoff.
  assertEquals(featureRunLiveness({ ...run, engine_completed_at: null }, undefined, false, true), "unknown");
  assertEquals(featureRunLiveness(run, undefined), "unknown");
  const { data, raw } = world();
  feature(raw, "o/r#3", "converging", "p3", "x/y#3");
  raw.exec(`UPDATE feature_runs SET engine_completed_at = 't' WHERE feature_key = 'o/r#3'`);
  assertEquals(await implicitHolders(data, REPO, []), []);
});

test("#1366 review: a grant decision waits for a same-repo re-entrant admission still pending", async () => {
  const { data, raw, engine } = world();
  raw.exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES ('o/r', 'o/r#9', 'exclusive', 'queued', 't', NULL, 'p9')`);
  let open: () => void = () => {};
  const gate = new Promise<void>((r) => (open = r));
  const granted = await withRepoLock(REPO, async () => {
    // An admission paused BEFORE inserting its PR run (un-awaited re-entrant body).
    const admission = withRepoLock(REPO, async () => {
      await gate;
      pr(raw, "o/r#7", "converging");
    });
    const decision = regrantRepoLocks(data, engine, REPO);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    open();
    await admission;
    return decision;
  });
  assertEquals(granted, []);
  assertEquals(lockRows(raw).find((r) => r.run_key === "o/r#9")?.state, "queued");
  // The losing decision-wake resolver of the wait race is removed, not retained (issue #1366 review).
  assertEquals(pendingDecisionWakers(), 0);
});

test("#1366 review: concurrent sibling bodies each deciding in a NESTED re-entrant body never deadlock", async () => {
  const { data, engine } = world();
  const done = withRepoLock(REPO, async () => {
    const sibling = () => withRepoLock(REPO, async () => withRepoLock(REPO, async () => regrantRepoLocks(data, engine, REPO)));
    return Promise.all([sibling(), sibling()]);
  });
  const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 2000).unref());
  assertEquals(await Promise.race([done.then(() => "done"), timeout]), "done");
});

test("#1366 review: a re-entrant body that throws synchronously still settles and releases the mutex", async () => {
  let caught = "";
  await withRepoLock(REPO, async () => {
    try {
      const throwsSync = (): Promise<void> => {
        throw new Error("sync");
      };
      await withRepoLock(REPO, throwsSync);
    } catch (e) {
      caught = String(e);
    }
  }).catch(() => {});
  const next = withRepoLock(REPO, async () => "next");
  const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 2000).unref());
  assertEquals(await Promise.race([next, timeout]), "next");
  assertEquals(caught, "Error: sync");
});

test("#1366 review: a memoised scan keeps the epoch it was taken at — an admission after it forces a rescan", async () => {
  const { data, raw } = world();
  const seen = await withTrackedRunsScanMemo(async () => {
    await snapshotTrackedRuns(data, REPO); // populates the pass memo
    await withRepoLock(REPO, async () => pr(raw, "o/r#9", "converging", "p9")); // independent admission
    const snap = await snapshotTrackedRuns(data, REPO); // memo hit: must NOT be restamped as current
    return withRepoLock(REPO, () => currentTrackedForTest(data, snap));
  });
  assertEquals(seen.prs.map((p) => p.pr_key), ["o/r#9"]);
});

test("#1366 review: a regrant by a caller already holding the mutex scans tracking history once", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p1");
  feature(raw, "o/r#2", "running", "p2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p1" });
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "shared", processKey: "p2" });
  let scans = 0;
  const db = data.open();
  const counting = new Proxy(db, {
    get(t, p, r) {
      if (p === "query")
        return (sql: string, args?: unknown[]) => {
          if (sql.includes("feature_runs__tracking")) scans++;
          return t.query(sql, args);
        };
      const v = Reflect.get(t, p, r);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  // biome-ignore lint/plugin: test double of the DataLayer seam
  const spy = { ...data, open: () => counting } as typeof data;
  await withRepoLock(REPO, () => regrantRepoLocks(spy, engine, REPO));
  assertEquals(scans, 1);
});

test("#1366 review: a memoised scan taken while a re-entrant admission is paused is never reused after it lands", async () => {
  const { data, raw } = world();
  const seen = await withTrackedRunsScanMemo(() =>
    withRepoLock(REPO, async () => {
      let release = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const admitting = withRepoLock(REPO, async () => {
        await gate;
        pr(raw, "o/r#9", "converging", "p9");
      });
      await snapshotTrackedRuns(data, REPO); // memoised while the admission is paused
      release();
      await admitting;
      await new Promise((r) => setImmediate(r)); // the admission has fully settled (a later recheck)
      const snap = await snapshotTrackedRuns(data, REPO); // must rescan, not reuse the incomplete list
      return currentTrackedForTest(data, snap);
    }),
  );
  assertEquals(seen.prs.map((p) => p.pr_key), ["o/r#9"]);
});

test("#1366 review: a regrant whose guarded UPDATE changed no row (a concurrent regrant won) records and publishes nothing", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#9", "waiting_lock", "p9");
  raw.exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES ('o/r', 'o/r#9', 'exclusive', 'queued', 't', NULL, 'p9')`);
  const db = data.open();
  const racing = new Proxy(db, {
    get(t, p, r) {
      if (p === "exec")
        return async (sql: string, args?: unknown[]) => {
          // A sibling regrant planned on the same revision performs the transition first.
          if (sql.includes(`SET "state" = 'held'`)) await t.exec(sql, args);
          return t.exec(sql, args);
        };
      const v = Reflect.get(t, p, r);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  // biome-ignore lint/plugin: test double of the DataLayer seam
  const spy = { ...data, open: () => racing } as typeof data;
  assertEquals(await regrantRepoLocks(spy, engine, REPO), []);
});

test("#1366 review: a memoised scan taken INSIDE an admission is never reused after the admission completes", async () => {
  const { data, raw } = world();
  const seen = await withTrackedRunsScanMemo(async () => {
    await withRepoLock(REPO, async () => {
      await snapshotTrackedRuns(data, REPO); // memoised inside the admitting body, before its insert
      pr(raw, "o/r#9", "converging", "p9");
    });
    const snap = await snapshotTrackedRuns(data, REPO); // must rescan, not restamp the incomplete list
    return withRepoLock(REPO, () => currentTrackedForTest(data, snap));
  });
  assertEquals(seen.prs.map((p) => p.pr_key), ["o/r#9"]);
});

test("#1366 review: an admission starting during the grant decision's row read restarts the decision", async () => {
  const { data, raw, engine } = world();
  raw.exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES ('o/r', 'o/r#9', 'exclusive', 'queued', 't', NULL, 'p9')`);
  const db = data.open();
  let admission: Promise<void> | undefined;
  const counting = new Proxy(db, {
    get(t, p, r) {
      if (p === "query")
        return async (sql: string, args?: unknown[]) => {
          const out = await t.query(sql, args);
          if (!admission && sql.startsWith(`SELECT * FROM "repo_locks"`)) {
            // A re-entrant admission begins mid-read and pauses before inserting its lockless PR.
            admission = withRepoLock(REPO, async () => {
              for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res));
              pr(raw, "o/r#7", "converging");
            });
          }
          return out;
        };
      const v = Reflect.get(t, p, r);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  // biome-ignore lint/plugin: test double of the DataLayer seam
  const spy = { ...data, open: () => counting } as typeof data;
  const granted = await withRepoLock(REPO, async () => {
    const g = await regrantRepoLocks(spy, engine, REPO);
    await admission;
    return g;
  });
  assertEquals(granted, []);
  assertEquals(lockRows(raw).find((r) => r.run_key === "o/r#9")?.state, "queued");
});

test("#1366 review: withRepoLocksOf holds every repo a key's lock rows live in, taken in sorted order (no rollback deadlock)", async () => {
  const { data, engine } = world();
  await acquireRepoLock(data, engine, { repo: "o/a", runKey: "o/z#1", mode: "shared", processKey: "p1" });
  const order: string[] = [];
  let releaseFn: () => void = () => {};
  const section = withRepoLocksOf(data, "o/z", async () => ["o/z#1"], async () => {
    order.push("fn");
    await new Promise<void>((r) => (releaseFn = r));
  });
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  // A concurrent in-order section on o/a must wait: the submission already holds it.
  const competitor = withRepoLock("o/a", async () => void order.push("competitor"));
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assertEquals(order, ["fn"]);
  releaseFn();
  await section;
  await competitor;
  assertEquals(order, ["fn", "competitor"]);
});

test("PR #1613 review: a NESTED lock set that widens to an earlier-sorting repo never acquires it out of order — the outermost set re-takes everything sorted", async () => {
  const { data, engine } = world();
  const trace: string[] = [];
  let runs = 0;
  await withRepoLocksOf(data, "o/z", async () => ["o/z#1"], async () => {
    runs++;
    // A row appears in an EARLIER-sorting repo after the outer set was taken.
    if (runs === 1) await acquireRepoLock(data, engine, { repo: "o/a", runKey: "o/z#1", mode: "shared", processKey: "p1" }).catch(() => {});
    await withRepoLocksOf(data, "o/z", async () => ["o/z#1"], async () => void trace.push(`inner:${runs}`));
  });
  // The nested call refused the out-of-order acquisition; the outer set retried holding o/a AND o/z.
  assertEquals(trace, ["inner:2"]);
  assertEquals(runs, 2);
});

test("PR #1613 review: a nested widening to a LATER-sorting repo is acquired in order (no needless retry)", async () => {
  const { data, engine } = world();
  await acquireRepoLock(data, engine, { repo: "o/z", runKey: "o/a#1", mode: "shared", processKey: "p1" });
  let runs = 0;
  let inner = 0;
  await withRepoLocksOf(data, "o/a", async () => [], async () => {
    runs++;
    await withRepoLocksOf(data, "o/a", async () => ["o/a#1"], async () => void inner++);
  });
  assertEquals([runs, inner], [1, 1]);
});

test("PR #1613 review: assertRepoLocksHeldIn fails closed on a lock row in a repo whose mutex is not held", async () => {
  const { data, engine } = world();
  await acquireRepoLock(data, engine, { repo: "o/b", runKey: "k#1", mode: "shared", processKey: "p1" });
  await withRepoLock("o/b", () => serialTx(data.open(), (q) => assertRepoLocksHeldIn(q, ["k#1"])));
  await acquireRepoLock(data, engine, { repo: "o/a", runKey: "k#1", mode: "shared", processKey: "p1" }).catch(() => {});
  let caught: unknown = null;
  await withRepoLock("o/b", () => serialTx(data.open(), (q) => assertRepoLocksHeldIn(q, ["k#1"]))).catch((e) => (caught = e));
  assertEquals(caught instanceof RepoLockSetWidenedError, true);
  // The outermost set retries holding the widened set and the assertion then passes.
  let ok = 0;
  await withRepoLocksOf(data, "o/b", async () => [], () => serialTx(data.open(), async (q) => {
    await assertRepoLocksHeldIn(q, ["k#1"]);
    ok++;
  }));
  assertEquals(ok, 1);
});

test("PR #1981 review: a snapshot scanned while a serialTx was open is uncommitted and rescanned for the grant", async () => {
  const { data, raw } = world();
  const clean = await snapshotTrackedRuns(data, REPO);
  assertEquals(clean.committed, true);
  let snap: Awaited<ReturnType<typeof snapshotTrackedRuns>> | undefined;
  await serialTx(data.open(), async () => {
    snap = await snapshotTrackedRuns(data, REPO);
  });
  assertEquals(snap?.committed, false);
  // The (possibly rolled-back) state it read is never reused: the decision sees the committed PR.
  pr(raw, "o/r#9", "converging", "p9");
  const seen = await withRepoLock(REPO, async () => (snap ? currentTrackedForTest(data, snap) : undefined));
  assertEquals(seen?.prs.map((p) => p.pr_key), ["o/r#9"]);
});

test("PR #1981 review: a grant decision holding the DB queue never waits for a re-entrant body that needs the queue", async () => {
  const { data } = world();
  const { serialSection } = await import("./serialTx.ts");
  const outcome = await withRepoLock(REPO, async () => {
    const acquiring = acquireRepoLock(data, null, { repo: REPO, runKey: "o/r#2", mode: "exclusive" });
    // A sibling re-entrant body that reaches the queue only after the acquire holds it.
    const sibling = withRepoLock(REPO, async () => {
      await new Promise((r) => setTimeout(r, 20));
      await serialSection(async () => undefined);
    });
    const done = Promise.all([acquiring, sibling]).then(() => "done");
    return Promise.race([done, new Promise((r) => setTimeout(() => r("wedged"), 3000))]);
  });
  assertEquals(outcome, "done");
});
