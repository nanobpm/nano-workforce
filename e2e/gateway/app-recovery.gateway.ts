// The app machine is lost, and the app is recovered on another one (issue #2041).
//
// Real processes throughout: a RELEASED nano gateway, `main.ts` as the app, and the `npm run backup` /
// `npm run restore` scripts. The test plays the agents (it activates and completes their jobs) and GitHub
// (a local server behind `github-redirect.ts`).
//
//   start runs -> back up -> make progress -> kill the app, lose its database -> restore elsewhere ->
//   start -> every run is held and the app starts nothing, also after a restart -> the operator resumes the
//   runs and ends the recovery -> they go on from where they stood.
//
// Then the old machine comes back: it is refused, and so is any second app; if two overlap anyway,
// the older one starts over and is refused too.
//
// Run with `npm run e2e:gateway` (NWF_GATEWAY_BIN, see agentic-remote.gateway.ts).

import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { testTmpDir } from "#test-boot";
import { gatewayEnv } from "./env.ts";

const REPO = resolve(import.meta.dirname, "../..");
const GATEWAY_BIN = process.env.NWF_GATEWAY_BIN;
const LEASE_TTL_MS = 6_000;
const WAIT_MS = 90_000;
const skip = GATEWAY_BIN ? false : "NWF_GATEWAY_BIN is not set (CI downloads the released gateway)";
if (!GATEWAY_BIN && process.env.CI) throw new Error("NWF_GATEWAY_BIN must point at a released nano gateway binary in CI");

type Json = Record<string, unknown>;

async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const srv = createTcpServer();
    srv.once("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => ok(port));
    });
  });
}

/** One app process and everything it printed. */
interface App {
  proc: ChildProcess;
  port: number;
  db: string;
  log: string;
  exit: Promise<number | null>;
}

describe("the app is recovered on another machine (real gateway, real app)", { skip, timeout: 10 * 60_000 }, () => {
  const dir = testTmpDir("nwf-recovery-");
  const oldDb = join(dir, "old-machine.db");
  const newDb = join(dir, "new-machine.db");
  const backup = join(dir, "backups", "app.db");
  const merged = new Set<number>();
  const apps: App[] = [];
  let gateway: ChildProcess | undefined;
  let gatewayPort = 0;
  let github: Server;
  let githubUrl = "";
  let current: App;

  // ---- the engine and the agents -------------------------------------------------------------
  const engine = async (method: string, path: string, body?: unknown): Promise<Json> => {
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/v2${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${raw}`);
    return raw === "" ? {} : JSON.parse(raw);
  };

  async function waitFor<T>(what: string, probe: () => Promise<T | undefined> | T | undefined): Promise<T> {
    const deadline = Date.now() + WAIT_MS;
    let last: unknown;
    for (;;) {
      try {
        const v = await probe();
        if (v !== undefined) return v;
      } catch (err) {
        last = err;
      }
      if (Date.now() > deadline) {
        const at = await engine("POST", "/element-instances/search", { filter: { state: "ACTIVE" }, page: { limit: 100 } }).catch(() => ({}) as Json);
        const parked = (Array.isArray(at.items) ? at.items : []).map((e) => `${e.processInstanceKey}:${e.elementId}`).join(" ");
        throw new Error(`timed out waiting for ${what} (${String(last ?? "no error")})\nactive elements: ${parked}\n--- app log ---\n${apps.at(-1)?.log.slice(-6_000)}`);
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  /** The review jobs the test's agent is working on, by PR. Held across the app's death. */
  const reviews = new Map<string, string>();
  const activateReviews = async (): Promise<void> => {
    const res = await engine("POST", "/jobs/activation", { type: "senior:pr-review", worker: "test-agent", timeout: 600_000, maxJobsToActivate: 10, requestTimeout: 500 });
    for (const job of Array.isArray(res.jobs) ? res.jobs : []) reviews.set(String(job.variables.prKey), String(job.jobKey));
  };
  const reviewOf = (pr: string) =>
    waitFor(`the review job of ${pr}`, async () => {
      if (!reviews.has(pr)) await activateReviews();
      return reviews.get(pr);
    });
  const answerReview = async (pr: string, variables: Json): Promise<void> => {
    await engine("POST", `/jobs/${await reviewOf(pr)}/completion`, { variables });
    reviews.delete(pr);
  };

  /** The scope review is an agent too. It never objects here. */
  let scopeAgent = true;
  const runScopeAgent = async (): Promise<void> => {
    while (scopeAgent) {
      const res = await engine("POST", "/jobs/activation", { type: "senior:scope-classify", worker: "test-agent", timeout: 60_000, maxJobsToActivate: 5, requestTimeout: 500 });
      for (const job of Array.isArray(res.jobs) ? res.jobs : []) {
        await engine("POST", `/jobs/${job.jobKey}/completion`, { variables: { scopeBlocked: false, scopeBlockReason: "" } });
      }
    }
  };
  let scopeAgentDone: Promise<void> = Promise.resolve();

  // ---- the app -------------------------------------------------------------------------------
  const appEnv = (db: string, port: number) =>
    gatewayEnv(process.env, {
      PR_REVIEW_PORT: String(port),
      NANO_APP_DB_URL: `file:./${relative(REPO, db)}`,
      NANO_APP_LEASE_TTL_MS: String(LEASE_TTL_MS),
      NANO_PR_POLL_MS: "500",
      NANO_PR_GITHUB_TRANSPORT: "token",
      ["GITHUB_" + "TOKEN"]: "e2e",
      CAMUNDA_REST_ADDRESS: `http://127.0.0.1:${gatewayPort}/v2`,
      CAMUNDA_AUTH_STRATEGY: "NONE",
      NWF_E2E_GITHUB_URL: githubUrl,
    });

  async function launch(db: string): Promise<App> {
    const port = await freePort();
    const proc = spawn("node", ["--experimental-strip-types", "--import", join(REPO, "e2e/gateway/github-redirect.ts"), "main.ts"], {
      cwd: REPO,
      env: appEnv(db, port),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const app: App = { proc, port, db, log: "", exit: new Promise((r) => proc.once("exit", (code) => r(code))) };
    for (const s of [proc.stdout, proc.stderr]) s?.on("data", (b: Buffer) => {
      app.log += b.toString();
    });
    apps.push(app);
    return app;
  }

  const serving = (app: App) =>
    waitFor("the app to serve", () => {
      if (app.proc.exitCode !== null) throw new Error(`the app exited with ${app.proc.exitCode}`);
      return app.log.includes("nano-workforce serving on") ? true : undefined;
    });

  const script = (name: "backup" | "restore", db: string, ...args: string[]): string =>
    execFileSync("node", ["--experimental-strip-types", `scripts/${name}-db.ts`, ...args], { cwd: REPO, env: appEnv(db, 0), encoding: "utf8", stdio: "pipe" });

  const startPr = async (n: number, convergeOnly: boolean): Promise<void> => {
    const res = await fetch(`http://127.0.0.1:${current.port}/app/api/actions/start/convergence-loop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pr: `owner/repo#${n}`, convergeOnly }),
    });
    assert.equal(res.status, 201, await res.text());
  };

  const query = (db: string, sql: string, ...args: string[]): Json[] => {
    const conn = new DatabaseSync(db, { readOnly: true, timeout: 10_000 });
    try {
      return conn.prepare(sql).all(...args);
    } finally {
      conn.close();
    }
  };
  const status = (n: number, db = current.db) => query(db, "SELECT status FROM pull_requests WHERE pr_key = ?", `owner/repo#${n}`)[0]?.status;
  const reaches = (n: number, want: string) => waitFor(`PR ${n} to be ${want}`, () => (status(n) === want ? true : undefined)).catch((e) => {
    throw new Error(`PR ${n} is ${status(n)}, not ${want}: ${e}`);
  });

  before(async () => {
    github = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      const reply = (body: unknown, code = 200) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const pull = /^\/repos\/owner\/repo\/pulls\/(\d+)$/.exec(path);
      if (pull) {
        const n = Number(pull[1]);
        const landed = merged.has(n);
        return reply({
          number: n, title: `Change ${n}`, body: "", draft: false, state: landed ? "closed" : "open", merged: landed,
          merged_at: landed ? "2026-01-01T00:00:00Z" : null, mergeable: null, mergeable_state: "unknown", user: { login: "someone" },
          head: { ref: `change-${n}`, sha: String(n).repeat(40).slice(0, 40), repo: { full_name: "owner/repo" } }, base: { ref: "main", repo: { full_name: "owner/repo" } },
        });
      }
      if (path === "/repos/owner/repo") return reply({ default_branch: "main" });
      if (path === "/graphql") {
        const none = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null }, totalCount: 0 };
        return reply({ data: { repository: { pullRequest: { reviewThreads: none, closingIssuesReferences: none } } } });
      }
      if (/\/(reviews|comments|files|commits|requested_reviewers)$/.test(path)) return reply(path.endsWith("requested_reviewers") ? { users: [], teams: [] } : []);
      return reply({ message: "Not Found" }, 404);
    });
    await new Promise<void>((r) => github.listen(0, "127.0.0.1", r));
    const addr = github.address();
    githubUrl = `http://127.0.0.1:${typeof addr === "object" && addr !== null ? addr.port : 0}`;

    gatewayPort = await freePort();
    for (const d of ["projects", "data", "extensions"]) mkdirSync(join(dir, "gateway", d), { recursive: true });
    gateway = spawn(GATEWAY_BIN ?? "", [], {
      cwd: join(dir, "gateway"),
      env: gatewayEnv(process.env, {
        PORT: String(gatewayPort),
        NANOBPMN_PROJECTS_DIR: join(dir, "gateway", "projects"),
        NANOBPMN_DATA_DIR: join(dir, "gateway", "data"),
        NANOBPMN_EXTENSIONS_DIR: join(dir, "gateway", "extensions"),
        NANOBPMN_METRICS: "off",
      }),
      stdio: "ignore",
    });
    await waitFor("the gateway to listen", async () => (await engine("GET", "/topology"), true));
    scopeAgentDone = runScopeAgent();
    current = await launch(oldDb);
    await serving(current);
  });

  after(async () => {
    scopeAgent = false;
    await scopeAgentDone;
    for (const a of apps) if (a.proc.exitCode === null) a.proc.kill("SIGKILL");
    await Promise.all(apps.map((a) => a.exit));
    if (gateway) {
      const gone = new Promise((r) => gateway?.once("exit", r));
      gateway.kill("SIGKILL");
      await gone;
    }
    await new Promise((r) => github?.close(r));
    if (process.env.NWF_GATEWAY_E2E_KEEP !== "1") rmSync(dir, { recursive: true, force: true });
  });

  test("runs, questions and merges carry on from a restored backup", async () => {
    await startPr(1, true);
    await startPr(2, false);
    for (const n of [1, 2]) await reviewOf(`owner/repo#${n}`);

    // Back up while the app runs. The runs move on afterwards.
    console.log(script("backup", oldDb, backup));
    await answerReview("owner/repo#1", { status: "needs_input", summary: "a decision is needed", question: "Which retry cap?" });
    await reaches(1, "escalated");
    await answerReview("owner/repo#2", { status: "converged", summary: "all good" });
    await reaches(2, "waiting_merge");
    await startPr(3, true);
    await reviewOf("owner/repo#3");
    await startPr(4, true);
    await answerReview("owner/repo#4", { status: "converged", summary: "all good" });
    await reaches(4, "converged");
    // The row says so before the run has released its lock and ended.
    const ended = query(oldDb, "SELECT process_key FROM pull_requests WHERE pr_key = 'owner/repo#4'")[0]?.process_key;
    await waitFor("the run of PR 4 to end", async () => ((await engine("GET", `/process-instances/${ended}`)).state === "COMPLETED" ? true : undefined));

    // The machine is lost. Its disk turns up again later, so keep a copy for the next test.
    current.proc.kill("SIGKILL");
    await current.exit;
    for (const s of ["", "-wal", "-shm"]) if (existsSync(oldDb + s)) copyFileSync(oldDb + s, join(dir, `found.db${s}`));
    for (const s of ["", "-wal", "-shm"]) rmSync(oldDb + s, { force: true });

    // Another machine: a fresh install, the backup, and the same engine.
    console.log(script("restore", newDb, backup));
    assert.equal(status(1, newDb), "converging", "the backup is older than the question");
    assert.equal(status(3, newDb), undefined, "the backup is older than PR 3");
    current = await launch(newDb);
    await serving(current);
    assert.match(current.log, /caught up with the engine after a restore/);
    assert.match(current.log, /not recovered: pull_requests owner\/repo#4: started and completed after the backup/);
    assert.equal(status(4), undefined, "reported, not guessed");
    assert.deepEqual([1, 2, 3].map((n) => status(n)), ["escalated", "waiting_merge", "converging"], "the rows say where each run stands");
    assert.deepEqual(query(newDb, "SELECT pr_key, status, question FROM escalations").map((r) => ({ ...r })), [
      { pr_key: "owner/repo#1", status: "open", question: "Which retry cap?" },
    ]);

    const keyOf = (n: number) => String(query(newDb, "SELECT process_key FROM pull_requests WHERE pr_key = ?", `owner/repo#${n}`)[0]?.process_key);
    const suspended = async (n: number) => (await engine("GET", `/process-instances/${keyOf(n)}`)).state === "SUSPENDED";
    const post = async (path: string, body: Json) => {
      const res = await fetch(`http://127.0.0.1:${current.port}/app/api/actions/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, text: await res.text() };
    };
    for (const n of [1, 2, 3]) assert.match(current.log, new RegExp(`held until an operator resumes or cancels it: pull_requests ${keyOf(n)}: owner/repo#${n}`));

    // The agent that worked on PR 3 when it was held cannot renew its lease, so its worker stops it.
    const renewed = await fetch(`http://127.0.0.1:${gatewayPort}/v2/jobs/${await reviewOf("owner/repo#3")}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ changeset: { timeout: 600_000 } }),
    });
    assert.ok([400, 404, 409].includes(renewed.status), `the lease was renewed: HTTP ${renewed.status}`);

    // Neither GitHub nor an agent moves a held run: PR 2 is merged, and the agent of PR 3 hands in its result.
    merged.add(2);
    await answerReview("owner/repo#3", { status: "converged", summary: "all good" });
    // Restore-pending is durable: the second start is a crash and a restart on the same database.
    for (const start of [1, 2]) {
      if (start === 2) {
        current.proc.kill("SIGKILL");
        await current.exit;
        current = await launch(newDb);
        await serving(current);
        assert.match(current.log, /nothing starts or merges until an operator ends the recovery/);
      }
      await new Promise((r) => setTimeout(r, 5_000)); // ten poll intervals
      assert.deepEqual([1, 2, 3].map((n) => status(n)), ["escalated", "waiting_merge", "converging"]);
      for (const n of [1, 2, 3]) assert.ok(await suspended(n), `PR ${n} is suspended`);
      const listed = await (await fetch(`http://127.0.0.1:${current.port}/app/api/restore/holds`)).json();
      assert.deepEqual(new Set(listed.items.map((h: Json) => `${h.subject} ${h.resumable}`)), new Set(["owner/repo#1 true", "owner/repo#2 true", "owner/repo#3 true"]));
      const refused = await post("restore/end", {});
      assert.equal(refused.status, 409, refused.text);
      assert.doesNotMatch(current.log, /worker registered/);
    }

    // Resumed, a run waits for the app, which hosts no worker until the recovery has ended.
    for (const n of [1, 2, 3]) {
      const res = await post("restore/hold", { processInstanceKey: keyOf(n), action: "resume" });
      assert.equal(res.status, 200, res.text);
      assert.equal(await suspended(n), false);
    }
    const locks = query(newDb, "SELECT run_key FROM repo_locks WHERE run_key = 'owner/repo#3' AND state = 'held'");
    assert.equal(locks.length, 1, "it took the lock the backup did not show");
    assert.notEqual((await post("start/convergence-loop", { pr: "owner/repo#6", convergeOnly: true })).status, 201, "still restore-pending");
    const ending = await post("restore/end", {});
    assert.equal(ending.status, 200, ending.text);
    await waitFor("the app to start over", () => (current.log.split("nano-workforce serving on").length > 2 ? true : undefined));

    // Each run goes on from where it stood, and the question can be answered.
    await reaches(3, "converged");
    await reaches(2, "merged");
    const task = await waitFor("the open user task", async () => {
      const res = await engine("POST", "/user-tasks/search", { filter: { elementId: "wait-answer", state: "CREATED" } });
      return Array.isArray(res.items) && res.items.length === 1 ? res.items[0] : undefined;
    });
    await engine("POST", `/user-tasks/${task.userTaskKey}/completion`, { variables: { answer: "three" } });
    await answerReview("owner/repo#1", { status: "converged", summary: "three it is" });
    await reaches(1, "converged");
    assert.equal(query(newDb, "SELECT status FROM escalations")[0]?.status, "answered");

    // The restore lost PR 4. Only its explicit submission starts it again.
    assert.equal(status(4), undefined);
    await startPr(4, true);
    await answerReview("owner/repo#4", { status: "converged", summary: "all good" });
    await reaches(4, "converged");
  });

  test("the old machine, and any second app, is refused", async () => {
    const old = await launch(join(dir, "found.db"));
    assert.equal(await old.exit, 1, old.log);
    assert.match(old.log, /did not start: this database is out of date/);

    const second = await launch(join(dir, "second.db"));
    assert.equal(await second.exit, 1, second.log);
    assert.match(second.log, /did not start: another app is active on this engine/);
    for (const a of [old, second]) assert.doesNotMatch(a.log, /resources deployed|worker registered/);
    assert.equal(current.proc.exitCode, null, "the active app is untouched");
  });

  test("an app that was frozen while another took over starts over, and is refused", async () => {
    const frozen = current;
    script("backup", frozen.db, backup);
    frozen.proc.kill("SIGSTOP");
    const third = join(dir, "third-machine.db");
    script("restore", third, backup);
    current = await launch(third);
    await serving(current);
    frozen.proc.kill("SIGCONT");
    assert.equal(await frozen.exit, 1);
    assert.match(frozen.log, /app lease lapsed: .*Starting over/);
    assert.match(frozen.log, /did not start: this database is out of date/);

    // Neither a clean stop nor a crash makes a restart on the same machine wait for the lease.
    for (const [signal, code] of [["SIGTERM", 0], ["SIGKILL", null]] as const) {
      current.proc.kill(signal);
      assert.equal(await current.exit, code);
      current = await launch(third);
      await serving(current);
      assert.doesNotMatch(current.log, /checking whether it is alive|caught up with the engine/);
    }
  });
});
