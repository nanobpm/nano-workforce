// Per-repo merge protocol (issue #43).
//
// The app's merge stage was repo-blind: it ran a plain `gh pr merge` and, on refusal, escalated to
// a human. That breaks on any repo with a frugal-CI + on-demand-queue posture — e.g.
// `nanobpm/nano-bpm`, where auto-merge is OFF, CI runs only on `opened` (review-fix pushes do
// NOT re-run it), and the documented way to land is: produce a fresh head run (`gh pr ready` /
// close+reopen) → wait for it to go green → `@mergifyio queue`. See that repo's
// `AGENTS.md → ## Merging PRs`.
//
// This module lets a target repo PUBLISH its landing protocol in a form the app can execute
// deterministically. Discovery order (first hit wins):
//   1. a fenced ```merge-protocol JSON block inside the repo's `AGENTS.md` (preferred — the human
//      doc and the machine descriptor live together and can't drift), else
//   2. `.github/merge-protocol.json`.
// A repo that publishes neither keeps today's behaviour (DEFAULT_MERGE_PROTOCOL).

import { missingPostReadyChecks } from "./draftUntilConverged.ts";
import { classifyEscalation, type EscalationDisposition } from "./escalationTaxonomy.ts";
import { fetchGithubRequiredChecks, fetchRepoFileStrict, type GithubRequiredCheck, type GithubRequiredChecksRead, isMergifyQueueCheck, type PrState, useGh } from "./github.ts";
import { classifyGithubError } from "./githubTransient.ts";
import { DEFAULT_OVERLAP_POLICY, type OverlapPolicy, parseAreas, parseOverlapPolicy } from "./overlapPolicy.ts";

/** How to give branch protection a fresh head `pull_request` run before landing. `none` = the
 * repo re-runs CI on every push, so no synthetic run is needed. `ready` = mark a draft ready
 * (`gh pr ready`). `reopen` = close+reopen. `ready-or-reopen` = ready when the PR is a draft,
 * otherwise reopen. */
export type FreshHeadRun = "none" | "ready" | "reopen" | "ready-or-reopen";

/** How the poller produces a fresh head `pull_request` run: `ready` marks a draft ready; `toggle`
 * converts a NON-draft PR to draft and straight back to ready (fires `ready_for_review`, issue #1478);
 * `reopen` closes then reopens it (fires `reopened`). */
export type FreshHeadRunAction = "ready" | "toggle" | "reopen";

/** How to actually land the PR once its head checks are green. `gh-merge` = `gh pr merge`.
 * `admin` = `gh pr merge --admin` (bypass required checks). `mergify-queue` = post the enqueue
 * comment (`land.comment`, default `@mergifyio queue`) and wait for the queue to land it.
 * `ui` = a human clicks Merge (the app can't do it → escalate). */
export type LandMethod = "gh-merge" | "admin" | "mergify-queue" | "ui";

/** One required status check a repo declares in its merge protocol. `name` is the check-run /
 * status-context name exactly as GitHub reports it in the head `statusCheckRollup`.
 * `acceptedConclusions` are the conclusions that count as satisfied (default `["success"]`); a
 * change-gated check that is skipped for irrelevant PRs also lists `"skipped"` so a skip counts
 * as satisfied (required-when-run, skip-tolerant). */
export interface RequiredCheck {
  name: string;
  acceptedConclusions: string[];
}

/** The per-repo limit on PRs in flight (issue #2052). */
export interface PrLimit {
  inFlight: number;
  /** Also hold new starts while at least this many CI runs are queued in the repo. */
  queuedCiRuns?: number;
}

export interface MergeProtocol {
  /** Does the repo auto-merge a PR once its checks go green? (Informational; the app never relies
   * on auto-merge — it lands deliberately.) */
  autoMerge: boolean;
  /** Whether/how to produce a fresh head CI run before landing. */
  freshHeadRun: FreshHeadRun;
  /** Wait for the head run to go green before landing (the poller does this anyway). */
  waitForChecks: boolean;
  /** How to land the PR. */
  land: { method: LandMethod; comment?: string };
  /** The checks that gate the merge. A repo publishing these lets the fresh-head-run remedy judge
   * "is the required CI run present on the head?" by *these* checks — not by total rollup length,
   * which an unrelated always-on check (e.g. Mergify's "Merge Queue") would otherwise satisfy. */
  requiredChecks: RequiredCheck[];
  /** Issue #901: the checks GitHub itself requires on the default branch (rulesets + classic
   * protection), filled by {@link withGithubRequiredChecks} ONLY when the repo declares no
   * `requiredChecks`. Consulted solely by `requiredChecksVerdict` to block on a settled red one. */
  githubRequiredChecks?: GithubRequiredCheck[];
  /** Issue #2064: `requiredChecks` is the repo's full CURRENT declaration. Set only by
   * {@link loadMergeProtocolChecked}, for a successful read in which no entry was dropped. Absent on
   * every fallback (default protocol, stale cache after a failed refresh, malformed list), which still
   * gates but never proves a check optional. */
  requiredChecksRead?: true;
  /** Issue #2064: every check name the repo's descriptor OR GitHub requires, set by
   * {@link withGithubRequiredChecks} only when EVERY one of those policy reads was complete. A check
   * outside this list is provably optional (an empty list: every check is). Absent = not proven. */
  knownRequiredChecks?: string[];
  /** The branch {@link knownRequiredChecks} was read for; a PR targeting any other base gets no
   * optional-cancellation filtering. */
  knownRequiredChecksBranch?: string;
  /** Pointer to the human doc, for escalation messages. */
  doc?: string;
  /** Repo default for the opt-in auto-accept of residual "Needs a closer look" findings after N
   * rounds (issue #1133, app/autoAccept.ts). Absent/0 = off; a per-run setting overrides it. */
  autoAcceptAfterRounds?: number;
  /** Overlap-serialisation knobs (issue #1279, app/overlapPolicy.ts). Absent = the defaults. */
  overlap?: OverlapPolicy;
  /** Per-repo switch for the closer-look assessor agent (issue #1398, app/closerLookAssessor.ts).
   * Absent/true = on; `false` = every thread-less "Needs a closer look" verdict goes to a human. */
  closerLookAssessor?: boolean;
  /** Repo default for merged-PR follow-ups (issue #1259, app/followUps.ts): `task` (one review task per
   * merged PR — the default when absent), `dispatch` (auto-start, depth/cap guarded) or `off` (listed). */
  followUps?: "task" | "dispatch" | "off";
  /** Issue #2051 (app/draftUntilConverged.ts): keep the first-push draft a draft until review converges,
   * mark it ready once, and require the CI run that transition starts. Absent/false = off. Honoured only with
   * a declared `requiredChecks` list (issue #2063): without one the app can't tell a complete CI run from a
   * partial one. */
  draftUntilConverged?: boolean;
  /** Issue #2052 (app/prSlots.ts): hold new starts while the repo has this many PRs in flight. Absent = no limit. */
  prLimit?: PrLimit;
  /** Settings the parser refused, for the operator ({@link mergeProtocolWarnings}). Absent = none. */
  warnings?: readonly string[];
}

/** Absent-descriptor behaviour = exactly what the app did before #43: no synthetic head run, a
 * direct `gh pr merge`. Opting in is purely additive. */
export const DEFAULT_MERGE_PROTOCOL: MergeProtocol = {
  autoMerge: true,
  freshHeadRun: "none",
  waitForChecks: false,
  land: { method: "gh-merge" },
  requiredChecks: [],
};

/** Classify a repo's landing method against the canonical escalation taxonomy. A `ui` land
 * method is a `decision-required` escalation (only a human can click Merge); every
 * machine-landable method (gh-merge / admin / mergify-queue) is `transient` — the merge stage
 * lands it in-process without paging a human. Delegates to {@link classifyEscalation} so the
 * merge worker shares one source of truth with every other raise site. */
export function classifyMergeLanding(protocol: MergeProtocol): EscalationDisposition {
  return classifyEscalation({ kind: "merge-protocol", landMethod: protocol.land.method });
}

const FRESH_HEAD_RUNS: ReadonlySet<string> = new Set(["none", "ready", "reopen", "ready-or-reopen"]);
const LAND_METHODS: ReadonlySet<string> = new Set(["gh-merge", "admin", "mergify-queue", "ui"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}
function bool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}
function strArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === "string");
}
/** Parse `requiredChecks`, tolerating both the rich object shape (`{ name, acceptedConclusions }`)
 * and a bare list of check names (each → `{ name, acceptedConclusions: ["success"] }`). Entries
 * without a usable `name` are dropped. Total — never throws. */
function requiredCheckArray(v: unknown): RequiredCheck[] {
  if (!Array.isArray(v)) return [];
  const out: RequiredCheck[] = [];
  for (const entry of v) {
    if (typeof entry === "string") {
      const name = entry.trim();
      if (name === "") continue;
      out.push({ name, acceptedConclusions: ["success"] });
      continue;
    }
    if (!isRecord(entry)) continue;
    const name = str(entry.name)?.trim();
    if (name === undefined || name === "") continue;
    const accepted = strArray(entry.acceptedConclusions);
    out.push({
      name,
      acceptedConclusions: accepted && accepted.length > 0 ? accepted : ["success"],
    });
  }
  return out;
}
function oneOf<T extends string>(v: unknown, allowed: ReadonlySet<string>): T | undefined {
  const s = str(v);
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  return s !== undefined && allowed.has(s) ? (s as T) : undefined;
}

const FOLLOW_UP_POLICIES: ReadonlySet<string> = new Set(["task", "dispatch", "off"]);
function followUpsField(v: unknown): { followUps?: "task" | "dispatch" | "off" } {
  const p = oneOf<"task" | "dispatch" | "off">(v, FOLLOW_UP_POLICIES);
  return p ? { followUps: p } : {};
}

function autoAcceptField(v: unknown): { autoAcceptAfterRounds?: number } {
  return typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 100 ? { autoAcceptAfterRounds: v } : {};
}

export const DRAFT_NEEDS_REQUIRED_CHECKS =
  "draftUntilConverged is ignored: declare requiredChecks, the checks that must run once the PR is ready";
export const DRAFT_NEEDS_GH =
  "draftUntilConverged needs the gh transport to read when CI was triggered; without it every PR waits and then escalates";

/** Issue #2063: refuse the opt-in without a declared check list, so the repo keeps the default behaviour. */
function draftUntilConvergedField(v: unknown, requiredChecks: RequiredCheck[]): Pick<MergeProtocol, "draftUntilConverged" | "warnings"> {
  if (v !== true) return {};
  return requiredChecks.length > 0 ? { draftUntilConverged: true } : { warnings: [DRAFT_NEEDS_REQUIRED_CHECKS] };
}

export const PR_LIMIT_INVALID = "prLimit is ignored: set a whole number of at least 1, or { inFlight, queuedCiRuns } with such numbers";

/** `prLimit`: `3`, or `{ "inFlight": 3, "queuedCiRuns": 20 }`. */
function prLimitField(v: unknown): Pick<MergeProtocol, "prLimit" | "warnings"> {
  if (v === undefined || v === null || v === false) return {};
  const count = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1;
  if (count(v)) return { prLimit: { inFlight: v } };
  if (!isRecord(v) || !count(v.inFlight)) return { warnings: [PR_LIMIT_INVALID] };
  if (v.queuedCiRuns === undefined) return { prLimit: { inFlight: v.inFlight } };
  return count(v.queuedCiRuns) ? { prLimit: { inFlight: v.inFlight, queuedCiRuns: v.queuedCiRuns } } : { prLimit: { inFlight: v.inFlight }, warnings: [PR_LIMIT_INVALID] };
}

/** The `overlap` policy: the `overlap` block plus the top-level `areas` / `editAnywhere` keys (#1293).
 * Absent when the descriptor declares none of them (behaviour unchanged). */
function overlapField(raw: Record<string, unknown>): { overlap?: OverlapPolicy } {
  const areas = parseAreas(raw);
  const hasAreas = raw.areas !== undefined || raw.editAnywhere !== undefined;
  if (raw.overlap === undefined && !hasAreas) return {};
  const base = raw.overlap !== undefined ? parseOverlapPolicy(raw.overlap) : DEFAULT_OVERLAP_POLICY;
  return { overlap: { ...base, ...areas } };
}

/** Narrow arbitrary parsed JSON onto a MergeProtocol, defaulting every missing/invalid field.
 * Never throws — an invalid descriptor degrades to the default rather than wedging the merge. */
export function parseMergeProtocol(raw: unknown): MergeProtocol {
  if (!isRecord(raw)) return { ...DEFAULT_MERGE_PROTOCOL };
  const landRaw = isRecord(raw.land) ? raw.land : {};
  const method = oneOf<LandMethod>(landRaw.method, LAND_METHODS) ?? DEFAULT_MERGE_PROTOCOL.land.method;
  const comment = str(landRaw.comment);
  const requiredChecks = requiredCheckArray(raw.requiredChecks);
  const draft = draftUntilConvergedField(raw.draftUntilConverged, requiredChecks);
  const limit = prLimitField(raw.prLimit);
  const warnings = [...(draft.warnings ?? []), ...(limit.warnings ?? [])];
  return {
    autoMerge: bool(raw.autoMerge) ?? DEFAULT_MERGE_PROTOCOL.autoMerge,
    freshHeadRun: oneOf<FreshHeadRun>(raw.freshHeadRun, FRESH_HEAD_RUNS) ?? DEFAULT_MERGE_PROTOCOL.freshHeadRun,
    waitForChecks: bool(raw.waitForChecks) ?? DEFAULT_MERGE_PROTOCOL.waitForChecks,
    land: comment !== undefined ? { method, comment } : { method },
    requiredChecks,
    doc: str(raw.doc),
    ...autoAcceptField(raw.autoAcceptAfterRounds),
    ...overlapField(raw),
    ...(raw.closerLookAssessor === false ? { closerLookAssessor: false } : {}),
    ...followUpsField(raw.followUps),
    ...draft,
    ...limit,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** Pure: is the closer-look assessor on for a repo with this descriptor? On unless explicitly disabled. */
export function closerLookAssessorEnabled(protocol: Pick<MergeProtocol, "closerLookAssessor">): boolean {
  return protocol.closerLookAssessor !== false;
}

/** STRICT descriptor validation for safety gates (issue #1133): unlike the lenient
 * {@link parseMergeProtocol} (which defaults/drops anything invalid so a merge never wedges), this
 * returns null — fail closed — for an unparseable or non-object descriptor, a missing / non-array /
 * EMPTY `requiredChecks`, any `requiredChecks` entry that the lenient parser would silently drop (no
 * usable name, non-string conclusions), or an unknown `land.method` / `freshHeadRun`. A descriptor
 * that cannot positively declare the checks to verify must never let a required-check gate pass
 * vacuously. */
export function parseMergeProtocolStrict(raw: unknown): MergeProtocol | null {
  if (!isRecord(raw)) return null;
  const rc = raw.requiredChecks;
  if (!Array.isArray(rc) || rc.length === 0) return null;
  for (const entry of rc) {
    if (typeof entry === "string") {
      if (entry.trim() === "") return null;
      continue;
    }
    if (!isRecord(entry)) return null;
    if (typeof entry.name !== "string" || entry.name.trim() === "") return null;
    const ac = entry.acceptedConclusions;
    if (ac !== undefined && (!Array.isArray(ac) || ac.some((c) => typeof c !== "string" || c.trim() === ""))) return null;
  }
  if (raw.land !== undefined) {
    if (!isRecord(raw.land)) return null;
    if (raw.land.method !== undefined && oneOf<LandMethod>(raw.land.method, LAND_METHODS) === undefined) return null;
  }
  if (raw.freshHeadRun !== undefined && oneOf<FreshHeadRun>(raw.freshHeadRun, FRESH_HEAD_RUNS) === undefined) return null;
  const protocol = parseMergeProtocol(raw);
  return protocol.requiredChecks.length === rc.length ? protocol : null;
}

/** Extract the JSON body of the first ```merge-protocol fenced block in a markdown document, or
 * `null` if there is none. The info-string may carry a second word (```merge-protocol json). */
export function extractProtocolBlock(markdown: string): string | null {
  const m = markdown.match(/```merge-protocol(?:\s+\w+)?[ \t]*\r?\n([\s\S]*?)\r?\n```/);
  return m ? m[1] : null;
}

/** Strip `//` line comments so a lightly-commented (JSONC-ish) descriptor still parses. Only
 * whole-line comments are removed, to avoid mangling `//` inside a string value. */
function stripLineComments(text: string): string {
  return text
    .split("\n")
    .filter((l) => !/^\s*\/\//.test(l))
    .join("\n");
}

function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(stripLineComments(text));
  } catch {
    return undefined;
  }
}

// The descriptor changes rarely; cache per repo so a busy merge poller doesn't re-fetch it every
// pass. TTL keeps a mid-flight edit from being ignored for long.
const CACHE_TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; protocol: MergeProtocol }>();

/** Clear the in-memory descriptor cache (tests). */
export function _clearMergeProtocolCache(): void {
  cache.clear();
  policyWarnings.clear();
}

// Descriptor problems per repo (#1293): invalid area/editAnywhere globs and a refused or unusable
// `draftUntilConverged` (#2063), surfaced in `nwf status` so an operator sees why a setting has no effect. Replaced on every successful read.
const policyWarnings = new Map<string, readonly string[]>();

function recordPolicyWarnings(repo: string, protocol: MergeProtocol, ghTransport: boolean): void {
  const w = [...(protocol.overlap?.warnings ?? []), ...(protocol.warnings ?? []), ...(protocol.draftUntilConverged === true && !ghTransport ? [DRAFT_NEEDS_GH] : [])];
  if (w.length === 0) {
    policyWarnings.delete(repo);
    return;
  }
  if (policyWarnings.get(repo)?.join("\n") !== w.join("\n")) for (const m of w) console.warn(`[merge-protocol] ${repo}: ${m}`);
  policyWarnings.set(repo, w);
}

/** The merge-protocol descriptor warnings last read for `repo` (#1293); empty when none. */
export function mergeProtocolWarnings(repo: string): readonly string[] {
  return policyWarnings.get(repo) ?? [];
}

/** Per-repo bound on a diagnostics descriptor read (matches the overlap I/O budget). */
export const DIAGNOSTICS_READ_TIMEOUT_MS = 15_000;

/** Refresh the descriptor diagnostics for every active repo (#1293 review): `/status` reads the
 * process-local warnings map, so the poller loads each active repo's descriptor (cached, TTL-bound)
 * to make warnings visible after a restart without waiting for an unrelated policy read. A failed
 * read is logged and skipped — it never stops the other repos. */
export async function refreshMergeProtocolDiagnostics(
  repos: Iterable<string>,
  load: (repo: string) => Promise<unknown>,
  timeoutMs = DIAGNOSTICS_READ_TIMEOUT_MS,
): Promise<void> {
  for (const repo of new Set(repos)) {
    // Bounded per repo (#1293 review): a stalled descriptor read must not wedge the serial poller.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    try {
      await Promise.race([load(repo), expiry]);
    } catch (err) {
      console.warn(`[merge-protocol] ${repo}: diagnostics refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Load a repo's merge protocol (AGENTS.md block first, then `.github/merge-protocol.json`).
 * Best-effort: any fetch/parse failure yields DEFAULT_MERGE_PROTOCOL, so a merge never wedges on
 * a missing or malformed descriptor. Results are cached per repo for a few minutes. */
export async function loadMergeProtocol(repo: string, token: string): Promise<MergeProtocol> {
  return (await loadMergeProtocolChecked(repo, token)) ?? DEFAULT_MERGE_PROTOCOL;
}

/** Like {@link loadMergeProtocol}, but distinguishes an UNREADABLE policy from a confirmed one
 * (PR #1219 review). A confirmed-absent descriptor still yields DEFAULT_MERGE_PROTOCOL; a READ
 * FAILURE (auth / rate limit / 5xx / network) never caches the empty default — it returns the last
 * successfully read policy for the repo (even past its TTL), or `null` when none was ever read, so a
 * caller can't mistake a failed refresh for "no required checks". */
export async function loadMergeProtocolChecked(
  repo: string,
  token: string,
  fetchFile: (repo: string, path: string, token: string, opts?: { signal?: AbortSignal }) => Promise<string | null> = fetchRepoFileStrict,
  opts: { signal?: AbortSignal } = {},
): Promise<MergeProtocol | null> {
  const hit = cache.get(repo);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.protocol;

  let protocol = DEFAULT_MERGE_PROTOCOL;
  // A descriptor that EXISTS but is not a JSON object (malformed / unparseable) is UNREADABLE (PR #1457
  // review): degrading it to the default would silently re-enable every default-on policy (e.g. the
  // closer-look assessor) the author may have tried to turn off. Return null — never the cached or
  // default policy — so callers fail closed until the descriptor is fixed.
  let malformed = false;
  let requiredChecksRead = true;
  const parse = (text: string): MergeProtocol => {
    const raw = parseJsonLoose(text);
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) malformed = true;
    const parsed = parseMergeProtocol(raw);
    const declared = isRecord(raw) ? raw.requiredChecks : undefined;
    requiredChecksRead = declared === undefined || (Array.isArray(declared) && declared.length === parsed.requiredChecks.length);
    return parsed;
  };
  try {
    const agents = await fetchFile(repo, "AGENTS.md", token, opts);
    const block = agents ? extractProtocolBlock(agents) : null;
    if (block !== null) {
      protocol = parse(block);
    } else {
      const json = await fetchFile(repo, ".github/merge-protocol.json", token, opts);
      if (json !== null) protocol = parse(json);
      // A block that is there but could not be extracted (e.g. an unclosed fence) is an unknown declaration.
      if (agents?.includes("```merge-protocol")) requiredChecksRead = false;
    }
  } catch {
    // Unreadable: keep the last good policy (don't refresh its timestamp, so the next call retries).
    // Stale: still gates, but never proves the CURRENT requirements (issue #2064).
    if (!hit) return null;
    const { requiredChecksRead: _unproven, ...stale } = hit.protocol;
    return stale;
  }
  if (malformed) {
    cache.delete(repo);
    return null;
  }

  if (requiredChecksRead) protocol = { ...protocol, requiredChecksRead: true };
  cache.set(repo, { at: Date.now(), protocol });
  recordPolicyWarnings(repo, protocol, protocol.draftUntilConverged !== true || (await useGh()));
  return protocol;
}

/** Issue #901: complete a loaded protocol with the checks GitHub requires on the default branch,
 * so `classifyMergeability` blocks an `UNSTABLE` PR whose red check a ruleset (or classic branch
 * protection) requires, even on a repo that declares no merge protocol. A protocol that DECLARES
 * `requiredChecks` keeps gating on its declaration alone (it is authoritative) and only learns
 * `knownRequiredChecks` (issue #2064); a `null` (unreadable) protocol is completed onto the default
 * one. Never throws: an unreadable GitHub policy adds none. */
export async function withGithubRequiredChecks(
  protocol: MergeProtocol | null,
  repo: string,
  token: string,
  fetchRequired: (repo: string, token: string) => Promise<GithubRequiredCheck[] | GithubRequiredChecksRead> = fetchGithubRequiredChecks,
): Promise<MergeProtocol | null> {
  const read = await fetchRequired(repo, token).catch((): GithubRequiredChecksRead => ({ names: [], complete: false }));
  const { names, complete, branch } = Array.isArray(read) ? { names: read, complete: false, branch: undefined } : read;
  const declared = protocol?.requiredChecks ?? [];
  // Without the branch the read covers, completeness proves nothing about a PR.
  const known =
    protocol?.requiredChecksRead && complete && branch
      ? { knownRequiredChecks: [...new Set([...declared, ...names].map((c) => c.name))], knownRequiredChecksBranch: branch }
      : {};
  if (protocol && (declared.length > 0 || names.length === 0)) return { ...protocol, ...known };
  if (names.length === 0) return protocol;
  return { ...(protocol ?? DEFAULT_MERGE_PROTOCOL), githubRequiredChecks: names, ...known };
}

/** STRICT, uncached protocol read for safety gates (issue #1133 auto-accept): returns null when the
 * repo's merge policy cannot be established — a read failure, no declared descriptor (missing file),
 * or a malformed/unparseable one ({@link parseMergeProtocolStrict})
 * — instead of degrading to {@link DEFAULT_MERGE_PROTOCOL}, whose empty `requiredChecks` would make
 * every required-check gate pass vacuously. Callers MUST fail closed on null. */
export async function loadMergeProtocolStrict(
  repo: string,
  token: string,
  fetchFile: (repo: string, path: string, token: string) => Promise<string | null> = fetchRepoFileStrict,
): Promise<MergeProtocol | null> {
  const out = await loadMergeProtocolOutcome(repo, token, fetchFile);
  return out.kind === "ok" ? out.protocol : null;
}

/** The outcome of a STRICT descriptor read (issue #1139): `absent` — confirmed no descriptor (nothing
 *  configured); `unreadable` — a permanent read failure or a malformed/unparseable descriptor (a caller
 *  that authorises anything off it must FAIL CLOSED); `ok` — the parsed protocol. A TRANSIENT read
 *  failure is rethrown so the caller can retry it (issue #1183). */
export type MergeProtocolOutcome = { kind: "ok"; protocol: MergeProtocol } | { kind: "absent" }
  // `loose` is set when the descriptor IS a readable JSON object that merely fails the strict
  // auto-accept rules (e.g. no requiredChecks): auto-accept still fails closed, but a non-safety
  // setting such as the closer-look assessor toggle can be read from it (PR #1457 review).
  | { kind: "unreadable"; loose?: MergeProtocol };

/** The repo-default follow-up policy at dispatch time (issue #1308): null only for a confirmed-absent
 *  descriptor; a descriptor that merely fails the STRICT auto-accept rules (e.g. no `requiredChecks`)
 *  still declares `followUps`, so its `loose` parse is used; a genuinely unreadable one throws. */
export function dispatchFollowUpPolicyFrom(outcome: MergeProtocolOutcome, repo: string): NonNullable<MergeProtocol["followUps"]> | null {
  if (outcome.kind === "absent") return null;
  if (outcome.kind === "ok") return outcome.protocol.followUps ?? null;
  if (outcome.loose) return outcome.loose.followUps ?? null;
  throw new Error(`merge protocol unreadable for ${repo}`);
}

export async function loadMergeProtocolOutcome(
  repo: string,
  token: string,
  fetchFile: (repo: string, path: string, token: string) => Promise<string | null> = fetchRepoFileStrict,
): Promise<MergeProtocolOutcome> {
  const parsed = (raw: string): MergeProtocolOutcome => {
    const json = parseJsonLoose(raw);
    const p = parseMergeProtocolStrict(json);
    if (p !== null) return { kind: "ok", protocol: p };
    const isObject = json !== null && typeof json === "object" && !Array.isArray(json);
    return isObject ? { kind: "unreadable", loose: parseMergeProtocol(json) } : { kind: "unreadable" };
  };
  try {
    // `fetchFile` returns null ONLY for a confirmed-absent file and throws on any read failure. A
    // failed AGENTS.md read must NOT fall through to the weaker `.github/merge-protocol.json`: the
    // fallback is consulted only when AGENTS.md is confirmed missing or read without a protocol block.
    const agents = await fetchFile(repo, "AGENTS.md", token);
    const block = agents ? extractProtocolBlock(agents) : null;
    if (block !== null) return parsed(block);
    const json = await fetchFile(repo, ".github/merge-protocol.json", token);
    return json !== null ? parsed(json) : { kind: "absent" };
  } catch (err) {
    // A TRANSIENT read failure (rate limit / 5xx / network) is rethrown so the caller can retry it
    // (issue #1183); only a permanent failure degrades to the fail-closed `unreadable`.
    if (classifyGithubError(err).transient) throw err;
    return { kind: "unreadable" };
  }
}

export interface FreshHeadRunAttempt {
  /** Current PR head commit. A rebase produces a new value, which starts a new landing attempt. */
  headRefOid?: string | null;
  /** Head commit for which this landing attempt already produced a synthetic run. */
  lastActionHeadRefOid?: string | null;
  /** Issue #2063: a required run is tied with the ready transition, so only one more run can prove it. It
   * overrides an existing run and `freshHeadRun: "none"`, but not the one nudge per head. */
  tiedRun?: boolean;
}

/** Count of the protocol's required checks currently present on the head (in any state). This is
 * the signal the fresh-head-run remedy actually wants — "has the required CI run happened?" — as
 * opposed to the raw rollup length, which an unrelated always-on check (e.g. Mergify's "Merge
 * Queue") inflates. A required check matches by exact name against the head `statusCheckRollup`. */
export function presentRequiredCheckCount(protocol: MergeProtocol, presentCheckNames: string[]): number {
  const present = new Set(presentCheckNames);
  return protocol.requiredChecks.filter((c) => present.has(c.name)).length;
}

/** The "does a head run already exist?" count to feed {@link freshHeadRunAction}. When the repo
 * declares `requiredChecks`, judge presence by *those* checks — so an incidental always-on check
 * (Mergify) never masks a genuinely-missing required run and wedges the merge. When it declares
 * none, fall back to the total rollup length (legacy behaviour, default repos unchanged). Token
 * mode (`totalChecks < 0`, checks unenumerable) stays `-1` so the remedy remains conservative and
 * never reopens blind. */
export function headRunPresenceCount(
  protocol: MergeProtocol,
  state: Pick<PrState, "totalChecks" | "presentCheckNames"> & Partial<Pick<PrState, "isDraft" | "postReadyChecks">>,
): number {
  if (state.totalChecks < 0) return -1; // token mode → unknown → conservative
  // Issue #2051: an opted-in repo needs the pull request's own post-ready CI, so a push run, a draft-era run,
  // a run of unreadable origin or another app's check (DCO) is not a head run (issue #2063). When other apps
  // report every required check, no pull-request run is expected, unless the merge gate still awaits one of the
  // same name (a draft-era Actions `build` next to another app's `build`).
  if (protocol.draftUntilConverged === true && state.postReadyChecks) {
    const { headRunNames, otherAppNames = [] } = state.postReadyChecks;
    const required = protocol.requiredChecks.length > 0 ? protocol.requiredChecks : (protocol.githubRequiredChecks ?? []);
    if (required.length === 0) return headRunNames.length;
    const own = required.filter((c) => headRunNames.includes(c.name)).length;
    if (own > 0) return own;
    if (missingPostReadyChecks(state, protocol).length > 0) return 0;
    return required.every((c) => otherAppNames.includes(c.name)) ? required.length : 0;
  }
  if (protocol.requiredChecks.length === 0) return state.totalChecks;
  return presentRequiredCheckCount(protocol, state.presentCheckNames);
}

/** Whether the merge poller should produce a synthetic fresh head run *now*, and how.
 *
 * Fires only when the protocol asks for a fresh run AND the PR currently has **no required head
 * run** (`headRunCount === 0`) while GitHub still reports it un-landable-but-not-conflicting
 * (`waiting`). That is exactly the frugal-CI stuck state: review converged, the last push produced
 * no run, so branch protection's required checks read as *expected* forever. `headRunCount` is the
 * required-check-aware presence count from {@link headRunPresenceCount} — NOT the raw rollup
 * length — so an incidental always-on check (e.g. Mergify's "Merge Queue") does not read as "a run
 * already exists". Once the required run is present (`headRunCount > 0`, pending or done), or this
 * same head already got its nudge, this returns `null`, so the poller never re-triggers inside one
 * landing attempt. A rebase changes `headRefOid`, so the decision is re-derived and can fire again
 * for the fresh post-rebase head. A genuinely-failing check (`blocked`) is left to the fix-ci arm,
 * a conflict (`conflict`) to the rebase arm (#42). A `draft` verdict (issue #454) is treated like
 * `waiting` here so the `freshHeadRun: "ready"`/`"ready-or-reopen"` self-heal still marks a draft
 * ready (which both un-drafts it and produces the required run). But a `"reopen"` action is
 * **never** returned for a draft: reopening (close+reopen) does not un-draft a PR, so it can never
 * resolve the draft-merge failure — it only emits noisy close/reopen events and delays the poller's
 * actionable escalation. When no mark-ready self-heal applies to a draft, this returns `null` and the
 * poller escalates immediately. */
export function freshHeadRunAction(
  protocol: MergeProtocol,
  verdict: "ready" | "waiting" | "conflict" | "blocked" | "draft",
  headRunCount: number,
  isDraft: boolean,
  attempt: FreshHeadRunAttempt = {},
): FreshHeadRunAction | null {
  if (verdict !== "waiting" && verdict !== "draft") return null; // ready = go land; blocked/conflict = other arms
  if (attempt.tiedRun === true && !isDraft) {
    // Once per head in every mode, so a tie that repeats waits and escalates instead of buying CI runs forever.
    if (!attempt.headRefOid || attempt.headRefOid === attempt.lastActionHeadRefOid) return null;
    // A reopen leaves the ready transition where it is, so its run can't tie again. A toggle moves it and can,
    // but it is all that a repo which doesn't allow a reopen offers.
    return protocol.freshHeadRun === "reopen" || protocol.freshHeadRun === "ready-or-reopen" ? "reopen" : "toggle";
  }
  if (protocol.freshHeadRun === "none") return null;
  if (headRunCount !== 0) return null; // required run already present (or unknown in token mode) → wait
  if (attempt.headRefOid && attempt.headRefOid === attempt.lastActionHeadRefOid) return null;
  switch (protocol.freshHeadRun) {
    case "ready":
      // A NON-draft PR has nothing to mark ready, but the ready capability still produces a head run
      // by toggling draft → ready (issue #1478: a repo whose CI skips `synchronize` left already-ready
      // PRs with no required run on their review-push head, and this arm used to do nothing).
      return isDraft ? "ready" : "toggle";
    case "reopen":
      return isDraft ? null : "reopen";
    case "ready-or-reopen":
      // Prefer the draft toggle (what an operator does by hand); the poller falls back to close+reopen
      // when the toggle cannot be performed (issue #1478).
      return isDraft ? "ready" : "toggle";
    default:
      return null;
  }
}

/** The minimal head state {@link draftPromotionReady} reads to judge a draft PR validated. This is
 * a structural subset of `app/github.ts`'s `PrState` — declared here so the merge-protocol module
 * stays import-cycle-free (github.ts already imports this module). `checkGateConclusions` /
 * `pendingCheckNames` / `presentCheckNames` are the per-check fields `requiredChecksVerdict`
 * consumes; the rest are the conflict / thread / failing-check signals. */
export interface DraftPromotionState {
  mergeStateStatus: string | null;
  failingChecks: number;
  presentCheckNames: string[];
  pendingCheckNames: string[];
  checkGateConclusions: Record<string, string[]>;
  unresolvedThreads: number;
}

/** Whether a DRAFT PR parked in the merge stage has passed every validation the merge contract
 * applies to a non-draft — and so may be marked ready (`gh pr ready`) by the poller instead of
 * escalating to a human.
 *
 * Issue #967 (PR #968 review): a recovered PR is opened as a draft *because the agent never
 * vouched for it*. But by the time it reaches the merge stage it HAS been vouched for — the
 * convergence loop ran review rounds to zero unresolved threads and the head's checks are green.
 * Treating that validated draft like an unvalidated one wedges it on a human "mark it ready"
 * escalation (`merge-esc-conflict`) on every repo whose protocol lacks a mark-ready self-heal
 * (the default `freshHeadRun: "none"`), and even on `ready-or-reopen` once a head run already
 * exists (`freshHeadRunAction` returns null). The fix is to promote *after validation*: a draft
 * that is green, conflict-free, and thread-free is exactly a `ready` PR that happens to still be
 * flagged draft, so un-draft it and let the normal merge arm land it.
 *
 * The predicate is deliberately conservative — it returns `true` only when validation is KNOWN to
 * pass, mirroring the gates `classifyMergeability` would apply to a non-draft:
 *   • mergeability is KNOWN and non-conflicting — a settled `CLEAN` / `HAS_HOOKS` / `UNSTABLE` /
 *     `BEHIND` promotes. `UNKNOWN`, `null`, and `""` mean GitHub is still computing whether the PR
 *     conflicts (`fetchPrState` reports `UNKNOWN` for an unavailable merge state, and
 *     `classifyMergeability` maps all three to `"waiting"`, never a validated verdict) — promoting
 *     there would strip the draft safeguard before the conflict state is known, so they are NOT
 *     validated. A `DIRTY` conflict routes to the rebase arm. Two draft-specific states are also
 *     promotable (PR #968 review, round 4):
 *       - `DRAFT` — GitHub's merge state for a draft PR carries no conflict signal of its own (a
 *         draft is un-mergeable *because* it is a draft); the conflict question is answered by the
 *         `DIRTY`/`UNKNOWN` rejections, so a green, thread-free `DRAFT` is the validated recovery
 *         case, not a wedge.
 *       - `BLOCKED` — only when it is the validated mergify-queue case (`mergifyQueueAwaitingEnqueue`,
 *         mirroring `awaitingMergifyEnqueue`/`classifyMergeability` issue #951): a green, thread-free
 *         PR whose only non-success check is Mergify's NEUTRAL queue check is awaiting the declared
 *         `@mergifyio queue` land step, not a human review. Every other BLOCKED (a red/unmet required
 *         gate, a required human review) is NOT validated.
 *   • every declared-required check satisfied (`requiredChecksVerdict` semantics: none red, none
 *     pending/absent) AND no failing non-required check (`failingChecks === 0`) — red CI routes to
 *     fix-ci;
 *   • no check still in flight (`pendingCheckNames` empty) — a pending head is still settling;
 *   • zero unresolved review threads (`unresolvedThreads === 0`) — open threads route back into
 *     convergence. An UNPROBED (`-1`) or FAILED (`-2`) thread read is NOT validated: the merge
 *     contract is zero unresolved threads, so an unknown count must not auto-promote.
 * Token mode (checks unenumerable, `failingChecks < 0`) is likewise not validated — never promote a
 * draft whose validation state cannot be observed. Anything not validated keeps today's behaviour:
 * escalate the actionable "mark it ready" so a human decides. */
export function draftPromotionReady(
  state: DraftPromotionState,
  protocol?: MergeProtocol,
): boolean {
  // Mergeability must be KNOWN and non-conflicting (PR #968 review): reject `UNKNOWN`/`null`/`""`
  // (GitHub still computing — could be a conflict) and `DIRTY` (a known conflict). The promotable
  // statuses are those `classifyMergeability` maps to a landable `"ready"` for a non-draft — plus
  // two draft-specific cases the round-3 allow-list wrongly rejected (PR #968 review, round 4):
  switch (state.mergeStateStatus) {
    case "CLEAN":
    case "HAS_HOOKS":
    case "UNSTABLE": // only non-required checks failing — still mergeable (no DECLARED-required red)
    case "BEHIND": // out of date; a queue rebases, a direct merge is still allowed
    // `DRAFT` is GitHub's merge state for a draft PR (`fetchPrState` preserves it). It carries NO
    // conflict signal of its own — a draft is simply not-yet-mergeable *because* it is a draft — so
    // the conflict/mergeability question is answered by the OTHER arms: `DIRTY` (a real conflict) is
    // rejected below, `UNKNOWN`/`null`/`""` (still computing) are rejected below. A draft that reads
    // `DRAFT` with green checks and zero unresolved threads is exactly the validated recovery case
    // (issue #967) — reject it and the PR can never promote, wedging on a human (PR #968 review).
    case "DRAFT":
      break;
    case "BLOCKED":
      // A BLOCKED merge state means a required gate is unmet — EXCEPT the one validated case
      // `classifyMergeability` already maps to `ready` (issue #951): on a `mergify-queue` repo a
      // green, thread-free PR whose ONLY non-success check is Mergify's own queue check at NEUTRAL
      // ("not queued yet") is waiting for the declared land step (`@mergifyio queue`), not a human
      // review. Promote it so the queue land arm can run; every OTHER BLOCKED (a red/unmet required
      // gate, a required human review) stays rejected. The check/thread gates below still run, so
      // this only admits a BLOCKED that is genuinely the mergify-queue-awaiting-enqueue shape.
      if (!mergifyQueueAwaitingEnqueue(state, protocol)) return false;
      break;
    default: // UNKNOWN / null / "" / DIRTY → not validated (conflict not ruled out / known conflict)
      return false;
  }
  if (state.failingChecks !== 0) return false; // red check (or token-mode unknown, -1) → fix-ci / escalate
  if (state.pendingCheckNames.length > 0) return false; // checks still settling → wait
  if (state.unresolvedThreads !== 0) return false; // open OR unknown (-1/-2) threads → not validated
  // Declared-required checks must all be satisfied. Mirror `requiredChecksVerdict` (github.ts):
  // absent → pending → not validated; a settled unaccepted conclusion → blocked → not validated.
  const required = protocol?.requiredChecks ?? [];
  const present = new Set(state.presentCheckNames);
  const pending = new Set(state.pendingCheckNames);
  for (const rc of required) {
    if (!present.has(rc.name)) return false; // required check never ran on this head
    if (pending.has(rc.name)) return false; // required check still in flight
    const accepted = rc.acceptedConclusions.map((a) => a.toUpperCase());
    const gates = state.checkGateConclusions[rc.name] ?? [];
    for (const g of gates) {
      const conclusion = g.toUpperCase();
      if (conclusion === "") return false; // gate not yet concluded
      if (!accepted.includes(conclusion)) return false; // settled, unaccepted → red
    }
  }
  return true;
}

/** The `DraftPromotionState` mirror of `awaitingMergifyEnqueue` (github.ts, issue #951): is this
 * BLOCKED draft merely waiting for the repo's declared `mergify-queue` land step? True only when the
 * protocol lands via `mergify-queue`, checks are enumerable and settled (none failing, none pending),
 * and every non-SUCCESS/SKIPPED check is a Mergify queue check at NEUTRAL — with at least one such
 * check present. Anything else keeps the conservative reject. Kept structurally identical to the
 * github.ts original (same per-gate "every retained gate must qualify" semantics, issue #955) so the
 * two never drift; it lives here because `draftPromotionReady` reads the structural
 * `DraftPromotionState`, not `PrState`, and this module must stay import-cycle-free of the
 * `PrState` type. */
const MERGIFY_SETTLED_OK = new Set(["SUCCESS", "SKIPPED"]);
function mergifyQueueAwaitingEnqueue(state: DraftPromotionState, protocol?: MergeProtocol): boolean {
  if (protocol?.land.method !== "mergify-queue") return false;
  if (state.failingChecks !== 0 || state.pendingCheckNames.length > 0) return false;
  let sawMergifyNeutral = false;
  for (const [name, gates] of Object.entries(state.checkGateConclusions)) {
    let nameHasMergifyNeutral = false;
    for (const conclusion of gates) {
      const c = conclusion.toUpperCase();
      if (MERGIFY_SETTLED_OK.has(c)) continue;
      if (c === "NEUTRAL" && isMergifyQueueCheck(name)) {
        nameHasMergifyNeutral = true;
        continue;
      }
      return false;
    }
    if (nameHasMergifyNeutral) sawMergifyNeutral = true;
  }
  return sawMergifyNeutral;
}
