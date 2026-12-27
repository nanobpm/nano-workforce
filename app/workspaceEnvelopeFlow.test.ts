// Engine-level proof for issue #1548 (WASM testkit). Two guards:
//   1. The per-round repository envelope `pr.capture-head` rebuilds actually REACHES the next
//      `senior:pr-review` job. Under Zeebe output-mapping scope (issue #1045) a task with ANY
//      `<zeebe:output>` keeps its unmapped results local — so the dotted `io.nanobpm.agentTask.*`
//      keys capture-head returned were silently dropped and a long-lived loop kept its stale seed.
//   2. A "no provisioned workspace" round is retried WITHOUT a round record, and a streak escalates
//      through `pr.persist-escalation` as an infrastructure fault.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { agentTaskVarsFromJson } from "./repoEnvelope.ts";

const MODEL = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");
type Vars = Record<string, unknown>;
type Responder = (job: { variables: Vars }) => Vars;

const STALE_SEED = { repository: { provider: "github", url: "https://github.com/o/r.git", ref: "feat/x", singleBranch: true, filter: "blob:none" } };
const FRESH_ENVELOPE = {
  repository: { ...STALE_SEED.repository, cloneTimeoutMs: 600000, baseRef: "main", sha: "" },
  branch: { create: "feat/x" },
};
const FRESH = {
  "io.nanobpm.agentTask": { repository: { ...STALE_SEED.repository, cloneTimeoutMs: 600000, baseRef: "main" }, branch: { create: "feat/x" } },
  "io.nanobpm.agentTask.repository.cloneTimeoutMs": "600000",
  "io.nanobpm.agentTask.repository.baseRef": "main",
  "io.nanobpm.agentTask.repository.sha": "",
};

const VARS: Vars = {
  prKey: "o/r#1", repo: "o/r", prNumber: 1, prUrl: "https://example.test/pr/1", round: 1, maxRounds: 20,
  reviewWaitTimeout: "PT30M", ackRetryRound: 0, ackRetryMax: 2, abandonUrl: "https://hooks.test/abandon?token=seed",
  abandonBrief: "", status: null, question: null, summary: null, answer: null, scopePending: false, scopeAnswer: null,
  convergeBlocked: null, convergeBlockReason: null, convergeAckOnly: null, reviewStale: null, roundEntryHead: null,
  huskRetries: 0, progressed: true, escalated: null, humanApproval: false, convergeOnly: false,
  "io.nanobpm.agentTask": STALE_SEED,
};

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function boot(responses: Record<string, Responder>) {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "convergence-loop.bpmn", content: MODEL, contentType: "text/xml" }]);
  const defaults: Record<string, Responder> = {
    // The real capture-head returns the dotted keys (task-local under its output mappings) AND the mapped
    // `roundAgentTask` JSON; the real liveness-check re-publishes the latter via agentTaskVarsFromJson.
    "pr.issue-claim": () => ({ claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false }),
    "pr.capture-head": () => ({ roundEntryHead: "sha-entry", ...FRESH, roundAgentTask: JSON.stringify(FRESH_ENVELOPE) }),
    "pr.liveness-check": (job) => ({ prGone: "", ...agentTaskVarsFromJson(job.variables.roundAgentTask) }),
    "pr.persist-round": () => ({}),
    "pr.progress-check": () => ({ progressed: true }),
    "pr.converge-gate": () => ({ convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false }),
    "senior:adversarial-review": () => ({ adversarialFindings: "", adversarialSummary: "clean" }),
    "senior:scope-classify": () => ({ scopeBlocked: false, scopeBlockReason: "" }),
    "pr.scope-rulings": () => ({}),
    "pr.scope-rulings-check": () => ({}),
    "pr.finalize": () => ({}),
    "lock.acquire": () => ({ lockGranted: true }),
    "lock.release": () => ({}),
    "pr.persist-escalation": () => ({ escalated: true }),
    "pr.answer-escalation": () => ({}),
    "pr.workspace-fault": () => ({ workspaceFaultCount: 1, workspaceFaultHosts: "h", workspaceFaultEscalate: false }),
  };
  const all = { ...defaults, ...responses };
  for (const [type, r] of Object.entries(all)) {
    await engine.registerWorker(type, (job) => r(job as { variables: Vars }));
  }
  await engine.createInstance({ processDefinitionId: "convergence-loop", awaitCompletion: false, variables: VARS });
  return engine;
}

test("the envelope capture-head rebuilds reaches the review-round job, replacing a stale seed (#1548)", async () => {
  const seen: Vars[] = [];
  const engine = await boot({
    "senior:pr-review": (job) => {
      seen.push(job.variables);
      return { status: "converged", summary: "ok" };
    },
  });
  assert.equal((await engine.searchIncidents()).length, 0);
  assert.ok(seen.length >= 1, "the review round ran");
  const v = seen[0] ?? {};
  assert.equal(v["io.nanobpm.agentTask.repository.cloneTimeoutMs"], "600000");
  assert.equal(v["io.nanobpm.agentTask.repository.baseRef"], "main");
  const whole = v["io.nanobpm.agentTask"] as { repository?: Vars } | undefined;
  assert.equal(whole?.repository?.cloneTimeoutMs, 600000, "the stale whole-object seed is replaced");
});

test("no-workspace rounds are retried uncounted, then escalate as infrastructure (#1548)", async () => {
  let reviews = 0;
  let faults = 0;
  const persistRounds: Vars[] = [];
  const escalations: Vars[] = [];
  const engine = await boot({
    "senior:pr-review": () => {
      reviews++;
      return { status: "blocked", summary: "no provisioned workspace: AGENT_WORKSPACE unset", question: "Please restore the workspace?" };
    },
    "pr.workspace-fault": (job) => {
      faults++;
      const n = (typeof job.variables.workspaceFaultCount === "number" ? job.variables.workspaceFaultCount : 0) + 1;
      return n < 2
        ? { workspaceFaultCount: n, workspaceFaultHosts: "h", workspaceFaultEscalate: false }
        : { workspaceFaultCount: 0, workspaceFaultHosts: "", workspaceFaultEscalate: true, status: "blocked", question: "Infrastructure: workspace not provisioned." };
    },
    "pr.persist-round": (job) => {
      persistRounds.push(job.variables);
      return {};
    },
    "pr.persist-escalation": (job) => {
      escalations.push(job.variables);
      return { escalated: true, workspaceFaultEscalate: false };
    },
  });
  assert.equal((await engine.searchIncidents()).length, 0);
  assert.equal(faults, 2, "both no-workspace rounds were classified as infrastructure faults");
  assert.equal(reviews, 2, "the first fault retried the round");
  assert.equal(persistRounds.length, 0, "no review round was recorded");
  assert.equal(escalations.length, 1, "one escalation");
  assert.equal(escalations[0]?.workspaceFaultEscalate, true);
  assert.match(String(escalations[0]?.question), /^Infrastructure: workspace not provisioned/);
});

test("model: capture-head maps roundAgentTask out; no liveness-check task declares output mappings (#1548)", () => {
  const flat = MODEL.replace(/\n\s*/g, " ");
  const el = (id: string) => flat.match(new RegExp(`<bpmn:serviceTask\\b[^>]*\\bid="${id}".*?</bpmn:serviceTask>`))?.[0] ?? "";
  assert.match(el("capture-head"), /target="roundAgentTask"/);
  for (const m of flat.matchAll(/<bpmn:serviceTask\b[^>]*\bid="([^"]+)".*?<\/bpmn:serviceTask>/g)) {
    if (m[0].includes('type="pr.liveness-check"')) assert.ok(!m[0].includes("<zeebe:output"), `${m[1]} must not map outputs`);
  }
});

test("each no-workspace round is attributed to the host the harness reported for THAT round (#1548)", async () => {
  const hosts = ["host-a", "host-b"];
  const seenAgents: unknown[] = [];
  let reviews = 0;
  const engine = await boot({
    "senior:pr-review": () => {
      const agent = hosts[reviews++];
      return { status: "blocked", summary: "no provisioned workspace: AGENT_WORKSPACE unset", question: "q", ...(agent ? { agent } : {}) };
    },
    "pr.workspace-fault": (job) => {
      seenAgents.push(job.variables.agent);
      const n = (typeof job.variables.workspaceFaultCount === "number" ? job.variables.workspaceFaultCount : 0) + 1;
      return n < 2
        ? { workspaceFaultCount: n, workspaceFaultHosts: "h", workspaceFaultEscalate: false }
        : { workspaceFaultCount: 0, workspaceFaultHosts: "", workspaceFaultEscalate: true, status: "blocked", question: "Infrastructure" };
    },
  });
  assert.equal((await engine.searchIncidents()).length, 0);
  assert.deepEqual(seenAgents, ["host-a", "host-b"]);
});

test("model: every escalation task that maps outputs also maps the workspace-fault streak resets out (#1548)", () => {
  const flat = MODEL.replace(/\n\s*/g, " ");
  const re = /<bpmn:serviceTask\b[^>]*\bid="([^"]+)".*?<\/bpmn:serviceTask>/g;
  let checked = 0;
  for (const m of flat.matchAll(re)) {
    if (!m[0].includes('type="pr.persist-escalation"') || !m[0].includes("<zeebe:output")) continue;
    checked++;
    for (const k of ["workspaceFaultEscalate", "workspaceFaultCount", "workspaceFaultHosts", "workspaceFaultCloneError"]) {
      assert.match(m[0], new RegExp(`<zeebe:output [^>]*target="${k}"`), `${m[1]} must map ${k} out`);
    }
  }
  assert.ok(checked >= 2);
  const rr = flat.match(/<bpmn:serviceTask\b[^>]*\bid="review-round".*?<\/bpmn:serviceTask>/)?.[0] ?? "";
  assert.match(rr, /<zeebe:input source="=null" target="agent"/, "review-round clears agent at entry");
  assert.match(rr, /<zeebe:output source="=agent" target="agent"/, "review-round maps agent out");
});
