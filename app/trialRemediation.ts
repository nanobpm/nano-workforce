// The policy for fixing a red trial merge automatically before a human is asked (issue #1998). Kept out
// of `trialMerge.ts` so the DB-only workers importing that module do not pull in the GitHub transport.
import { isEpicBranch } from "./github.ts";
import { parsePr } from "./prParse.ts";
import { nonBlank, type TrialMergeHead } from "./trialMerge.ts";

/** The deterministic failure classes an agent may fix without a human (issue #1998). */
export const TRIAL_REMEDIATION_CLASSES = ["build-order", "lockfile-drift", "missing-script"] as const;
export type TrialRemediationClass = (typeof TRIAL_REMEDIATION_CLASSES)[number];

/** The `remediationTarget` that names the wave's epic base branch instead of an owning PR. */
export const EPIC_BASE_TARGET = "epic-base";

export interface TrialRemediation {
  class: TrialRemediationClass;
  /** {@link EPIC_BASE_TARGET}, or the owning PR as `owner/repo#N`. */
  target: string;
  repo: string;
}

/** Whether a red trial gets an automatic fix attempt before a human is asked (issue #1998), or `null`
 *  to escalate. The class must be a known one, the target must be a head of THIS trial or an `epic/*`
 *  base, and the wave must not have had its one attempt: a fix that did not turn the trial green goes
 *  to a human instead of looping. The caller passes only a result the agent itself reported. */
export function trialRemediation(input: {
  remediation: unknown;
  target: unknown;
  heads: readonly TrialMergeHead[];
  repo?: string | null;
  baseBranch?: string | null;
  wave: number;
  attemptedWave?: number | null;
}): TrialRemediation | null {
  if (input.attemptedWave === input.wave) return null;
  const cls = TRIAL_REMEDIATION_CLASSES.find((c) => c === input.remediation);
  if (cls === undefined || !nonBlank(input.target)) return null;
  const target = input.target.trim();
  if (target === EPIC_BASE_TARGET) {
    const repo = input.repo || input.heads[0]?.repo;
    if (!repo || !input.baseBranch || !isEpicBranch(input.baseBranch)) return null;
    return { class: cls, target, repo };
  }
  const pr = parsePr(target);
  if (pr === null) return null;
  const head = input.heads.find((h) => h.repo.toLowerCase() === pr.repo.toLowerCase() && Number(h.prNumber) === pr.number);
  return head ? { class: cls, target: `${head.repo}#${pr.number}`, repo: head.repo } : null;
}
