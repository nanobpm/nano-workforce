// pr.delivery-connector-handoff — the converge connector's hold-to-end hand-off on every exit that
// bypasses the connector worker (an operator Continue / validated resume of its escalation), PR #1788
// review. The connector can time out AFTER `submitPr` durably enrolled its PR but before its own
// hand-off ran; a bare `lock.release` there would let an exclusive queued ahead of the PR's own acquire
// in while the PR is still live. So this runs the ONE canonical hand-off (`handOffLocks` in the
// connector worker): transfer the hold onto the connector's PR when it is live in the repo, and release
// outright only when there is no live PR to protect (`transferRepoLockToPr`'s settled fallback).
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { connectorIdentity, handOffLocks, handoffPrKey, readConnectorHandoffInput, readHandoffLocks } from "../delivery-connector/worker.ts";

interface In extends Record<string, unknown> {
  target?: string;
  payload?: Record<string, unknown> | null;
  boundFacts?: unknown;
  handoffLocks?: unknown;
  callerElement?: string | null;
}

const handler: AppJobHandler<In> = async (job, app) => {
  const { target, payload, boundFacts } = readConnectorHandoffInput(job.variables);
  const prKey = handoffPrKey(target, payload, boundFacts);
  // Issue #1815: inside the shared `delivery-connector` cell the fence is the CALLING graph instance.
  const { processKey } = await connectorIdentity(job, app.engine);
  await handOffLocks(app, readHandoffLocks(job.variables.handoffLocks), processKey, prKey);
  return {};
};

export default retryingGithubWorker(handler);
