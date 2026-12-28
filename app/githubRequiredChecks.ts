// nano-workforce: which check runs count for one GitHub-required check. Pure, and a leaf module (type-only
// imports), so app/github.ts and app/draftUntilConverged.ts share the one matcher without a runtime cycle.
import type { GithubRequiredCheck, PrState } from "./github.ts";

/** Conclusions GitHub itself treats as satisfying a required status check. */
export const GITHUB_PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

/** Pure: can a check run from `appId` meet this GitHub requirement? A run KNOWN to be another app's neither
 * satisfies nor blocks an app-pinned one (PR #1396); an unknown app may be the pinned one. */
export function appCanMeetRequirement(req: Pick<GithubRequiredCheck, "appId">, appId: number | null | undefined): boolean {
  return req.appId === undefined || typeof appId !== "number" || appId === req.appId;
}

/** The settled conclusions (upper-case) of the gates that count for one GitHub-required check. An app-pinned
 * requirement is matched by name AND app (PR #1396): a run KNOWN to be another app's is left out, while one
 * whose app is unknown may be the pinned app's and stays in (fail closed). When the policy source hid the
 * pin (`appUnknown`), one passing same-named run may be the pinned app's, so nothing is judged, unless the
 * newest workflow run decided a red result under that name: that one is final (issue #2055). */
export function requiredGateConclusions(s: Pick<PrState, "checkGateConclusions" | "checkGateApps" | "decidedFailingCheckNames">, req: GithubRequiredCheck): string[] {
  const apps = s.checkGateApps?.[req.name] ?? [];
  const settled = (s.checkGateConclusions[req.name] ?? [])
    .filter((_, i) => appCanMeetRequirement(req, apps[i]))
    .map((g) => g.toUpperCase())
    .filter((g) => g !== "");
  const decidedRed = s.decidedFailingCheckNames?.includes(req.name) ?? false;
  if (req.appUnknown && req.appId === undefined && !decidedRed && settled.some((g) => GITHUB_PASSING_CONCLUSIONS.has(g))) return [];
  return settled;
}
