// Issue #1349: convergence-loop.bpmn calls the shared `claim` process before its first round. Tests that
// deploy the loop standalone into the WASM engine deploy `claim.bpmn` alongside it and answer
// `claim.acquire` as "claimed" (the PR is ours), so the loop proceeds exactly as before.
import { readFileSync } from "node:fs";

const CLAIM_BPMN = readFileSync(new URL("../resources/processes/claim.bpmn", import.meta.url), "utf8");

interface ClaimEngine {
  deployResources(resources: { name: string; content: string; contentType: string }[]): Promise<unknown>;
  registerWorker(jobType: string, handler: () => Record<string, unknown>): unknown;
}

/** Deploy convergence-loop `model` with the claim process it calls, and stub the claim as held by us. */
export async function deployConvergenceLoop(engine: ClaimEngine, model: string): Promise<void> {
  await engine.deployResources([
    { name: "convergence-loop.bpmn", content: model, contentType: "text/xml" },
    { name: "claim.bpmn", content: CLAIM_BPMN, contentType: "text/xml" },
  ]);
  await engine.registerWorker("claim.acquire", () => ({ claimOutcome: "ours", claimHolders: "", claimSubjects: "", claimTakeOver: false }));
}
