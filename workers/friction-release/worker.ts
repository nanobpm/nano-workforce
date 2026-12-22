// pr.friction-release — releases the friction sweep's singleton DB lease (issue #1073). Runs BEFORE the
// operator summary task (an unread summary must never block the next sweep) and on every other way the
// sweep ends — no-op, collect/file failure, analyst SLA elapsed. Idempotent, and only the holder can
// release (a taken-over holder never frees its successor's lease).
//
// Durable replay (issue #1078): every sweep outcome passes through here while the lease is still held,
// so this is the one hook that re-files earlier failed sweeps' kept findings — including sweeps that
// collected no new signals. Best-effort: a replay error never blocks the release.
//
// Fix check (issue #1382/#1526): the canonical checkFixes runs here, AFTER the replay and before the
// release, for every outcome — never in collect/file, where a failed filing's missing coverage could
// verify-and-close a fix the replay then shows regressed.
import type { AppJobHandler } from "@nanobpm/urban";
import { frictionConfig, frictionGithub, replayAndRelease } from "../../app/friction.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";

const handler: AppJobHandler<Record<string, unknown>, Record<string, never>> = async (job, app) => {
  const holder = String(job.processInstanceKey ?? "");
  const released = await replayAndRelease(
    app.data,
    holder,
    { github: frictionGithub(process.env.GITHUB_TOKEN ?? ""), config: frictionConfig() },
    () => new Date(),
    (r) => ("error" in r ? app.log.warn("friction replay failed", { holder, ...r }) : app.log.info("friction replay", { holder, ...r })),
    (r) => ("error" in r ? app.log.warn("friction fix check failed", { holder, ...r }) : app.log.info("friction fix check", { holder, ...r })),
  );
  app.log.info("friction lease released", { holder, released });
  return {};
};

export default retryingGithubWorker(handler);
