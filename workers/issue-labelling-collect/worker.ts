// pr.issue-labelling-collect — the first step of a daily issue-labelling tick (issue #896).
//
// The `issue-labelling` process starts on a repeating TIMER start event, so every tick lands here with no
// variables. This step decides whether the tick does anything:
//   • NANO_ISSUE_LABELLING off (the default) → no-op;
//   • a previous tick still between collect and apply (its agent is running) → no-op (overlap guard). A
//     previous tick PARKED on its open human review task (checked on the engine) does not block: its issues are already in the
//     ledger, so the new tick can't collect them again;
//   • otherwise collect up to NANO_ISSUE_LABELLING_MAX_ISSUES open, unlabelled issues per configured repo
//     that the ledger hasn't decided yet, each carrying the repo's applicable labels.
// It also seeds `agentSlaTimeout`, which a timer-started instance would otherwise not have, for the
// agent task's SLA boundary.
import type { AppJobHandler } from "@nanobpm/urban";
import { AGENT_SLA_TIMEOUT } from "../../app/agentSla.ts";
import { isRepoSlug, listOpenIssues, listRepoLabels } from "../../app/github.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import {
  applicableLabels,
  decidedTriageKeys,
  IN_FLIGHT_OWNER_STATUSES,
  ISSUE_LABELLING_PROCESS_ID,
  ISSUE_LABELLING_REVIEW_ELEMENT,
  issueLabellingDecisions,
  issueLabellingEnabled,
  issueLabellingMaxIssues,
  issueLabellingRepos,
  MAX_BODY_CHARS,
  recordTriageDecision,
  type TriageCandidate,
  triageKey,
} from "../../app/issueLabelling.ts";
import type { WorkerOutputs } from "../../nano-generated/worker-io.d.ts";

type Out = WorkerOutputs["pr.issue-labelling-collect"] & Record<string, unknown>;

const handler: AppJobHandler<Record<string, unknown>, Out> = async (job, app) => {
  const idle = (skippedReason: string): Out => ({ candidateCount: 0, candidates: [], agentSlaTimeout: AGENT_SLA_TIMEOUT, skippedReason });
  if (!issueLabellingEnabled()) return idle("disabled");
  const repos = issueLabellingRepos();
  if (repos.length === 0) return idle("no repos configured");

  const selfKey = job.processInstanceKey != null ? String(job.processInstanceKey) : "";
  const active = await app.engine.searchProcessInstances({ processDefinitionId: ISSUE_LABELLING_PROCESS_ID, state: "ACTIVE" });
  // Only an instance PARKED on its open review user task is exempt — an `escalated` ledger row alone does
  // not prove that (the apply worker writes it mid-batch, and may still be running or retrying).
  // The definition/state search returns only ONE default page, so an in-flight tick can be missing from it.
  // Every tick durably leases its issues (`claimed` rows, written below before the agent runs) and later
  // turns them into `escalated`/final rows, so the ledger names every owner that may still be in flight —
  // including `failed` rows, whose owner may still be ACTIVE (retrying a failed job completion).
  // Confirm each owner outside the page with a KEY-filtered query before treating it as gone; if this read
  // throws, the tick fails and keeps every exclusion.
  const pageKeys = new Set(active.map((i) => String(i.processInstanceKey)));
  const escalatedOwners = new Set(
    (await issueLabellingDecisions(app.data).all())
      .filter((r) => IN_FLIGHT_OWNER_STATUSES.has(r.status) && r.process_key !== null && !pageKeys.has(r.process_key))
      .map((r) => String(r.process_key)),
  );
  if (escalatedOwners.size > 0) {
    const confirmed = await app.engine.searchProcessInstances({ processInstanceKeys: [...escalatedOwners], state: "ACTIVE" });
    for (const i of confirmed) {
      if (!pageKeys.has(String(i.processInstanceKey))) {
        pageKeys.add(String(i.processInstanceKey));
        active.push(i);
      }
    }
  }
  const others = active.filter((i) => String(i.processInstanceKey) !== selfKey);
  const running: typeof others = [];
  for (const i of others) {
    const open = await app.engine.searchUserTasks({ processInstanceKey: String(i.processInstanceKey), state: "CREATED" });
    if (!open.some((t) => t.elementId === ISSUE_LABELLING_REVIEW_ELEMENT)) running.push(i);
  }
  if (running.length > 0) {
    app.log.info("issue-labelling collect: previous tick still running — no-op", { running: running.length });
    return idle("previous tick still running");
  }

  const token = process.env.GITHUB_TOKEN ?? "";
  const max = issueLabellingMaxIssues();
  // `pageKeys` holds every escalated owner the engine confirmed ACTIVE (key-filtered above; the search
  // threw otherwise), so an escalated row owned by an instance outside it has lost its review task.
  // This tick's own rows (its `claimed` lease from an earlier attempt of this same job) are NOT
  // exclusions: a collect retry must re-collect them, or a partially/fully saved lease would shrink or
  // empty the retried batch. Other live owners keep their exclusions.
  const liveOwners = new Set([...pageKeys].filter((k) => k !== selfKey));
  const decided = await decidedTriageKeys(app.data, liveOwners);
  const candidates: TriageCandidate[] = [];
  for (const repo of repos) {
    if (!isRepoSlug(repo)) {
      app.log.warn("issue-labelling collect: ignoring invalid repo slug", { repo });
      continue;
    }
    try {
      const labels = await listRepoLabels(repo, token);
      // Filter for eligibility WHILE paginating so a page of already-labelled/decided issues can't
      // starve the batch: the limit counts only eligible issues.
      const issues = await listOpenIssues(repo, max, token, (i) => i.labels.length === 0 && !decided.has(triageKey(repo, i.number)));
      if (labels === null || issues === null) {
        app.log.warn("issue-labelling collect: no GitHub transport (gh absent and no GITHUB_TOKEN)", { repo });
        continue;
      }
      const allowed = applicableLabels(labels);
      const fresh = issues.slice(0, max);
      for (const i of fresh) {
        candidates.push({ repo, issue: i.number, title: i.title, body: i.body.slice(0, MAX_BODY_CHARS), url: i.url, labels: allowed });
      }
    } catch (err) {
      // One unreachable repo must not stall the others; it is simply retried next tick.
      app.log.warn("issue-labelling collect: repo read failed", { repo, error: err instanceof Error ? err.message : String(err) });
    }
  }
  // Lease the batch to this tick before the agent runs (see the overlap guard above). A retry overwrites
  // in place; an issue left `claimed` by a dead tick is retried once its owner is no longer ACTIVE.
  if (selfKey !== "") {
    for (const c of candidates) {
      await recordTriageDecision(app.data, { repo: c.repo, issue: c.issue, title: c.title, url: c.url, status: "claimed", labels: [], processKey: selfKey });
    }
  }
  app.log.info("issue-labelling collect", { repos: repos.length, candidates: candidates.length });
  return {
    candidateCount: candidates.length,
    candidates: candidates.map((c) => JSON.stringify(c)),
    agentSlaTimeout: AGENT_SLA_TIMEOUT,
  };
};

export default retryingGithubWorker(handler);
