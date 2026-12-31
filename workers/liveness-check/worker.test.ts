// Issue #1023: the convergence loop must not dispatch an agent job for a PR that is already merged or
// closed. `pr.liveness-check` runs before every agent dispatch and publishes `prGone`.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PrState } from "../../app/github.ts";
import { makeHandler } from "./worker.ts";

function fakeApp(rows: Record<string, unknown>[]) {
  const updates: Array<[unknown, Record<string, unknown>]> = [];
  const table = (_name: string, key: string) => ({
    get: async (k: unknown) => rows.find((r) => r[key] === k),
    findOne: async () => null,
    find: async () => [],
    insert: async () => 1,
    update: async (k: unknown, patch: Record<string, unknown>) => {
      updates.push([k, patch]);
      const row = rows.find((r) => r[key] === k);
      if (row) Object.assign(row, patch);
    },
  });
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  // biome-ignore lint/plugin: minimal in-memory AppApi test double
  // The terminal claim (closedPrIsGone, PR #1791) writes its tombstone through the raw connection.
  // The claim is held for the sampled owner only while that owner still owns the row (`[prKey, owner]`).
  const open = () => ({
    exec: async () => ({ changed: 1 }),
    tx: async <T>(fn: (t: unknown) => Promise<T>): Promise<T> => fn(undefined),
    query: async (_sql: string, params: unknown[] = []) => (rows.some((r) => r.pr_key === params[0] && String(r.process_key) === params[1]) ? [{ held: 1 }] : []),
  });
  return { app: { data: { table, open }, log } as never, updates };
}

// biome-ignore lint/plugin: bare stub job — the worker reads only variables + processInstanceKey
const job = (variables: Record<string, unknown>, processInstanceKey = "PI-1") => ({ variables, processInstanceKey }) as never;
// biome-ignore lint/plugin: partial PrState — classifyPrLiveness reads only merged/state
const st = (s: Partial<PrState>) => s as PrState;

test("liveness-check: a MERGED PR publishes prGone=merged and marks the row merged", async () => {
  const rows = [{ pr_key: "o/r#1", process_key: "PI-1", status: "converging" }];
  const { app, updates } = fakeApp(rows);
  const handler = makeHandler({ readPrState: async () => st({ merged: true, state: "closed" }) });
  assert.deepEqual(await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), app), { prGone: "merged" });
  assert.equal(rows[0].status, "merged");
  assert.equal(updates.length, 1);
});

test("liveness-check: a CLOSED (unmerged) PR publishes prGone=closed", async () => {
  const { app } = fakeApp([{ pr_key: "o/r#1", process_key: "PI-1", status: "converging" }]);
  const handler = makeHandler({ readPrState: async () => st({ merged: false, state: "closed" }) });
  assert.deepEqual(await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), app), { prGone: "closed" });
});

test("liveness-check: an OPEN PR publishes an empty prGone (dispatch proceeds)", async () => {
  const { app, updates } = fakeApp([]);
  const handler = makeHandler({ readPrState: async () => st({ merged: false, state: "open" }) });
  assert.deepEqual(await handler(job({ prKey: "o/r#1" }), app), { prGone: "" });
  assert.equal(updates.length, 0);
});

test("liveness-check: an unreadable/throwing state publishes prGone=unknown, distinct from OPEN (never ends a live loop)", async () => {
  const { app } = fakeApp([]);
  assert.deepEqual(await makeHandler({ readPrState: async () => null })(job({ prKey: "o/r#1" }), app), { prGone: "unknown" });
  const throwing = makeHandler({
    readPrState: async () => {
      throw new Error("down");
    },
  });
  assert.deepEqual(await throwing(job({ prKey: "o/r#1" }), app), { prGone: "unknown" });
});

test("liveness-check: a CLOSED read whose confirming re-read is unreadable publishes prGone=unknown", async () => {
  const { app } = fakeApp([{ pr_key: "o/r#1", process_key: "PI-1", status: "converging" }]);
  const reads = [st({ merged: false, state: "closed" }), null];
  const handler = makeHandler({ readPrState: async () => reads.shift() ?? null });
  assert.equal((await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), app)).prGone, "unknown");
});

// PR #2101 review: the confirming read is normalised like the first one, so a throw never fails the job.
test("liveness-check: a CLOSED read whose confirming re-read THROWS publishes prGone=unknown and abandons nothing", async () => {
  const rows = [{ pr_key: "o/r#1", process_key: "PI-1", status: "converging" }];
  const { app, updates } = fakeApp(rows);
  let reads = 0;
  const handler = makeHandler({
    readPrState: async () => {
      if (reads++ > 0) throw new Error("down");
      return st({ merged: false, state: "closed" });
    },
  });
  assert.equal((await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), app)).prGone, "unknown");
  assert.equal(reads, 2);
  assert.equal(rows[0].status, "converging");
  assert.equal(updates.length, 0);
});

test("liveness-check: a superseded run still ends its own loop but never writes the new run's row", async () => {
  const rows = [{ pr_key: "o/r#1", process_key: "PI-NEW", status: "converging" }];
  const { app, updates } = fakeApp(rows);
  const handler = makeHandler({ readPrState: async () => st({ merged: true, state: "closed" }) });
  assert.deepEqual(await handler(job({ prKey: "o/r#1" }, "PI-OLD"), app), { prGone: "merged" });
  assert.equal(updates.length, 0);
});

test("liveness-check: a MERGED exit preserves merged-completion side effects (merged_at stamped)", async () => {
  const rows: Record<string, unknown>[] = [{ pr_key: "o/r#1", process_key: "PI-1", status: "converging" }];
  const { app } = fakeApp(rows);
  const handler = makeHandler({ readPrState: async () => st({ merged: true, state: "closed" }) });
  await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), app);
  assert.equal(typeof rows[0].merged_at, "string");
});

test("liveness-check: a persistence failure PROPAGATES (terminal bookkeeping stays retryable)", async () => {
  for (const s of [st({ merged: true, state: "closed" }), st({ merged: false, state: "closed" })]) {
    const handler = makeHandler({ readPrState: async () => s });
    const table = () => ({
      get: async () => ({ pr_key: "o/r#1", process_key: "PI-1", status: "converging" }),
      findOne: async () => null,
      find: async () => [],
      insert: async () => {
        throw new Error("db down");
      },
      update: async () => {
        throw new Error("db down");
      },
    });
    const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
    // biome-ignore lint/plugin: minimal failing AppApi test double
    const app = { data: { table }, log } as never;
    await assert.rejects(handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), app));
  }
});

test("an open PR re-publishes capture-head's per-round envelope under the reserved names (#1548)", async () => {
  const handler = makeHandler({ readPrState: async () => st({ merged: false, state: "open" }) });
  const env = { repository: { url: "https://github.com/o/r.git", ref: "feat/x", cloneTimeoutMs: 600000, baseRef: "main", sha: "" } };
  const { app } = fakeApp([]);
  const out: Record<string, unknown> = { ...(await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1, roundAgentTask: JSON.stringify(env) }), app)) };
  assert.equal(out.prGone, "");
  assert.deepEqual(out["io.nanobpm.agentTask"], env);
  assert.equal(out["io.nanobpm.agentTask.repository.cloneTimeoutMs"], "600000");
  assert.equal(out["io.nanobpm.agentTask.repository.sha"], "");
  // No per-round envelope (e.g. the merge loop) → nothing re-published.
  const bare: Record<string, unknown> = { ...(await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), app)) };
  assert.deepEqual(bare, { prGone: "" });
});

// PR #1791 review: a PR closed BY nwf's own close+reopen nudge (an intent row exists) is not gone — a
// replacement run reaching the gate before the reopen lands must not be ended.
test("liveness-check: a CLOSED PR carrying an nwf close intent fails open (prGone empty)", async () => {
  const rows = [{ pr_key: "o/r#1", process_key: "PI-1", status: "converging", state: "closed-observed", head: "h1", requested_at: "t", updated_at: "t" }];
  const { app, updates } = fakeApp(rows);
  const handler = makeHandler({ readPrState: async () => st({ merged: false, state: "closed" }) });
  const out = await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), app);
  assert.equal(out.prGone, "");
  assert.equal(rows[0].status, "converging");
  assert.equal(updates.length, 0);
});

// PR #1791 review: only a SUCCESSFUL empty intent read authorises abandonment — a lookup failure propagates.
test("liveness-check: an intent-lookup failure propagates and abandons nothing", async () => {
  const rows = [{ pr_key: "o/r#1", process_key: "PI-1", status: "converging" }];
  const { app, updates } = fakeApp(rows);
  const failing = { ...app, data: { table: (n: string, k: string) => (n === "pr_close_intents" ? { get: async () => Promise.reject(new Error("db down")) } : app.data.table(n, k)) } };
  const handler = makeHandler({ readPrState: async () => st({ merged: false, state: "closed" }) });
  // biome-ignore lint/plugin: test double
  await assert.rejects(() => handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), failing as never));
  assert.equal(updates.length, 0);
});

// PR #1791 review: recovery may reopen the PR (and settle its intent) after the first CLOSED read.
test("liveness-check: a PR reopened after the CLOSED read is not gone", async () => {
  const rows = [{ pr_key: "o/r#1", process_key: "PI-1", status: "converging" }];
  const { app, updates } = fakeApp(rows);
  let reads = 0;
  const handler = makeHandler({ readPrState: async () => st({ merged: false, state: reads++ === 0 ? "closed" : "open" }) });
  assert.equal((await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), app)).prGone, "");
  assert.equal(updates.length, 0);
});

// PR #1864 review: a CLOSED snapshot refreshed to MERGED by the confirming re-read is merged, not open.
test("liveness-check: a CLOSED read refreshed to MERGED publishes prGone=merged", async () => {
  const rows = [{ pr_key: "o/r#1", process_key: "PI-1", status: "converging" }];
  const { app, updates } = fakeApp(rows);
  let reads = 0;
  const handler = makeHandler({ readPrState: async () => st({ merged: reads++ > 0, state: "closed" }) });
  assert.equal((await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), app)).prGone, "merged");
  assert.equal(updates.some(([, p]) => p.status === "abandoned"), false);
});

// PR #1864 review: the gate's false verdict wins even when the confirming read itself is CLOSED — a close
// intent recorded during that read means the nudge is pending, so the run must not be abandoned.
test("liveness-check: a close intent appearing during a CLOSED confirming read is not gone", async () => {
  const rows = [{ pr_key: "o/r#1", process_key: "PI-1", status: "converging" }];
  const { app, updates } = fakeApp(rows);
  let intentReads = 0;
  const base = (app as { data: { table: (n: string, k: string) => unknown; open: unknown } }).data;
  const withIntent = {
    ...(app as object),
    data: { ...base, table: (n: string, k: string) => (n === "pr_close_intents" ? { get: async () => (intentReads++ === 0 ? undefined : { pr_key: "o/r#1", state: "closed-observed", head: "h1", requested_at: "t", updated_at: "t" }) } : base.table(n, k)) },
  };
  const handler = makeHandler({ readPrState: async () => st({ merged: false, state: "closed" }) });
  // biome-ignore lint/plugin: test double
  assert.equal((await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), withIntent as never)).prGone, "");
  assert.equal(rows[0].status, "converging");
  assert.equal(updates.length, 0);
});

// PR #1791 review: abandonment is OWNER-bound. A resubmission that replaces the sampled run after the
// liveness read (here: right after persistGone samples the owner) is a live run, so the straggler's
// abandon must write nothing onto the replacement's row.
test("liveness-check: a resubmission landing before the abandon leaves the replacement's row live", async () => {
  const row: Record<string, unknown> = { pr_key: "o/r#1", process_key: "PI-1", status: "converging" };
  const { app, updates } = fakeApp([row]);
  const data = Reflect.get(app, "data");
  const table = data.table;
  let prGets = 0;
  data.table = (name: string, key: string) => {
    const t = table(name, key);
    if (name !== "pull_requests") return t;
    return {
      ...t,
      get: async (k: unknown) => {
        const r = await t.get(k);
        // The first pull_requests read is persistGone's owner sample; the replacement lands right after it.
        if (++prGets === 1) {
          const sampled = { ...r };
          row.process_key = "PI-NEW";
          return sampled;
        }
        return r;
      },
    };
  };
  const handler = makeHandler({ readPrState: async () => st({ merged: false, state: "closed" }) });
  await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), app).catch(() => {});
  assert.equal(row.status, "converging");
  assert.deepEqual(updates.filter(([k]) => k === "o/r#1"), []);
});

// PR #1864 review: a resubmission that CLEARS `process_key` before persistGone samples it must not
// disable the owner fence (a null sample used to pass `{}`), so a replacement enrolled during the
// abandon keeps its row live.
test("liveness-check: a null owner sample still fences the abandon to this job's run", async () => {
  const row: Record<string, unknown> = { pr_key: "o/r#1", process_key: "PI-1", status: "converging" };
  const { app, updates } = fakeApp([row]);
  const data = Reflect.get(app, "data");
  const table = data.table;
  let prGets = 0;
  data.table = (name: string, key: string) => {
    const t = table(name, key);
    if (name !== "pull_requests") return t;
    return {
      ...t,
      get: async (k: unknown) => {
        const r = await t.get(k);
        if (++prGets === 1) {
          // persistGone samples a cleared owner; the replacement enrolls right after.
          row.process_key = "PI-NEW";
          return { ...r, process_key: null };
        }
        return r;
      },
    };
  };
  const handler = makeHandler({ readPrState: async () => st({ merged: false, state: "closed" }) });
  await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), app).catch(() => {});
  assert.equal(row.status, "converging");
  assert.deepEqual(updates.filter(([k]) => k === "o/r#1"), []);
});
