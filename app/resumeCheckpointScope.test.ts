// Issue #2039: the harness records its WIP checkpoint in a PROCESS-scoped `resumeFromCheckpoint`, and
// deletes the ref once the run finalizes. A later review round must never inherit that dead ref.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createWasmEngineClient } from "@nanobpm/urban-testkit";
import { assertEquals } from "#test-assert";
import { externalAgentTasksInheritingCheckpoint } from "./agentic/vocab/job-types.ts";

type Vars = Record<string, unknown>;

const STUBS: Record<string, Vars> = {
  "lock.acquire": { lockGranted: true },
  "lock.release": {},
  "senior:adversarial-review": { adversarialFindings: "", adversarialSummary: "" },
  "pr.issue-claim": { claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false },
  "pr.capture-head": { roundEntryHead: "sha" },
  "pr.liveness-check": { prGone: "" },
  "pr.persist-round": {},
  "pr.progress-check": { progressed: true },
  "pr.converge-gate": { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false },
  "senior:scope-classify": { scopeBlocked: false, scopeBlockReason: "" },
  "pr.scope-rulings": {},
  "pr.scope-rulings-check": {},
  "pr.finalize": { finalizeStatus: "converged" },
};

test("convergence-loop: a review round after one that checkpointed and completed gets no resumeFromCheckpoint (#2039)", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([
      { name: "convergence-loop.bpmn", content: readFileSync("resources/processes/convergence-loop.bpmn", "utf8"), contentType: "text/xml" },
    ]);
    for (const [type, out] of Object.entries(STUBS)) await engine.registerWorker(type, () => out);
    const seen: unknown[] = [];
    await engine.registerWorker("senior:pr-review", async (job) => {
      seen.push((job.variables as Vars).resumeFromCheckpoint ?? null);
      // What the harness does while the round runs.
      await engine.setVariables({
        scopeKey: String(job.processInstanceKey),
        variables: { resumeFromCheckpoint: { ref: "refs/nano/wip/42", sha: "abc", elementId: "review-round" } },
        local: true,
      });
      return seen.length === 1 ? { status: "waiting", summary: "awaiting review" } : { status: "converged", summary: "done" };
    });
    const { processInstanceKey } = await engine.createInstance({
      processDefinitionId: "convergence-loop",
      awaitCompletion: false,
      variables: {
        prKey: "o/r#1", repo: "o/r", prNumber: 1, prUrl: "u", round: 1, maxRounds: 20, reviewWaitTimeout: "PT30M",
        ackRetryRound: 0, ackRetryMax: 2, advPass: 0, advMax: 0, abandonBrief: null, status: null, question: null,
        summary: null, answer: null, scopePending: false, scopeAnswer: null, convergeBlocked: null, convergeBlockReason: null,
        convergeAckOnly: null, reviewStale: null, assessmentPending: null, roundEntryHead: null, huskRetries: 0,
        progressed: true, escalated: null, humanApproval: false, lockMode: "shared",
      },
    });
    assertEquals(seen.length, 1, "the first round ran and parked on the review wait");
    const [leaked] = await engine.searchVariables({ processInstanceKey, scopeKey: processInstanceKey, name: "resumeFromCheckpoint" });
    assertEquals(JSON.parse(String(leaked?.value)).ref, "refs/nano/wip/42", "the harness's process-scoped write is in place");
    await engine.publishMessage({ name: "readiness-ready", correlationKey: "o/r#1", variables: {} });
    assertEquals(seen, [null, null], "the next round starts without the finished round's checkpoint");
  } finally {
    await engine.close();
  }
});

const task = (input: string) => `<bpmn:serviceTask id="a"><bpmn:extensionElements><zeebe:taskDefinition type="senior:x" />
  <zeebe:agentDefinition agentType="external" />${input}</bpmn:extensionElements></bpmn:serviceTask>`;

test("the checkpoint guard flags an agent task that would inherit the process-scoped checkpoint (#2039)", () => {
  const io = (source: string) => `<zeebe:ioMapping><zeebe:input source="${source}" target="resumeFromCheckpoint" /></zeebe:ioMapping>`;
  assertEquals(externalAgentTasksInheritingCheckpoint(task("")), ["a"]);
  assertEquals(externalAgentTasksInheritingCheckpoint(task(io("=resumeFromCheckpoint"))), ["a"]);
  assertEquals(externalAgentTasksInheritingCheckpoint(task(io("=null"))), []);
  assertEquals(externalAgentTasksInheritingCheckpoint(task(io("=if is defined(fixCiCheckpoint) then fixCiCheckpoint else null"))), []);
});
