// pr-slot.acquire — ask for a slot under the repo's limit on PRs in flight (issue #2052, app/prSlots.ts).
//
// Runs in the callable pr-slot-gate, so the request is bound to the CALLER's instance. Idempotent: a
// re-check keeps the start's place in the queue. A plan wave asks for one PR per pending slice and may be
// granted fewer; `select-wave` dispatches that many (`prSlotCount`) and the wave loop runs the rest later.
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { planTasks } from "../../app/plan.ts";
import { acquirePrSlot, githubLimitReader, slotOwner } from "../../app/prSlots.ts";
import { envVar } from "../../app/version.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";
import { ancestorInstanceOf, engineParentOf } from "../issue-claim/worker.ts";

type In = WorkerInputs["pr-slot.acquire"];

const handler: AppJobHandler<In> = async (job, app) => {
  const { repo, prSlotKey } = job.variables;
  if (!repo || !prSlotKey) throw new Error("pr-slot.acquire: repo and prSlotKey are required — the pr-slot-gate dataEnvelope has regressed");
  // Looked up only when a limit may apply: an unlimited start must not depend on it (issue #2084).
  const processKey = () => ancestorInstanceOf(String(job.processInstanceKey), 1, engineParentOf(app.engine), "pr-slot.acquire");
  const owner = slotOwner(prSlotKey);
  const want =
    owner.table !== "plans" ? 1 : (await planTasks(app.data).find({ plan_key: owner.key })).filter((t) => (t.wave ?? 0) === (job.variables.currentWave ?? 0) && t.status === "pending").length;
  const { granted, count } = await acquirePrSlot(app.data, githubLimitReader(envVar("GITHUB_TOKEN") ?? ""), { repo, runKey: prSlotKey, want, processKey });
  app.log.info("pr-slot.acquire", { repo, runKey: prSlotKey, want, granted, count });
  return { prSlotGranted: granted, prSlotCount: count };
};

export default retryingGithubWorker(handler);
