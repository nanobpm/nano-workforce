// Issue #1413: integration validation of follow-up provenance discovery across a crash and restart.
//
// Each scenario runs the REAL poller pass (`pollFollowUps`) and the REAL follow-up starter
// (`defaultFollowUpStarter` → `startFeature`, whose `feature_runs` ledger is the replay guard) against
// an app booted on a file-backed SQLite DB. A crash is modelled faithfully: an external write (GitHub or
// engine) LANDS and then never returns — the in-flight pass is abandoned mid-step and the host is
// stopped, so no local write after the side effect happens. The app is then re-booted on the SAME DB
// file (the restart) with the SAME external world (GitHub/engine survive a host crash), and further
// passes run. Every scenario asserts the external writes and engine launches happened exactly once.
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { assertEquals } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { defaultFollowUpStarter, followUpBackoffMs, resetKeyLocksForRestart } from "./autoAccept.ts";
import { FEATURE_PROCESS_ID, resetFeatureLaunchLocksForRestart, startFeature } from "./feature.ts";
import { parseIssue } from "./issueParse.ts";
import { resetRepoLocksForRestart } from "./repoLockStore.ts";
import type { FollowUpDispatchDeps } from "./followUpDispatch.ts";
import {
  FOLLOWUP_REVIEW_PROCESS_ID,
  FOLLOWUP_REVIEW_RECONCILE_GRACE_MS,
  type FollowUpGithub,
  type FollowUpPassDeps,
  followUpProvenanceMarker,
  followUpsForPr,
  pollFollowUps,
  recordReviewDecisions,
  setFollowUpPolicy,
} from "./followUps.ts";

// The real starter reads the issue title/labels through the process-wide GitHub transport, which
// neither `world.github()` nor the injected readiness callback intercepts. Force the token transport
// with no token so those reads are hermetic no-ops (no `gh` subprocess, no network), and restore the
// prior environment afterwards (the same pattern as app/feature.test.ts).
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

const APP_ROOT = resolve(import.meta.dirname, "..");
const NOW = new Date("2026-12-16T10:00:00Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);

/** Signalled when a pass reaches its crash point; `crashDuring` waits on it before killing the host. */
let reached: () => void = () => {};
/** A promise that never settles: the pass awaiting it is abandoned, exactly like a killed host. */
const hang = <T>(): Promise<T> => {
  reached();
  return new Promise<T>(() => {});
};

/** The world outside the host: GitHub issues and engine instances. It survives every crash. */
class World {
  readonly instances: Array<{ key: string; processDefinitionId: string; variables: Record<string, unknown> }> = [];
  readonly closedIssues = new Set<number>();
  readonly closeWrites: number[] = [];
  readonly commentWrites: number[] = [];
  readonly commentBodies = new Map<number, string[]>();
  /** One-shot crash hooks: when set, the matching write lands and then the call never returns. */
  crashAfter: { createInstance?: string; closeIssue?: boolean; commentIssue?: boolean; issueState?: number } = {};
  /** The engine's variable read model lags (eventually consistent): searches see nothing while set. */
  varsHidden = false;
  private k = 1000;

  github(): FollowUpGithub {
    return {
      prTexts: async () => ({
        title: "feat: x",
        body: "Closes #1\n\nDeferred-to: #12\nFollow-up: #13",
        baseRef: "main",
        headRef: "feat/issue-1",
        commitMessages: [],
        mergedAt: NOW.toISOString(),
      }),
      issuesWithProvenance: async () => [
        {
          number: 20,
          url: "https://github.com/o/r/issues/20",
          body: `deferred\n${followUpProvenanceMarker({ parent: "o/r#1", branch: "feat/issue-1", run: "issue-1" })}`,
          createdAt: "2026-12-15T10:00:00Z",
        },
      ],
      issueState: async (_repo, n) => {
        if (this.crashAfter.issueState === n) {
          this.crashAfter.issueState = undefined;
          return hang();
        }
        return this.closedIssues.has(n) ? "closed" : "open";
      },
      issueOrigin: async () => ({ body: followUpProvenanceMarker({ parent: "o/r#1", pr: "o/r#7" }), labels: [] }),
      closeIssue: async (_repo, n) => {
        this.closeWrites.push(n);
        this.closedIssues.add(n);
        if (this.crashAfter.closeIssue) {
          this.crashAfter.closeIssue = false;
          return hang();
        }
      },
      commentIssue: async (_repo, n, body) => {
        this.commentWrites.push(n);
        this.commentBodies.set(n, [...(this.commentBodies.get(n) ?? []), body]);
        if (this.crashAfter.commentIssue) {
          this.crashAfter.commentIssue = false;
          return hang();
        }
      },
      hasComment: async (_repo, n, marker) => (this.commentBodies.get(n) ?? []).some((b) => b.includes(marker)),
      isMerged: async () => true,
    };
  }

  engine(): FollowUpPassDeps["engine"] {
    const engine = {
      createInstance: async (req: { processDefinitionId?: string; variables?: Record<string, unknown> }) => {
        const key = String(this.k++);
        const processDefinitionId = req.processDefinitionId ?? "";
        this.instances.push({ key, processDefinitionId, variables: { ...req.variables } });
        if (this.crashAfter.createInstance === processDefinitionId) {
          this.crashAfter.createInstance = undefined;
          return hang();
        }
        return { processInstanceKey: key };
      },
      // The starter wakes repo-lock waiters after a launch; nothing in these scenarios subscribes.
      publishMessage: async () => ({}),
      searchProcessInstances: async (f: { processInstanceKeys?: string[] }) =>
        (f.processInstanceKeys ?? []).filter((key) => this.instances.some((i) => i.key === key)).map((key) => ({ processInstanceKey: key, state: "ACTIVE" })),
      searchVariables: async (f: { name?: string; value?: string; processInstanceKey?: string }) =>
        (this.varsHidden ? [] : this.instances).flatMap((i) =>
          f.name !== undefined &&
          f.name in i.variables &&
          (f.value === undefined || JSON.stringify(i.variables[f.name]) === f.value) &&
          (f.processInstanceKey === undefined || f.processInstanceKey === i.key)
            ? [{ name: f.name, value: JSON.stringify(i.variables[f.name]), processInstanceKey: i.key, scopeKey: i.key, variableKey: "v", isTruncated: false }]
            : [],
        ),
    };
    // A structural fake of the three engine reads/writes the follow-up pass uses.
    return engine as unknown as FollowUpPassDeps["engine"];
  }

  launches(processDefinitionId: string): string[] {
    return this.instances.filter((i) => i.processDefinitionId === processDefinitionId).map((i) => i.key);
  }
}

/** One host incarnation booted on the shared DB file. */
interface Host {
  data: DataLayer;
  stop(): Promise<void>;
  deps(now: Date, dispatch?: (d: FollowUpDispatchDeps) => FollowUpDispatchDeps): FollowUpPassDeps;
}

async function bootHost(dbFile: string, world: World): Promise<Host> {
  // A restart starts with fresh process memory: the crashed pass's in-process locks die with it.
  resetKeyLocksForRestart();
  resetFeatureLaunchLocksForRestart();
  resetRepoLocksForRestart();
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${dbFile}` } });
  const data = app.db;
  return {
    data,
    stop: async () => {
      await app.stop?.();
    },
    deps(now, wrap = (d) => d) {
      const engine = world.engine();
      const starter = defaultFollowUpStarter(data, engine as never, async (_repo, base) => base, undefined, async () => ({ probes: [] }));
      return {
        github: world.github(),
        engine,
        repoPolicy: async () => null,
        repoConfigured: () => true,
        dispatch: wrap(starter),
        now,
        log: () => {},
      };
    },
  };
}

/** Run a pass that is expected to crash: start it, let it reach the crash point, then kill the host. */
async function crashDuring(host: Host, deps: FollowUpPassDeps): Promise<void> {
  const atCrashPoint = new Promise<void>((r) => {
    reached = r;
  });
  const pass = pollFollowUps(host.data, deps);
  // The pass either reaches its crash point (and hangs there forever) or — a broken scenario — ends.
  const ended = await Promise.race([atCrashPoint.then(() => false), pass.then(() => true)]);
  reached = () => {};
  if (ended) throw new Error("the pass finished without reaching its crash point");
  await host.stop();
}

async function withWorld(fn: (world: World, boot: () => Promise<Host>) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-followups-crash-");
  const world = new World();
  const hosts: Host[] = [];
  try {
    await fn(world, async () => {
      const h = await bootHost(join(dir, "app.db"), world);
      hosts.push(h);
      return h;
    });
  } finally {
    for (const h of hosts) await h.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

async function seedMergedRun(data: DataLayer): Promise<void> {
  await data.table("pull_requests", "pr_key").insert({
    pr_key: "o/r#7",
    repo: "o/r",
    number: 7,
    url: "https://github.com/o/r/pull/7",
    status: "merged",
    merged_at: "2026-12-16T09:00:00Z",
    created_at: "t",
    updated_at: "2026-12-16T09:00:00Z",
  });
  await data.table("feature_runs", "feature_key").insert({
    feature_key: "o/r#1",
    repo: "o/r",
    issue_number: 1,
    issue_url: "https://github.com/o/r/issues/1",
    base_branch: "main",
    status: "merged",
    pr_key: "o/r#7",
    converge: 1,
    auto_merge: 0,
    created_at: "t",
    updated_at: "t",
  });
}

const statuses = (data: DataLayer) => Object.fromEntries(followUpsForPr(data, "o/r#7").map((r) => [r.issue_ref, r.status]));

test("#1413 a crash mid-harvest (rows partly saved, no ledger row) re-harvests without duplicating rows or review tasks", async () => {
  await withWorld(async (world, boot) => {
    const h1 = await boot();
    await seedMergedRun(h1.data);
    // #12 is saved, then the host dies while reading #13's state — before the harvest ledger row.
    world.crashAfter.issueState = 13;
    await crashDuring(h1, h1.deps(NOW));

    const h2 = await boot();
    assertEquals(statuses(h2.data), { "o/r#12": "review" });
    assertEquals(world.launches(FOLLOWUP_REVIEW_PROCESS_ID), []);
    const r = await pollFollowUps(h2.data, h2.deps(NOW));
    assertEquals([r.harvested, r.reviews], [1, 1]);
    assertEquals(statuses(h2.data), { "o/r#12": "review", "o/r#13": "review", "o/r#20": "review" });
    // Further passes after another restart are no-ops.
    await h2.stop();
    const h3 = await boot();
    const r3 = await pollFollowUps(h3.data, h3.deps(later(FOLLOWUP_REVIEW_RECONCILE_GRACE_MS * 2)));
    assertEquals([r3.harvested, r3.reviews], [0, 0]);
    assertEquals(followUpsForPr(h3.data, "o/r#7").length, 3);
    assertEquals(world.launches(FOLLOWUP_REVIEW_PROCESS_ID).length, 1);
  });
});

for (const [label, firstRecovery] of [
  ["inside", 1_000],
  ["beyond", FOLLOWUP_REVIEW_RECONCILE_GRACE_MS * 3],
] as const) {
  test(`#1413 a crash after the review task starts (key never recorded) adopts it when the first restart is ${label} the grace — one review task`, async () => {
    await withWorld(async (world, boot) => {
      const h1 = await boot();
      await seedMergedRun(h1.data);
      world.crashAfter.createInstance = FOLLOWUP_REVIEW_PROCESS_ID;
      await crashDuring(h1, h1.deps(NOW));
      assertEquals(world.launches(FOLLOWUP_REVIEW_PROCESS_ID).length, 1);

      // The FIRST recovery runs at this offset, so beyond-the-grace exercises unfinished-claim
      // reconciliation (the window where wrongly releasing the claim would re-launch).
      const h2 = await boot();
      assertEquals((await pollFollowUps(h2.data, h2.deps(later(firstRecovery)))).reviews, 0);
      await h2.stop();
      const h3 = await boot();
      assertEquals((await pollFollowUps(h3.data, h3.deps(later(firstRecovery + FOLLOWUP_REVIEW_RECONCILE_GRACE_MS * 3)))).reviews, 0);
      const [only] = world.launches(FOLLOWUP_REVIEW_PROCESS_ID);
      assertEquals(world.launches(FOLLOWUP_REVIEW_PROCESS_ID).length, 1);
      const ledger = h3.data.source().db.all<{ review_process_key: string | null }>("SELECT review_process_key FROM followup_harvests WHERE pr_key = 'o/r#7'");
      assertEquals(ledger.map((x) => x.review_process_key), [only ?? null]);
    });
  });
}

test("#1413 a crash after a follow-up run launches (before the row is stamped) never launches it twice", async () => {
  await withWorld(async (world, boot) => {
    const h1 = await boot();
    await seedMergedRun(h1.data);
    setFollowUpPolicy(h1.data, "o/r#1", "dispatch");
    // The real starter launches the run; the host dies before `dispatched` is recorded.
    let crashed = false;
    const crashAfterStart = (d: FollowUpDispatchDeps): FollowUpDispatchDeps => ({
      ...d,
      async start(...args) {
        await d.start(...args);
        if (!crashed) {
          crashed = true;
          return hang();
        }
      },
    });
    await crashDuring(h1, h1.deps(NOW, crashAfterStart));
    const launchedOnce = world.instances.filter((i) => i.processDefinitionId !== FOLLOWUP_REVIEW_PROCESS_ID).length;
    assertEquals(launchedOnce, 1);

    for (const at of [later(1_000), later(followUpBackoffMs(1) + 1), later(followUpBackoffMs(5) + 1)]) {
      const h = await boot();
      await pollFollowUps(h.data, h.deps(at));
      await h.stop();
    }
    const h = await boot();
    // Every follow-up dispatched exactly once; the crashed one was recovered, not restarted.
    assertEquals(statuses(h.data), { "o/r#12": "dispatched", "o/r#13": "dispatched", "o/r#20": "dispatched" });
    const runs = world.instances.filter((i) => i.processDefinitionId !== FOLLOWUP_REVIEW_PROCESS_ID);
    assertEquals(runs.length, 3);
    assertEquals(world.launches(FOLLOWUP_REVIEW_PROCESS_ID), []);
  });
});

test("#1413 a crash after the engine launches a follow-up run (response lost, row keyless) never launches it twice", async () => {
  await withWorld(async (world, boot) => {
    const h1 = await boot();
    await seedMergedRun(h1.data);
    setFollowUpPolicy(h1.data, "o/r#1", "dispatch");
    // The engine accepts the launch but the response never returns: `startFeature` never records the
    // process key. Each restart re-imports nothing, but process-local locks die with the host, so a
    // replay relies only on durable state.
    world.crashAfter.createInstance = FEATURE_PROCESS_ID;
    await crashDuring(h1, h1.deps(NOW));
    assertEquals(world.launches(FEATURE_PROCESS_ID).length, 1);

    for (const at of [later(1_000), later(followUpBackoffMs(1) + 1), later(followUpBackoffMs(5) + 1)]) {
      const h = await boot();
      await pollFollowUps(h.data, h.deps(at));
      await h.stop();
    }
    // Exactly one launch per follow-up issue.
    const perIssue = new Map<string, number>();
    for (const i of world.instances.filter((x) => x.processDefinitionId === FEATURE_PROCESS_ID)) {
      const k = JSON.stringify(i.variables["featureKey"] ?? i.variables["issueNumber"] ?? i.key);
      perIssue.set(k, (perIssue.get(k) ?? 0) + 1);
    }
    assertEquals([...perIssue.values()].every((n) => n === 1), true);
    assertEquals(world.launches(FEATURE_PROCESS_ID).length, 3);
  });
});

test("#1413 a landed launch not yet searchable on restart is NOT re-launched; it is adopted once visible", async () => {
  await withWorld(async (world, boot) => {
    const h1 = await boot();
    await seedMergedRun(h1.data);
    setFollowUpPolicy(h1.data, "o/r#1", "dispatch");
    world.crashAfter.createInstance = FEATURE_PROCESS_ID;
    await crashDuring(h1, h1.deps(NOW));
    assertEquals(world.launches(FEATURE_PROCESS_ID).length, 1);
    // A fast restart: the landed instance is not indexed yet — inside the grace it must not duplicate.
    world.varsHidden = true;
    for (const at of [later(1_000), later(followUpBackoffMs(1) + 1)]) {
      const h = await boot();
      await pollFollowUps(h.data, h.deps(at));
      await h.stop();
    }
    const featureKeys = () => world.instances.filter((i) => i.processDefinitionId === FEATURE_PROCESS_ID).map((i) => JSON.stringify(i.variables["featureKey"]));
    const first = featureKeys()[0];
    assertEquals(featureKeys().filter((k) => k === first).length, 1);
    // A later pass sees the instance and adopts it — still exactly one launch for that issue.
    world.varsHidden = false;
    for (const at of [later(followUpBackoffMs(5) + 1), later(followUpBackoffMs(8) + 1)]) {
      const h = await boot();
      await pollFollowUps(h.data, h.deps(at));
      await h.stop();
    }
    assertEquals(featureKeys().filter((k) => k === first).length, 1);
    const h = await boot();
    const row = await h.data.table<{ process_key: string | null }>("feature_runs", "feature_key").get(JSON.parse(first ?? "null"));
    assertEquals(row?.process_key, world.launches(FEATURE_PROCESS_ID)[0]);
  });
});

test("#1413 a recovered lost launch still adopts an explicit autoResolveEscalations opt-in (live-run branch)", async () => {
  await withWorld(async (world, boot) => {
    const h = await boot();
    const launchedAt = new Date().toISOString();
    await h.data.table("feature_runs", "feature_key").insert({
      feature_key: "o/r#30",
      repo: "o/r",
      issue_number: 30,
      issue_url: "https://github.com/o/r/issues/30",
      base_branch: "main",
      status: "running",
      process_key: null,
      launched_at: launchedAt,
      auto_resolve_escalations: 0,
      converge: 1,
      auto_merge: 0,
      created_at: "t",
      updated_at: "t",
    });
    world.instances.push({ key: "PI-LOST", processDefinitionId: FEATURE_PROCESS_ID, variables: { featureKey: "o/r#30", launchedAt } });
    const parsed = parseIssue("o/r#30");
    if (!parsed) throw new Error("unparseable");
    const res = await startFeature(h.data, world.engine() as never, parsed, "main", true, false, null, {}, false, true);
    assertEquals(res.outcome, "already-active");
    assertEquals(res.processKey, "PI-LOST");
    assertEquals(res.autoResolveEscalationsAdopted, true);
    const row = await h.data.table<{ process_key: string | null; auto_resolve_escalations: number }>("feature_runs", "feature_key").get("o/r#30");
    assertEquals(row?.process_key, "PI-LOST");
    assertEquals(row?.auto_resolve_escalations, 1);
    assertEquals(world.launches(FEATURE_PROCESS_ID), ["PI-LOST"]);
  });
});

test("#1413 a crash after GitHub closes a follow-up (before the checkpoint) never closes or comments twice", async () => {
  await withWorld(async (world, boot) => {
    const h1 = await boot();
    await seedMergedRun(h1.data);
    await pollFollowUps(h1.data, h1.deps(NOW));
    assertEquals(recordReviewDecisions(h1.data, "o/r#7", { dispatch: "", hold: "#12, #20", close: "#13" }, NOW).close, 1);
    world.crashAfter.closeIssue = true;
    await crashDuring(h1, h1.deps(NOW));
    assertEquals(world.closeWrites, [13]);

    for (const at of [later(1_000), later(followUpBackoffMs(3) + 1)]) {
      const h = await boot();
      await pollFollowUps(h.data, h.deps(at));
      await h.stop();
    }
    const h = await boot();
    assertEquals(world.closeWrites, [13]);
    // The lost close is seen as already closed: the row settles without a second write (the issue is
    // closed exactly once; it is never re-closed nor commented on by a replayed pass).
    assertEquals(world.commentWrites, []);
    assertEquals(statuses(h.data)["o/r#13"], "skipped");
  });
});

test("#1413 a crash after the close checkpoint (before the comment) retries only the comment, once", async () => {
  await withWorld(async (world, boot) => {
    const h1 = await boot();
    await seedMergedRun(h1.data);
    await pollFollowUps(h1.data, h1.deps(NOW));
    recordReviewDecisions(h1.data, "o/r#7", { dispatch: "", hold: "#12, #20", close: "#13" }, NOW);
    // The close lands and is checkpointed; the host dies while the comment write is in flight —
    // modelled as a comment that never reached GitHub (a hung request that is then abandoned).
    const github = world.github();
    const d1 = h1.deps(NOW);
    await crashDuring(h1, { ...d1, github: { ...github, commentIssue: () => hang() } });
    assertEquals(world.closeWrites, [13]);
    assertEquals(world.commentWrites, []);

    for (const at of [later(1_000), later(followUpBackoffMs(3) + 1)]) {
      const h = await boot();
      await pollFollowUps(h.data, h.deps(at));
      await h.stop();
    }
    const h = await boot();
    assertEquals(world.closeWrites, [13]);
    assertEquals(world.commentWrites, [13]);
    assertEquals(statuses(h.data)["o/r#13"], "closed");
  });
});

test("#1413 a crash after the comment lands (response lost) never comments twice", async () => {
  await withWorld(async (world, boot) => {
    const h1 = await boot();
    await seedMergedRun(h1.data);
    await pollFollowUps(h1.data, h1.deps(NOW));
    recordReviewDecisions(h1.data, "o/r#7", { dispatch: "", hold: "#12, #20", close: "#13" }, NOW);
    world.crashAfter.commentIssue = true;
    await crashDuring(h1, h1.deps(NOW));
    assertEquals(world.closeWrites, [13]);
    assertEquals(world.commentWrites, [13]);

    for (const at of [later(1_000), later(followUpBackoffMs(3) + 1)]) {
      const h = await boot();
      await pollFollowUps(h.data, h.deps(at));
      await h.stop();
    }
    const h = await boot();
    assertEquals(world.closeWrites, [13]);
    assertEquals(world.commentWrites, [13]);
    assertEquals(statuses(h.data)["o/r#13"], "closed");
  });
});
