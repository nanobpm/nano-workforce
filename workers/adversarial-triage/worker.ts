// pr.adversarial-triage — runs right after each `senior:adversarial-review` pass (issue #1361).
//
// It applies the ONE canonical severity split (`triageAdversarialFindings`, app/adversarialTriage.ts)
// to the pass's findings and:
//   1. publishes ONLY the blocking findings back as `adversarialFindings`, so the downstream
//      `gw-adv-result` gateway re-dispatches review-round on blocking findings alone (correctness,
//      security, data loss, a broken contract). Findings against generated files are dropped;
//   2. posts the minor findings as ONE PR note (best-effort — a failed post never blocks the loop);
//   3. records the pass's metrics {round, pass, findingsBlocking, findingsMinor, durationMs} on the
//      `adversarial_passes` read model behind the Velocity panel's hit-rate grid.
// The row is keyed by the triage job's engine job key (stable across delivery retries, distinct for
// every genuine pass — `<instance>:<round>:<pass>` collided when a same-round husk retry reset
// `advPass`), so a retried job neither double-counts nor re-posts.
import type { AppJobHandler, DataLayer } from "@nanobpm/urban";
import { minorFindingsNote, triageAdversarialFindings } from "../../app/adversarialTriage.ts";
import { enqueueViaComment } from "../../app/github.ts";
import { classifyGithubError, retryingGithubWorker } from "../../app/githubTransient.ts";
import { parsePr } from "../../app/prParse.ts";
import type { WorkerInputs, WorkerOutputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.adversarial-triage"];
type Out = WorkerOutputs["pr.adversarial-triage"];

export const ADVERSARIAL_JOB_TYPE = "senior:adversarial-review";

export interface AdversarialPassRow {
  pass_key: string;
  adversarial_job_key: string | null;
  pr_key: string;
  process_instance_key: string | null;
  round: number;
  pass: number;
  findings_blocking: number;
  findings_minor: number;
  findings_generated: number;
  duration_ms: number | null;
  created_at: string;
}

/** Posts a PR note; resolves whether it was accepted. */
export type NotePoster = (repo: string, prNumber: number, body: string) => Promise<boolean>;

const defaultPostNote: NotePoster = async (repo, prNumber, body) =>
  (await enqueueViaComment(repo, prNumber, process.env.GITHUB_TOKEN ?? "", body)).ok;

/** The adversarial job this triage follows and its duration: the newest adversarial activation for
 * this instance on `agent_job_attempts`, unless that activation is already attributed to an earlier
 * recorded pass (the current pass's activation was never observed) — then both are null, never an
 * earlier pass's activation stretched over the intervening review/queue time. */
async function passAttempt(
  data: DataLayer,
  processInstanceKey: string | null,
  nowMs: number,
): Promise<{ jobKey: string | null; durationMs: number | null }> {
  const none = { jobKey: null, durationMs: null };
  if (processInstanceKey === null) return none;
  try {
    const recorded = await data
      .table<AdversarialPassRow>("adversarial_passes", "pass_key")
      .find({ process_instance_key: processInstanceKey });
    const used = new Set(recorded.map((r) => r.adversarial_job_key).filter((k) => k != null));
    const rows = await data
      .table<{ job_key: string; process_instance_key: string; job_type: string; activated_at: string | null }>("agent_job_attempts", "job_key")
      .find({ process_instance_key: processInstanceKey, job_type: ADVERSARIAL_JOB_TYPE });
    let newest = Number.NaN;
    let newestKey: string | null = null;
    for (const r of rows) {
      const t = r.activated_at ? Date.parse(r.activated_at) : Number.NaN;
      if (Number.isFinite(t) && !(t <= newest)) {
        newest = t;
        newestKey = String(r.job_key);
      }
    }
    if (newestKey === null || used.has(newestKey) || !(nowMs >= newest)) return none;
    return { jobKey: newestKey, durationMs: nowMs - newest };
  } catch {
    return none;
  }
}

export function makeHandler(deps: { postNote: NotePoster; now?: () => Date }): AppJobHandler<In, Out & Record<string, unknown>> {
  return async (job, app) => {
    const v = job.variables;
    const triage = triageAdversarialFindings(
      typeof v.adversarialFindings === "string" ? v.adversarialFindings : null,
      typeof v.adversarialMinor === "string" ? v.adversarialMinor : null,
    );
    const blockingText = triage.blocking.map((f) => f.text).join("\n");
    const out = { adversarialFindings: blockingText, adversarialMinorCount: triage.minor.length };

    const parsed = parsePr(v.prKey);
    const repo = v.repo ?? parsed?.repo;
    const prNumber = typeof v.prNumber === "number" ? v.prNumber : parsed?.number;
    const round = typeof v.round === "number" ? v.round : 0;
    const pass = typeof v.advPass === "number" ? v.advPass : 0;
    const processInstanceKey = job.processInstanceKey != null ? String(job.processInstanceKey) : null;
    const now = (deps.now ?? (() => new Date()))();
    const passKey = String(job.jobKey);

    const table = app.data.table<AdversarialPassRow>("adversarial_passes", "pass_key");
    const existing = await table.find({ pass_key: passKey });
    if (existing.length > 0) return out; // a retried job: already recorded and noted
    const attempt = await passAttempt(app.data, processInstanceKey, now.getTime());
    await table.insert({
      pass_key: passKey,
      adversarial_job_key: attempt.jobKey,
      pr_key: v.prKey,
      process_instance_key: processInstanceKey,
      round,
      pass,
      findings_blocking: triage.blocking.length,
      findings_minor: triage.minor.length,
      findings_generated: triage.generated.length,
      duration_ms: attempt.durationMs,
      created_at: now.toISOString(),
    });

    const note = minorFindingsNote(round, triage.minor);
    if (note !== null && repo && typeof prNumber === "number") {
      try {
        const ok = await deps.postNote(repo, prNumber, note);
        if (!ok) console.warn(`[adversarial-triage] ${v.prKey}: minor-findings note was not accepted`);
      } catch (e) {
        console.warn(`[adversarial-triage] ${v.prKey}: minor-findings note failed (${classifyGithubError(e).cause}): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return out;
  };
}

const handler = makeHandler({ postNote: defaultPostNote });
export default retryingGithubWorker(handler);
