// nano-workforce: the opt-in `draftUntilConverged` merge-protocol policy (issue #2051).
//
// An opted-in repo keeps the implement agent's first-push draft a DRAFT through every review round, so
// only its cheap draft checks run per push. The merge stage marks the PR ready once, after review has
// converged, and then requires the CI run that this transition started: a draft-era run (typically
// "skipped" because the PR was a draft) proves nothing. Pure decisions only; the reads and writes stay
// in app/github.ts and app/mergeStage.ts.

import type { PrState } from "./github.ts";
import { appCanMeetRequirement, requiredGateConclusions } from "./githubRequiredChecks.ts";
import type { MergeProtocol } from "./mergeProtocol.ts";

/** Pure: does this repo keep first-push drafts in draft until review converges? Off unless declared. */
export function keepsDraftUntilConverged(protocol: Pick<MergeProtocol, "draftUntilConverged"> | null | undefined): boolean {
  return protocol?.draftUntilConverged === true;
}

/** The part of a rollup entry that identifies a run and dates it against the ready transition. */
export interface DatedRun {
  /** Set on a CheckRun; a commit status has only `context`. */
  name?: string;
  context?: string;
  event?: string;
  appId?: number;
  workflowName?: string;
  /** `checkSuite.createdAt`: when the workflow run was TRIGGERED. A rerun keeps its suite, and with it
   * the draft-era event payload, so this (not `startedAt`) tells which PR state the run saw. */
  suiteCreatedAt?: string;
  /** The status of the whole workflow run; between two dependent jobs it is unfinished though every reported job
   * is complete. */
  runStatus?: string;
}

/** A check gate with no finished pull-request run that counts yet. */
export interface AwaitedGate {
  name: string;
  appId?: number;
  /** The gate only ran for another event (push). It is awaited only where the check is required by name: with
   * no such list, a push-only check is not expected to run for the pull request. */
  otherEventOnly?: boolean;
  /** Issue #2063: the gate's pull-request run was triggered in the same second as the ready transition, so it
   * can't be ordered against it. Only a new run can settle it ({@link tiedPostReadyChecks}). */
  tied?: true;
}

/** Awaited when the head has no pull-request run at all, or one still between two jobs. It matches no check name, so it counts only for a repo
 * that names no required checks; a named check with no run already waits as absent. */
const ANY_PR_RUN: AwaitedGate = { name: "pull-request CI" };

const PR_EVENTS: ReadonlySet<string> = new Set(["pull_request", "pull_request_target"]);
/** The GitHub App id of GitHub Actions. Its runs always have a triggering event. */
const GITHUB_ACTIONS_APP_ID = 15368;

const eventOf = (run: DatedRun): string => (run.event ?? "").trim().toLowerCase();

/** Pure: can the PR's draft flag have shaped this run? Not for a commit status, a run of a known other event
 * (push, dynamic), or a run of another app than Actions, which has no workflow event and is not started by
 * the ready transition. A CheckRun of unknown provenance counts as a pull-request run (fail closed). */
function dependsOnDraft(run: DatedRun): boolean {
  if (!run.name && run.context) return false;
  const event = eventOf(run);
  if (event !== "") return PR_EVENTS.has(event);
  return run.appId === undefined || run.appId === GITHUB_ACTIONS_APP_ID;
}

/** Pure: a run of a KNOWN other event (push, workflow_dispatch). It is not the pull request's CI, so it can't
 * prove a required check on its own. `dynamic` runs (GitHub-managed, such as CodeQL default setup) can. */
function isOtherEventRun(run: DatedRun): boolean {
  const event = eventOf(run);
  return event !== "" && !PR_EVENTS.has(event) && event !== "dynamic";
}

const agree = <T>(a: T | undefined, b: T | undefined): boolean => a === undefined || b === undefined || a === b;

/** Pure: does `name` replace the gate `run`? An unexpanded matrix name (`test (${{ matrix.os }})`, left by a job
 * skipped or cancelled before it expanded) never runs again under that name, so an expanded name of the same
 * workflow replaces it. */
function replacesName(run: DatedRun, runName: string, by: DatedRun, name: string): boolean {
  if (name === runName) return true;
  if (!runName.includes("${{") || !agree(run.workflowName, by.workflowName)) return false;
  const literals = runName.split(/\$\{\{.*?\}\}/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${literals.join(".+")}$`).test(name);
}

/** Pure: is this run NOT proven to be pull-request CI that saw the PR as ready (`null` = never marked ready)?
 * Only runs that depend on the draft flag qualify. One with an unreadable event is unproven whatever its
 * time, since it may not be the pull request's CI. One with no readable trigger time, or triggered in the same
 * second as the transition (GitHub's timestamps have no finer order), counts as pre-ready (fail closed). */
export function isPreReadyRun(run: DatedRun, lastReadyAt: string | null): boolean {
  if (!dependsOnDraft(run)) return false;
  if (eventOf(run) === "") return true;
  if (lastReadyAt === null) return false;
  const triggered = Date.parse(run.suiteCreatedAt ?? "");
  const ready = Date.parse(lastReadyAt);
  return Number.isNaN(triggered) || Number.isNaN(ready) || triggered <= ready;
}

/** Pure: was this pull-request run triggered in the very second of the ready transition? */
function isTiedRun(run: DatedRun, lastReadyAt: string | null): boolean {
  if (!PR_EVENTS.has(eventOf(run)) || lastReadyAt === null) return false;
  return Date.parse(run.suiteCreatedAt ?? "") === Date.parse(lastReadyAt);
}

/** Pure: split a rollup at the ready transition (`null` = never marked ready, so every run of a known event counts). `awaited`
 * are the draft-era gates with no post-ready run of the same name, event and app, plus the gates that ran only
 * for another event (push), which never stands in for the pull-request run. The latter also covers a new head,
 * which has no draft-era run to remember the gate by. A post-ready pull-request run is awaited until it has
 * finished: GitHub calls a PR mergeable while a check it doesn't require is still running. `unfinished` picks the
 * runs still in flight. `headRunNames` are the checks PROVEN to be the pull request's own post-ready CI: a
 * draft-era run, one whose event can't be read and another app's check prove no such run (issue #2063).
 * `otherAppNames` are the checks no pull-request run is expected for (another app's check, a commit status). */
export function splitAtReady<R extends DatedRun>(
  runs: R[],
  lastReadyAt: string | null,
  nameOf: (run: R) => string,
  unfinished: (runs: R[]) => R[],
): { kept: R[]; awaited: AwaitedGate[]; headRunNames: string[]; otherAppNames: string[] } {
  const preReady = (r: R): boolean => isPreReadyRun(r, lastReadyAt);
  const gateOf = (r: R): AwaitedGate => ({ name: nameOf(r), ...(r.appId !== undefined ? { appId: r.appId } : {}) });
  const kept = runs.filter((r) => !preReady(r));
  const replacements = kept.filter(dependsOnDraft);
  const draftEra = runs
    .filter(preReady)
    .filter((r) => !replacements.some((k) => replacesName(r, nameOf(r), k, nameOf(k)) && agree(eventOf(k) || undefined, eventOf(r) || undefined) && agree(k.appId, r.appId)))
    .map((r): AwaitedGate => ({ ...gateOf(r), ...(isTiedRun(r, lastReadyAt) ? { tied: true } : {}) }));
  const own = kept.filter((r) => !isOtherEventRun(r));
  const otherEvent = kept
    .filter((r) => isOtherEventRun(r) && !own.some((k) => nameOf(k) === nameOf(r) && agree(k.appId, r.appId)))
    .map((r) => ({ ...gateOf(r), otherEventOnly: true }));
  const headRunNames = [...new Set(replacements.map(nameOf))];
  const otherAppNames = [...new Set(own.filter((r) => !dependsOnDraft(r)).map(nameOf))];
  const inFlight = unfinished(replacements).map(gateOf);
  const betweenJobs = inFlight.length === 0 && replacements.some((r) => (r.runStatus ?? "COMPLETED").toUpperCase() !== "COMPLETED");
  const noRun = (replacements.length === 0 && draftEra.length === 0) || betweenJobs ? [ANY_PR_RUN] : [];
  return { kept, awaited: [...draftEra, ...otherEvent, ...inFlight, ...noRun], headRunNames, otherAppNames };
}

/** Pure: the state the merge gate judges. For a repo without the policy, and for a draft, it is `s` itself.
 * For an opted-in ready PR the check fields come from the post-ready runs only, so a required check whose
 * only run predates the ready transition reads as ABSENT, that is "not yet run". `null` means the post-ready
 * runs could not be read: the caller must wait. */
export function mergeGateState<S extends Partial<PrState>>(s: S, protocol?: MergeProtocol): S | null {
  if (!keepsDraftUntilConverged(protocol) || s.isDraft) return s;
  if (!s.postReadyChecks) return null;
  const { awaitedGates: _awaited, headRunNames: _names, otherAppNames: _others, ...checks } = s.postReadyChecks;
  return { ...s, ...checks };
}

/** Pure: the checks whose post-ready pull-request run is still missing or running. Only the required ones count when the repo (or
 * GitHub) names them; with no such list every check that ran on the draft is expected to run again, and a head
 * with no pull-request run at all is untested. */
export function missingPostReadyChecks(s: Partial<PrState>, protocol?: MergeProtocol): string[] {
  return [...new Set(countedAwaitedGates(s, protocol).map((g) => g.name))];
}

/** Pure (issue #2063): the missing checks whose run is tied with the ready transition. Waiting can't settle
 * them, however green they are: the app has to start one more run. */
export function tiedPostReadyChecks(s: Partial<PrState>, protocol?: MergeProtocol): string[] {
  return [...new Set(countedAwaitedGates(s, protocol).filter((g) => g.tied).map((g) => g.name))];
}

function countedAwaitedGates(s: Partial<PrState>, protocol?: MergeProtocol): AwaitedGate[] {
  if (!keepsDraftUntilConverged(protocol) || s.isDraft || !s.postReadyChecks) return [];
  const declared = protocol?.requiredChecks ?? [];
  const github = protocol?.githubRequiredChecks ?? [];
  const counts = (g: AwaitedGate): boolean => {
    if (declared.length > 0) return declared.some((c) => c.name === g.name);
    if (github.length === 0) return g.otherEventOnly !== true;
    return github.some((c) => c.name === g.name && appCanMeetRequirement(c, g.appId));
  };
  return s.postReadyChecks.awaitedGates.filter(counts);
}

/** The gate conclusions a red check is judged on: those of the required checks when the repo (or GitHub)
 * names them, else all of them. GitHub's requirements are matched app-aware, as at the merge gate. */
function judgedConclusions(s: PrState, protocol?: MergeProtocol): string[] {
  const declared = protocol?.requiredChecks ?? [];
  const github = protocol?.githubRequiredChecks ?? [];
  if (declared.length > 0) return declared.flatMap((c) => s.checkGateConclusions[c.name] ?? []);
  if (github.length > 0) return github.flatMap((c) => requiredGateConclusions(s, c));
  return Object.values(s.checkGateConclusions).flat();
}

/** Conclusions that are a real defect on a draft head. CANCELLED/STALE are left out: marking the PR ready
 * starts those checks again. */
const DRAFT_RED: ReadonlySet<string> = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);

/** Pure: what the merge stage does with an opted-in draft that is not on a human hold.
 *  - `conflict` / `blocked` / `review-threads`: the ordinary remedy for that verdict, still as a draft;
 *  - `waiting`: mergeability or the thread count is unknown, so poll again;
 *  - `promote`: nothing is open. Draft-era checks that are skipped, absent or pending don't count either way;
 *    the run the promotion starts is the one the merge gate requires. */
export function convergedDraftVerdict(s: PrState, protocol?: MergeProtocol): "conflict" | "blocked" | "review-threads" | "waiting" | "promote" {
  if (s.mergeStateStatus === "DIRTY") return "conflict";
  const red = judgedConclusions(s, protocol).some((g) => DRAFT_RED.has(g.toUpperCase()));
  if (red) return "blocked";
  if (!s.mergeStateStatus || s.mergeStateStatus === "UNKNOWN") return "waiting";
  if (s.unresolvedThreads < 0) return "waiting";
  return s.unresolvedThreads > 0 ? "review-threads" : "promote";
}
