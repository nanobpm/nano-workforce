// The repo-lock test world (issue #1316, #1550): a real in-memory DataLayer over the shipping schema,
// a `table()` surface for the row-level writers (mark-merged, abandon), and a lock-row reader. Shared by
// the worker-level lock tests (app/repoLockConvergence.test.ts) and the engine-backed concurrency test
// (app/convergenceLockEngine.test.ts) — one harness, not two divergent copies.
import type { DatabaseSync } from "node:sqlite";
import { emptySearchPageInfo, type EngineClient } from "@nanobpm/urban";
import "./completedElementInstances.ts";
import { noopLog } from "./log.ts";
import { freshData } from "./reconcileDb.ts";
import type { PushEvidenceEngine } from "../app/supervisorPushBridge.ts";

export const REPO = "o/r";

type Publish = (m: { name: string; correlationKey?: string; variables?: Record<string, unknown> }) => Promise<void>;

/** Build the world. `engine` defaults to a double that records each published correlation key; pass a
 *  real engine (e.g. the testkit WASM engine) to route `lock-granted` to live process instances. */
export function world(realEngine?: { publishMessage: Publish } & Partial<PushEvidenceEngine>) {
  const { data, raw } = freshData();
  raw.exec(`CREATE VIEW IF NOT EXISTS feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  raw.exec(`CREATE VIEW IF NOT EXISTS plans__tracking AS SELECT *, status AS derived_status FROM plans`);
  raw.exec(`CREATE VIEW IF NOT EXISTS pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  const published: string[] = [];
  const recording: Publish = async (m) => {
    published.push(String(m.correlationKey));
    if (realEngine) await realEngine.publishMessage(m);
  };
  // biome-ignore lint/suspicious/noExplicitAny: engine double — only publishMessage and the agent-result bridge's reads are exercised.
  const engine: any = {
    publishMessage: recording,
    // Spreading a real engine would drop its prototype methods, so forward by name (the agent-result bridge reads variables).
    searchVariables: async (filter: Parameters<EngineClient["searchVariables"]>[0]) => (realEngine?.searchVariables ? realEngine.searchVariables(filter) : []),
    searchVariablesPage: async (query: Parameters<EngineClient["searchVariablesPage"]>[0]) =>
      realEngine?.searchVariablesPage ? realEngine.searchVariablesPage(query) : { items: [], page: emptySearchPageInfo() },
    getElementInstance: async (key: string) => realEngine?.getElementInstance?.(key) ?? null,
  };
  // A minimal `table()` surface over the same raw DB for the row-level writers (mark-merged, abandon).
  const table = (name: string, key: string) => {
    const where = (q: Record<string, unknown>) => {
      const ks = Object.keys(q);
      return { sql: ks.length ? ` WHERE ${ks.map((k) => `"${k}" = ?`).join(" AND ")}` : "", args: ks.map((k) => q[k]) as never[] };
    };
    const find = async (q: Record<string, unknown> = {}) => {
      const w = where(q);
      return raw.prepare(`SELECT * FROM "${name}"${w.sql}`).all(...w.args).map((r) => ({ ...r }));
    };
    return {
      find,
      findOne: async (q: Record<string, unknown>) => (await find(q))[0] ?? null,
      get: async (k: unknown) => (await find({ [key]: k }))[0],
      insert: async (row: Record<string, unknown>) => {
        const ks = Object.keys(row);
        raw.prepare(`INSERT INTO "${name}" (${ks.map((k) => `"${k}"`).join(",")}) VALUES (${ks.map(() => "?").join(",")})`).run(...(ks.map((k) => row[k]) as never[]));
      },
      update: async (k: unknown, patch: Record<string, unknown>) => {
        const ks = Object.keys(patch);
        raw.prepare(`UPDATE "${name}" SET ${ks.map((c) => `"${c}" = ?`).join(",")} WHERE "${key}" = ?`).run(...(ks.map((c) => patch[c]) as never[]), k as never);
      },
    };
  };
  // biome-ignore lint/suspicious/noExplicitAny: DataLayer double — raw SQL plus the table() surface above.
  const full: any = { open: data.open, table };
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double — data, engine and log only.
  const app: any = { data: full, engine, log: noopLog() };
  return { data, full, raw, engine, published, app };
}
export function pr(raw: DatabaseSync, key: string, status: string, processKey: string | null = null) {
  raw
    .prepare(`INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES (?, ?, ?, 'u', ?, ?, 't', 't')`)
    .run(key, REPO, Number(key.split("#")[1]), status, processKey);
}
export function feature(raw: DatabaseSync, key: string, status: string, processKey: string, prKey: string | null = null) {
  raw
    .prepare(
      `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at)
       VALUES (?, ?, 1, 'u', 'main', ?, ?, ?, 't', 't')`,
    )
    .run(key, REPO, status, processKey, prKey);
}
export const lockRow = (raw: DatabaseSync, runKey: string) => {
    const r = raw.prepare(`SELECT state, process_key FROM repo_locks WHERE run_key = ?`).get(runKey) as { state: string; process_key: string | null } | undefined;
    return r ? { state: r.state, process_key: r.process_key } : undefined;
  };
