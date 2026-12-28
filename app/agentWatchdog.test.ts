// Issue #891: the app-side watchdog that applies the agent budgets to every open agent job.
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import { memDataFor } from "../test/worldDb.ts";
import { recordAgentJobObservation } from "./agentActivationLedger.ts";
import { agentBudgetAlerts } from "./agentBudgetAlerts.ts";
import { agentJobProgress } from "./agentProgress.ts";
import { deliveryNodeSlaCheck } from "./agentSlaEscalation.ts";
import { CheckpointRepoUncertainError, readWipCheckpoint } from "./wipCheckpoint.ts";
import { BUDGET_CHECKED_TASKS, createAgentWatchdog, hasOwnBudgetCheck, OBSERVATION_GAP_MS } from "./agentWatchdog.ts";
import type { JobSearchItem } from "./mergeStage.ts";

const MIGRATIONS = readdirSync("db/migrations").filter((f) => f.endsWith(".sql")).sort();
const MIN = 60_000;
const T0 = Date.UTC(2026, 0, 1);
const iso = (minute: number) => new Date(T0 + minute * MIN).toISOString();

const REVIEW: JobSearchItem = {
  type: "senior:pr-review", jobKey: "J1", processInstanceKey: "P1", processDefinitionId: "convergence-loop",
  elementId: "review-round", elementInstanceKey: "E1", worker: "w1", state: "CREATED",
};

const noCheckpoint: typeof readWipCheckpoint = async () => null;

function world(vars: Record<string, unknown> = {}) {
  const { data } = memDataFor(MIGRATIONS);
  const created: Record<string, unknown>[] = [];
  const cancelled: string[] = [];
  const w = {
    data, created, cancelled, minute: 0, live: true,
    progressAt: null as string | null,
    repeatedCall: null as string | null,
    openCall: null as { name: string; startedAt: string } | null,
    /** Simulates an app restart: the in-memory tracker has forgotten the job. */
    trackerForgot: false,
    checkpoint: noCheckpoint,
    failCreate: false,
    jobs: [REVIEW] as JobSearchItem[],
    /** What a targeted engine read reports (the sweep may have skipped some of these). */
    engineJobs: [] as { jobKey: string; type: string; state: string; processInstanceKey: string; worker?: string }[],
    async sweep(minute: number) {
      w.minute = minute;
      for (const j of w.jobs) {
        await recordAgentJobObservation(data, {
          processInstanceKey: j.processInstanceKey ?? "", jobType: j.type ?? "", worker: j.worker ?? null, jobKey: j.jobKey ?? null, now: iso(minute),
        });
      }
      await watchdog(w.jobs);
    },
    async run(from: number, to: number) {
      for (let m = from; m <= to; m++) await w.sweep(m);
    },
  };
  const watchdog = createAgentWatchdog({
    data,
    engine: {
      createInstance: async (req) => {
        if (w.failCreate) throw new Error("engine down");
        created.push(req.variables ?? {});
        return { processInstanceKey: `ESC${created.length}` };
      },
      cancelInstance: async ({ processInstanceKey }) => void cancelled.push(String(processInstanceKey)),
      searchVariables: async (f) =>
        f?.name !== undefined && f.name in vars
          ? [{ name: f.name, value: JSON.stringify(vars[f.name]), scopeKey: "P1", processInstanceKey: "P1", isTruncated: false }]
          : [],
      searchJobs: async (f) =>
        w.engineJobs.filter((j) => (!f?.type || j.type === f.type) && (!f?.processInstanceKey || j.processInstanceKey === f.processInstanceKey) && (!f?.state || j.state === f.state)),
    },
    tracker: {
      get: () => (w.progressAt === null || w.trackerForgot ? undefined : { instance: "i1", progressAt: w.progressAt, repeatCount: w.repeatedCall ? 40 : 0, repeatedCall: w.repeatedCall, openCall: w.openCall }),
      retain: () => {},
    },
    isInstanceLive: () => w.live,
    token: "",
    escalationSlaTimeout: "PT24H",
    log: () => {},
    now: () => T0 + w.minute * MIN,
    readCheckpoint: (...args) => w.checkpoint(...args),
  });
  return w;
}

test("#891 a claimed job without progress escalates once as no progress, although its lease is held", async () => {
  const w = world();
  w.progressAt = iso(0);
  await w.run(0, 29);
  assertEquals(w.created.length, 0);
  await w.run(30, 40);
  assertEquals(w.created.length, 1);
  const q = String(w.created[0].question);
  assertStringIncludes(q, "No progress");
  assertStringIncludes(q, "w1");
  assertStringIncludes(q, iso(0));
  assertStringIncludes(q, "has NOT been cancelled");
});

test("#891 a looping agent escalates with the repeated call", async () => {
  const w = world();
  w.progressAt = iso(0);
  w.repeatedCall = "bash";
  await w.run(0, 30);
  assertStringIncludes(String(w.created[0]?.question), "looping");
  assertStringIncludes(String(w.created[0]?.question), "`bash`");
});

test("#891 a steadily progressing job is untouched until its ceiling (PT2H by default)", async () => {
  const w = world();
  for (let m = 0; m <= 120; m++) {
    w.progressAt = iso(m);
    if (m === 120) assertEquals(w.created.length, 0);
    await w.sweep(m);
  }
  assertEquals(w.created.length, 1);
  assertStringIncludes(String(w.created[0].question), "Ceiling reached");
});

test("#891 an explicit run limit is the ceiling", async () => {
  const w = world({ agentSlaSource: "explicit", agentSlaTimeout: "PT4H" });
  for (let m = 0; m <= 239; m++) {
    w.progressAt = iso(m);
    await w.sweep(m);
  }
  assertEquals(w.created.length, 0);
  await w.sweep(240);
  assertStringIncludes(String(w.created[0]?.question), "PT4H");
});

test("#891 a WIP checkpoint is progress, and an unreadable one defers the verdict", async () => {
  const w = world();
  w.progressAt = iso(0);
  w.checkpoint = async () => ({ ref: "refs/nano/wip/E1", sha: "a".repeat(40), committedAt: iso(20) });
  await w.run(0, 49);
  assertEquals(w.created.length, 0);
  w.checkpoint = async () => { throw new Error("rate limited"); };
  await w.run(50, 52);
  assertEquals(w.created.length, 0);
  w.checkpoint = async () => ({ ref: "refs/nano/wip/E1", sha: "a".repeat(40), committedAt: iso(20) });
  await w.sweep(53);
  assertStringIncludes(String(w.created[0]?.question), "refs/nano/wip/E1");
  assertEquals((await agentBudgetAlerts(w.data).get("J1:progress"))?.checkpoint_ref, "refs/nano/wip/E1");
});

test("#891 an uncertain checkout repository is an unknown checkpoint: no no-progress verdict, and the ceiling says so", async () => {
  const w = world();
  w.progressAt = iso(0);
  w.checkpoint = async () => { throw new CheckpointRepoUncertainError("the checkout (f/r) differs from the run's repository (o/r)"); };
  await w.run(0, 119);
  assertEquals(w.created.length, 0);
  await w.sweep(121);
  assertEquals(w.created.length, 1);
  assertStringIncludes(String(w.created[0].question), "Ceiling reached");
  assertStringIncludes(String(w.created[0].question), "could not be checked");
});

test("#891 a job row without elementInstanceKey is an unknown checkpoint: no no-progress verdict, and the ceiling says so", async () => {
  const w = world({ repo: "o/r" });
  w.jobs = [{ ...REVIEW, elementInstanceKey: undefined }];
  w.progressAt = iso(0);
  w.checkpoint = readWipCheckpoint;
  await w.run(0, 119);
  assertEquals(w.created.length, 0);
  await w.sweep(120);
  assertEquals(w.created.length, 1);
  assertStringIncludes(String(w.created[0].question), "Ceiling reached");
  assertStringIncludes(String(w.created[0].question), "could not be checked");
});

test("#891 the escalation is withdrawn when the job progresses again", async () => {
  const w = world();
  w.progressAt = iso(0);
  await w.run(0, 31);
  w.progressAt = iso(32);
  await w.sweep(32);
  assertEquals(w.cancelled, ["ESC1"]);
  assert((await agentBudgetAlerts(w.data).get("J1:progress"))?.resolved_at);
});

test("#891 a disconnected worker or an unwatched gap is not a stall", async () => {
  const w = world();
  w.progressAt = iso(0);
  await w.run(0, 10);
  w.live = false;
  await w.run(11, 60);
  assertEquals(w.created.length, 0);
  w.live = true;
  await w.run(61, 89);
  assertEquals(w.created.length, 0, "the count restarts at the reconnect");
  const gap = 89 + OBSERVATION_GAP_MS / MIN + 1;
  await w.run(gap, gap + 24); // still under the 2h ceiling
  assertEquals(w.created.length, 0, "the count restarts after the gap");
});

test("#891 unclaimed jobs raise ONE capacity escalation per type, cancel nothing, and it is withdrawn on claim", async () => {
  const w = world();
  w.jobs = [{ ...REVIEW, worker: "" }, { ...REVIEW, jobKey: "J2", processInstanceKey: "P2", worker: "" }];
  await w.run(0, 59);
  assertEquals(w.created.length, 0);
  await w.run(60, 70);
  assertEquals(w.created.length, 1);
  const q = String(w.created[0].question);
  assertStringIncludes(q, "2 jobs of type senior:pr-review");
  assertStringIncludes(q, "capacity problem");
  assertEquals(w.cancelled, []);
  w.jobs = w.jobs.map((j) => ({ ...j, worker: "w9" }));
  await w.sweep(71);
  assertEquals(w.cancelled, ["ESC1"]);
});

test("#2069 the capacity escalation says the serving workers are busy on other job types", async () => {
  const w = world();
  // Both workers once served fix-ci; one is long gone, the other now runs a review.
  for (const [worker, key] of [["w1", "OLD1"], ["gone", "OLD2"]]) {
    await recordAgentJobObservation(w.data, { processInstanceKey: key, jobType: "senior:fix-ci", worker, jobKey: key, now: iso(-600) });
  }
  w.jobs = [REVIEW, { ...REVIEW, type: "senior:fix-ci", jobKey: "J2", processInstanceKey: "P2", worker: "" }];
  await w.run(0, 60);
  const q = w.created.map((c) => String(c.question)).find((t) => t.includes("Queue limit reached")) ?? "";
  assertStringIncludes(q, "at least 1 recently active worker serves it; it is busy with other jobs (senior:pr-review 1)");
});

test("#891 an alert is not withdrawn while a job the sweep skipped still backs it", async () => {
  const w = world();
  const queued = { ...REVIEW, worker: "" };
  w.jobs = [queued];
  await w.run(0, 61);
  assertEquals(w.created.length, 1);
  // Offset paging skipped the still-queued job: the capacity alert stays.
  w.jobs = [];
  w.engineJobs = [{ jobKey: "J1", type: queued.type ?? "", state: "CREATED", processInstanceKey: "P1" }];
  await w.sweep(62);
  assertEquals(w.cancelled, []);
  w.engineJobs = [];
  await w.sweep(63);
  assertEquals(w.cancelled, ["ESC1"]);

  const c = world();
  c.progressAt = iso(0);
  await c.run(0, 31);
  assertEquals(c.created.length, 1);
  c.jobs = [];
  c.engineJobs = [{ jobKey: "J1", type: REVIEW.type ?? "", state: "CREATED", processInstanceKey: "P1", worker: "w1" }];
  await c.sweep(32);
  assertEquals(c.cancelled, [], "a skipped claimed job keeps its alert");
  c.engineJobs = [];
  await c.sweep(33);
  assertEquals(c.cancelled, ["ESC1"]);
});

test("#891 a full page of engine jobs is inconclusive: the alert is not withdrawn", async () => {
  const w = world();
  w.jobs = [{ ...REVIEW, worker: "" }];
  await w.run(0, 61);
  assertEquals(w.created.length, 1);
  // The sweep skipped the queued job and the one-page confirmation is filled by leased jobs.
  w.jobs = [];
  w.engineJobs = Array.from({ length: 100 }, (_, i) => ({ jobKey: `L${i}`, type: REVIEW.type ?? "", state: "CREATED", processInstanceKey: `PL${i}`, worker: "w1" }));
  await w.sweep(62);
  assertEquals(w.cancelled, [], "a full page may hide the queued job");
});

test("#891 an escalation that could not be created is retried by the next sweep", async () => {
  const w = world();
  w.progressAt = iso(0);
  await w.run(0, 29);
  w.failCreate = true;
  await w.sweep(30);
  assertEquals(w.created.length, 0);
  w.failCreate = false;
  await w.sweep(31);
  assertEquals(w.created.length, 1);
});

test("#891 a task with its own check is not escalated twice, and its check reads the watchdog's progress", async () => {
  const w = world();
  w.jobs = [{ ...REVIEW, type: "senior:feature", processDefinitionId: "implement-cell", elementId: "implement-task" }];
  w.progressAt = iso(0);
  await w.run(0, 31);
  assertEquals(w.created.length, 0);
  const check = (minute: number) =>
    deliveryNodeSlaCheck(w.data, {
      processInstanceKey: "P1", currentJobKey: "J1", activationJobType: "senior:feature", jobType: "senior:feature",
      sla: "PT6H", currentWorker: "w1", now: iso(minute),
      checkpoint: async (key) => ({ ref: `refs/nano/wip/${key}`, sha: "b".repeat(40), committedAt: null }),
    });
  const stalled = await check(31);
  assertEquals([stalled.expired, stalled.limit, stalled.checkpointRef], [true, "progress", "refs/nano/wip/E1"]);
  assertStringIncludes(stalled.reason, "No progress");
  w.progressAt = iso(32);
  await w.sweep(32);
  assertEquals((await check(33)).expired, false);
  // A dead watchdog proves nothing: only the ceiling is left.
  assertEquals((await check(300)).expired, false);
  assertEquals((await check(360)).limit, "ceiling");
});

test("#891 a ceiling verdict without a progress row reports the checkpoint as unknown, not absent", async () => {
  const { data } = memDataFor(MIGRATIONS);
  await recordAgentJobObservation(data, { processInstanceKey: "P1", jobType: "senior:feature", worker: "w1", jobKey: "J1", now: iso(0) });
  const v = await deliveryNodeSlaCheck(data, {
    processInstanceKey: "P1", currentJobKey: "J1", activationJobType: "senior:feature", jobType: "senior:feature",
    sla: "PT6H", currentWorker: "w1", now: iso(361),
    checkpoint: async (key) => ({ ref: `refs/nano/wip/${key}`, sha: "b".repeat(40), committedAt: null }),
  });
  assertEquals([v.expired, v.limit], [true, "ceiling"]);
  assertStringIncludes(v.reason, "could not be checked");
});

test("#891 the in-process check never expires a provably queued job, even in starved mode", async () => {
  const w = world();
  w.jobs = [{ ...REVIEW, worker: "" }];
  await w.sweep(0);
  const check = (currentWorker?: null) =>
    deliveryNodeSlaCheck(w.data, {
      processInstanceKey: "P1", currentJobKey: "J1", activationJobType: "senior:pr-review", jobType: "senior:pr-review",
      sla: "PT2H", starved: true, now: iso(600), ...(currentWorker === null ? { currentWorker } : {}),
    });
  assertEquals((await check(null)).expired, false);
  assertEquals((await check()).expired, true, "an unprovable activation still fails closed");
});

test("#891 an engine-unleased job is queued even when the ledger still holds an earlier activation", async () => {
  const w = world();
  // Activated by w1, then its lease timed out: the ledger keeps the old activation.
  await w.sweep(0);
  w.jobs = [{ ...REVIEW, worker: "" }];
  const check = (currentWorker?: null, currentJobKey: string | null = "J1") =>
    deliveryNodeSlaCheck(w.data, {
      processInstanceKey: "P1", currentJobKey, activationJobType: "senior:pr-review", jobType: "senior:pr-review",
      sla: "PT2H", starved: true, now: iso(600), ...(currentWorker === null ? { currentWorker } : {}),
    });
  assertEquals((await check(null)).expired, false, "a stale activation never expires unclaimed work");
  assertEquals((await check(null, "J-other")).expired, false, "nor does a missing ledger row");
});

test("#891 an alert saved but never delivered (a crash before the create) is delivered by the next sweep", async () => {
  const w = world();
  w.progressAt = iso(0);
  await w.run(0, 29);
  await agentBudgetAlerts(w.data).insert({
    id: "J1:progress", limit_kind: "progress", job_type: "senior:pr-review", job_key: "J1", process_instance_key: "P1",
    question: "q", escalation_instance_key: null, raised_at: iso(29), resolved_at: null, checkpoint_ref: null,
  });
  await w.sweep(30);
  assertEquals(w.created.length, 1);
  assertEquals((await agentBudgetAlerts(w.data).get("J1:progress"))?.escalation_instance_key, "ESC1");
  await w.sweep(31);
  assertEquals(w.created.length, 1, "a delivered alert is not raised again");
});

test("#891 rows of closed jobs are removed after a day", async () => {
  const w = world();
  await w.sweep(0);
  w.jobs = [];
  await w.sweep(1);
  assert(await agentJobProgress(w.data).get("J1"));
  await w.sweep(24 * 60 + 2);
  assertEquals(await agentJobProgress(w.data).get("J1"), undefined);
});

test("#891 every agent task is covered: the self-checked list matches the models", () => {
  const checked = new Set<string>();
  for (const file of readdirSync("resources/processes").filter((f) => f.endsWith(".bpmn"))) {
    const xml = readFileSync(`resources/processes/${file}`, "utf8");
    const id = /<bpmn:process id="([^"]+)"/.exec(xml)?.[1];
    for (const m of xml.matchAll(/target="watchedElement"/g)) {
      const line = xml.slice(xml.lastIndexOf("<", m.index), m.index);
      checked.add(`${id}:${/&#34;([^&]+)&#34;/.exec(line)?.[1]}`);
    }
  }
  assertEquals([...checked].sort(), [...BUDGET_CHECKED_TASKS].sort());
  assertEquals(hasOwnBudgetCheck({ processDefinitionId: "delivery-graph-abc", elementId: "n0_task" }), true);
  assertEquals(hasOwnBudgetCheck({ processDefinitionId: "plan-fanout", elementId: "plan" }), false);
});

test("#891 a long silent tool call is not a stall until PT2H from its start, and the escalation names it", async () => {
  const w = world({ agentSlaSource: "explicit", agentSlaTimeout: "PT6H" });
  w.progressAt = iso(0);
  w.openCall = { name: "npm test", startedAt: iso(0) };
  await w.run(0, 45);
  assertEquals(w.created.length, 0); // open for 45 minutes: not expired
  await w.run(46, 119);
  assertEquals(w.created.length, 0);
  await w.run(120, 121);
  assertEquals(w.created.length, 1); // open past PT2H: expired
  const q = String(w.created[0].question);
  assertStringIncludes(q, "No progress");
  assertStringIncludes(q, "`npm test`");
  assertStringIncludes(q, "running for ~2h");
});

test("#891 a job silent for PT30M with no open call is still a stall", async () => {
  const w = world();
  w.progressAt = iso(0);
  await w.run(0, 30);
  assertEquals(w.created.length, 1);
});

test("#891 the open call survives a tracker restart, in both enforcers", async () => {
  const w = world();
  w.jobs = [{ ...REVIEW, type: "senior:feature", processDefinitionId: "implement-cell", elementId: "implement-task" }];
  w.progressAt = iso(0);
  w.openCall = { name: "cargo build", startedAt: iso(0) };
  await w.run(0, 5);
  w.trackerForgot = true;
  await w.run(6, 45);
  assertEquals(w.created.length, 0);
  const check = (minute: number) =>
    deliveryNodeSlaCheck(w.data, {
      processInstanceKey: "P1", currentJobKey: "J1", activationJobType: "senior:feature", jobType: "senior:feature",
      sla: "PT6H", currentWorker: "w1", now: iso(minute),
      checkpoint: async () => null,
    });
  assertEquals((await check(45)).expired, false);
  await w.run(46, 120);
  const late = await check(120);
  assertEquals([late.expired, late.limit], [true, "progress"]);
  assertStringIncludes(late.reason, "`cargo build`");
});
