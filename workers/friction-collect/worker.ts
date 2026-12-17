// pr.friction-collect — the friction sweep's first step (issue #1073). Deterministic host code: reads
// the window `(watermark, now]` from engine records + engine-stored agent transcripts, extracts and
// REDACTS typed friction signals, and persists signals + a bounded digest + the advanced watermark in
// one transaction (app/friction.ts `collectFriction`). Only the bounded, redacted digest leaves this
// step — raw transcripts never reach the analyst agent.
//
// It also seeds `agentSlaTimeout`: the sweep is started by a timer start event, which carries no
// variables, so the analyst's SLA boundary (`=agentSlaTimeout`) reads the value this step returns.
import type { AppJobHandler } from "@nanobpm/urban";
import { AGENT_SLA_TIMEOUT } from "../../app/agentSla.ts";
import { checkFixes, collectFriction, frictionAppBaseUrl, frictionConfig, frictionGithub, leaseHeldBy } from "../../app/friction.ts";

interface Out extends Record<string, unknown> {
  collectStatus: string;
  windowStart: string;
  windowEnd: string;
  runsSwept: number;
  signalCount: number;
  frictionDigest: string;
  openFindings: string[];
  agentSlaTimeout: string;
}

const handler: AppJobHandler<Record<string, unknown>, Out> = async (job, app) => {
  const sweepKey = job.processInstanceKey != null ? String(job.processInstanceKey) : `friction-${Date.now()}`;
  let res: Awaited<ReturnType<typeof collectFriction>>;
  const config = frictionConfig();
  const github = frictionGithub(process.env.GITHUB_TOKEN ?? "");
  try {
    res = await collectFriction({
    data: app.data,
    engine: app.engine,
    sweepKey,
    now: new Date(),
    config,
    github,
    baseUrl: frictionAppBaseUrl(),
    log: app.log,
    fence: sweepKey,
    });
  } catch (err) {
    // A failed read commits nothing (the watermark stays put, so the window is re-swept next time);
    // report `failed` so the model releases the singleton lease rather than parking on an incident.
    app.log.warn("friction collect failed", { sweepKey, error: String(err) });
    return {
      collectStatus: "failed",
      windowStart: "",
      windowEnd: "",
      runsSwept: 0,
      signalCount: 0,
      frictionDigest: "",
      openFindings: [],
      agentSlaTimeout: AGENT_SLA_TIMEOUT,
    };
  }
  // Issue #1382: a clean (noop) sweep skips the analyst/file path, yet it is exactly the evidence a fix
  // verification needs — judge fixes here. A `collected` sweep defers the check to pr.friction-file,
  // AFTER filing persists this sweep's issue coverage, so a post-deploy recurrence the analyst matches
  // to a fixed issue is seen as a regression instead of the issue being closed as verified.
  if (res.status === "noop") {
    try {
      const fixes = await checkFixes({
        data: app.data,
        github,
        repo: config.repo,
        verifyRuns: config.verifyRuns,
        leaseHeld: () => leaseHeldBy(app.data, sweepKey, new Date()),
        now: new Date(),
      });
      if (fixes.regressed.length + fixes.verified.length > 0) app.log.info("friction fix check", { sweepKey, ...fixes });
    } catch (err) {
      // The collection is already committed; a failed fix check is retried by the next sweep.
      app.log.warn("friction fix check failed", { sweepKey, error: String(err) });
    }
  }
  app.log.info("friction collect", {
    sweepKey,
    status: res.status,
    window: `${res.windowStart}..${res.windowEnd}`,
    runs: res.runsSwept,
    signals: res.signalCount,
  });
  return {
    collectStatus: res.status,
    windowStart: res.windowStart,
    windowEnd: res.windowEnd,
    runsSwept: res.runsSwept,
    signalCount: res.signalCount,
    frictionDigest: res.digest,
    openFindings: res.openFindings,
    agentSlaTimeout: AGENT_SLA_TIMEOUT,
  };
};

export default handler;
