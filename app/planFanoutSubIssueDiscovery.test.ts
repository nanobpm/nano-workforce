// Issue #1954: plan-fanout runs the deterministic `pr.discover-sub-issues` pre-plan task between
// ensure-base-branch and the planner, and `senior:plan` RECEIVES its adopted tasks as the modelled
// `adoptedTasks` variable plus the `subIssueBrief` on its `appendPrompt`.
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});
const model = (name: string) => ({ name: `${name}.bpmn`, content: readFileSync(`resources/processes/${name}.bpmn`, "utf8"), contentType: "text/xml" });
const vars = (job: unknown): Record<string, unknown> => (job as { variables: Record<string, unknown> }).variables;

test("the planner receives the discovered adopted tasks and the sub-issue brief", async () => {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([model("plan-fanout"), model("issue-claim-gate")]);
  const order: string[] = [];
  const adopted = [{ id: "issue-2", title: "A", prompt: "Implement o/r#2", dependsOn: [] }];
  await engine.registerWorker("pr.issue-claim", () => ({ claimOutcome: "claimed", claimHolders: "", issueClaimedByUs: true, claimTakeover: false }));
  await engine.registerWorker("lock.acquire", () => ({ lockGranted: true }));
  await engine.registerWorker("pr.ensure-base-branch", () => (order.push("ensure"), { baseBranchResult: "exists" }));
  const discovered: Record<string, unknown>[] = [];
  await engine.registerWorker("pr.discover-sub-issues", (job) => {
    order.push("discover");
    discovered.push(vars(job));
    return { adoptedTasks: adopted, subIssueCount: 1, subIssueBrief: "\n\nSUB-ISSUE BRIEF" };
  });
  const planned: Record<string, unknown>[] = [];
  let resolvePlanned: () => void = () => {};
  const plannedP = new Promise<void>((r) => {
    resolvePlanned = r;
  });
  await engine.registerWorker("senior:plan", (job) => {
    order.push("plan");
    planned.push(vars(job));
    resolvePlanned();
    return { tasks: [], note: "" };
  });
  // An empty plan parks on the empty-plan user task, so the instance stays live and idle.
  await engine.registerWorker("pr.record-plan", () => ({ taskCount: 0 }));
  await engine.createInstance({
    processDefinitionId: "plan-fanout",
    awaitCompletion: false,
    variables: {
      planKey: "o/r#1",
      repo: "o/r",
      issue: "o/r#1",
      issueNumber: 1,
      issueUrl: "https://github.com/o/r/issues/1",
      escalationSlaTimeout: "PT1H",
      agentSlaTimeout: "PT1H",
      capsWaitTimeout: "PT1H",
      lockDrainTimeout: "PT1H",
      baseBranch: "main",
      readinessProbes: null,
      planFindings: null,
    },
  });
  await Promise.race([plannedP, new Promise((_, rej) => setTimeout(() => rej(new Error("planner never ran")), 20000))]);
  assertEquals(order, ["ensure", "discover", "plan"]);
  assertEquals(discovered[0].repo, "o/r");
  assertEquals(discovered[0].issueNumber, 1);
  assertEquals(planned[0].adoptedTasks, adopted);
  assertEquals(planned[0].subIssueCount, 1);
  assert(typeof planned[0].appendPrompt === "string");
  assertStringIncludes(String(planned[0].appendPrompt), "SUB-ISSUE BRIEF");
});

test("a plan revision re-runs sub-issue discovery before the next plan attempt", async () => {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([model("plan-fanout"), model("issue-claim-gate")]);
  const order: string[] = [];
  let discoveries = 0;
  await engine.registerWorker("pr.issue-claim", () => ({ claimOutcome: "claimed", claimHolders: "", issueClaimedByUs: true, claimTakeover: false }));
  await engine.registerWorker("lock.acquire", () => ({ lockGranted: true }));
  await engine.registerWorker("pr.ensure-base-branch", () => (order.push("ensure"), { baseBranchResult: "exists" }));
  await engine.registerWorker("pr.discover-sub-issues", () => {
    order.push("discover");
    discoveries += 1;
    return { adoptedTasks: [], subIssueCount: 0, subIssueBrief: `\n\nBRIEF-${discoveries}` };
  });
  const planned: Record<string, unknown>[] = [];
  let resolveSecond: () => void = () => {};
  const secondP = new Promise<void>((r) => {
    resolveSecond = r;
  });
  await engine.registerWorker("senior:plan", (job) => {
    order.push("plan");
    planned.push(vars(job));
    if (planned.length === 2) resolveSecond();
    return { tasks: [], note: "" };
  });
  // The first plan has a task and goes to review, which rejects it (the revise path); the second
  // plan is empty and parks on the empty-plan user task, keeping the instance live and idle.
  let recorded = 0;
  await engine.registerWorker("pr.record-plan", () => ({ taskCount: ++recorded === 1 ? 1 : 0 }));
  await engine.registerWorker("senior:plan-review", () => ({ verdict: "revise" }));
  await engine.registerWorker("pr.record-plan-review", () => ({ planApproved: false, planEscalated: false, planFindings: "fix it" }));
  await engine.createInstance({
    processDefinitionId: "plan-fanout",
    awaitCompletion: false,
    variables: {
      planKey: "o/r#1",
      repo: "o/r",
      issue: "o/r#1",
      issueNumber: 1,
      issueUrl: "https://github.com/o/r/issues/1",
      escalationSlaTimeout: "PT1H",
      agentSlaTimeout: "PT1H",
      capsWaitTimeout: "PT1H",
      lockDrainTimeout: "PT1H",
      baseBranch: "main",
      readinessProbes: null,
      planFindings: null,
    },
  });
  await Promise.race([secondP, new Promise((_, rej) => setTimeout(() => rej(new Error("second plan never ran")), 20000))]);
  assertEquals(order, ["ensure", "discover", "plan", "discover", "plan"]);
  assertStringIncludes(String(planned[1].appendPrompt), "BRIEF-2");
});

test("#2086 a plan the validator rejects goes back to the planner with its findings, then escalates to a human", async () => {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([model("plan-fanout"), model("issue-claim-gate")]);
  const order: string[] = [];
  let discoveries = 0;
  await engine.registerWorker("pr.issue-claim", () => ({ claimOutcome: "claimed", claimHolders: "", issueClaimedByUs: true, claimTakeover: false }));
  await engine.registerWorker("lock.acquire", () => ({ lockGranted: true }));
  await engine.registerWorker("pr.ensure-base-branch", () => (order.push("ensure"), { baseBranchResult: "exists" }));
  await engine.registerWorker("pr.discover-sub-issues", () => {
    order.push("discover");
    discoveries += 1;
    return { adoptedTasks: [], subIssueCount: 0, subIssueBrief: `\n\nBRIEF-${discoveries}` };
  });
  const planned: Record<string, unknown>[] = [];
  await engine.registerWorker("senior:plan", (job) => {
    order.push("plan");
    planned.push(vars(job));
    return { tasks: [{ id: "a", prompt: "p" }], note: "" };
  });
  const recorded: Record<string, unknown>[] = [];
  await engine.registerWorker("pr.record-plan", (job) => {
    recorded.push(vars(job));
    const planEscalated = recorded.length === 2;
    return { taskCount: 1, planRejected: true, planApproved: false, planEscalated, planFindings: 'matched "closes it"' };
  });
  await engine.registerWorker("senior:plan-review", () => (order.push("review"), { approved: true }));
  await engine.createInstance({
    processDefinitionId: "plan-fanout",
    awaitCompletion: false,
    variables: {
      planKey: "o/r#1",
      repo: "o/r",
      issue: "o/r#1",
      issueNumber: 1,
      issueUrl: "https://github.com/o/r/issues/1",
      escalationSlaTimeout: "PT1H",
      agentSlaTimeout: "PT1H",
      capsWaitTimeout: "PT1H",
      lockDrainTimeout: "PT1H",
      baseBranch: "main",
      readinessProbes: null,
      planFindings: null,
    },
  });
  const deadline = Date.now() + 20000;
  let parked = false;
  while (!parked && Date.now() < deadline) {
    parked = (await engine.openUserTasks({})).some((t) => t.elementId === "plan-review-decision");
    if (!parked) await new Promise((r) => setTimeout(r, 20));
  }
  assert(parked, "the exhausted budget parks on the human decision");
  assertEquals(order, ["ensure", "discover", "plan", "discover", "plan"], "a rejected plan never reaches the reviewer");
  assertStringIncludes(String(planned[1].appendPrompt), 'matched "closes it"');
  assertEquals(recorded.map((v) => v.planRejectionRouted), [true, true], "the model tells the worker it routes rejections");
});
