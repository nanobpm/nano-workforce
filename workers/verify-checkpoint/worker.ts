// pr.verify-checkpoint — re-checks a WIP checkpoint just before a resumed agent task gets it (issue #2039).
//
// The budget verdict that cancelled the previous run named the ref, but the harness deletes it once that
// run finalizes. A ref confirmed gone from a readable repository drops the checkpoint
// (`verifiedCheckpoint: null`), so the agent starts fresh instead of fetching a dead ref. Anything
// undetermined keeps it: a GitHub blip or lost repository access must neither discard unfinished work nor
// block the retry.
import type { AppJobHandler, EngineClient } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { wipCheckpointExists } from "../../app/wipCheckpoint.ts";

interface In extends Record<string, unknown> {
  checkpoint?: string | null;
  /** The agent task the checkpoint belongs to; its deployed headers may name the repository. */
  watchedElement?: string | null;
}
interface Out extends Record<string, unknown> {
  verifiedCheckpoint: string | null;
}

type Exists = (engine: EngineClient, checkpoint: Parameters<typeof wipCheckpointExists>[1], token: string) => Promise<boolean>;

export const makeVerifyCheckpoint = (exists: Exists = wipCheckpointExists): AppJobHandler<In, Out> => async (job, app) => {
  const ref = typeof job.variables.checkpoint === "string" ? job.variables.checkpoint : "";
  if (ref.length === 0) return { verifiedCheckpoint: null };
  const processInstanceKey = job.processInstanceKey != null ? String(job.processInstanceKey) : "";
  const elementId = typeof job.variables.watchedElement === "string" ? job.variables.watchedElement : null;
  try {
    const found = await exists(app.engine, { processInstanceKey, ref, elementId }, process.env.GITHUB_TOKEN ?? "");
    if (!found) app.log.info("verify-checkpoint: the ref is gone; starting fresh", { processInstanceKey, elementId, ref });
    return { verifiedCheckpoint: found ? ref : null };
  } catch (err) {
    app.log.warn("verify-checkpoint: could not check the ref; keeping it", { processInstanceKey, elementId, ref, err: String(err) });
    return { verifiedCheckpoint: ref };
  }
};

export default retryingGithubWorker(makeVerifyCheckpoint());
