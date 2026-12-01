// nano-workforce — feature-intake readiness gate desugaring (issue #295).
//
// The intake-time half of the durable readiness gate for a SINGLE-issue feature run. A submitted
// feature may carry an optional `readiness` (one or more full {@link ReadinessProbe} descriptors) or
// the ergonomic shorthand `blockedOn` — a list of upstream issue/PR handles the feature must wait to
// land before its implementation agent is dispatched. This module turns either form into the SAME
// `readinessProbes` + `probeTimeout` process variables the (existing) readiness-gate preflight in
// `resources/processes/feature.bpmn` runs — reusing the production probe kinds, the escalation form,
// and the `capability` late-bind primitive verbatim (derivation over duplication). No new subsystem:
// this is intake plumbing on top of `app/readiness.ts` (#258) and the `capability` kind (#274).
//
// `blockedOn` desugars per handle:
//   • With a declared `consumerPackage` (the cross-repo case — e.g. a wfd feature gated on
//     `@nanobpm/engine-wasm` carrying `nanobpm/nano-bpm#631`) → a `capability` probe that resolves
//     "which published `pkg@version` FIRST carries this handle?" from publish provenance and
//     late-binds the resolved `pkg@version` back into the run (`resolvedArtifacts`), so the agent can
//     bump the consumer dependency to exactly that version.
//   • Without a `consumerPackage` (no published-artifact edge applies) → a `command` probe that goes
//     green once the referenced issue/PR is closed/merged (`gh api …/issues/<n>`, merged-PR aware), the
//     "merged is enough" fallback.
//
// The derivation is pure (no I/O, no engine) so it is trivially unit-testable — the seam
// `startFeature` calls at submit to seed the gate.
import { fetchIssueBody } from "./github.ts";
import { parseIssue } from "./plan.ts";
import { parsePr } from "./prParse.ts";
import {
  DEFAULT_READINESS_TIMEOUT,
  parseProbe,
  type ReadinessProbe,
  readinessPollEvery,
  readinessTimeout,
} from "./readiness.ts";
import { isoDurationToMs } from "./reviewWait.ts";

/** The raw intake shape a submitted feature may carry (all optional). `readiness` is one or more
 * full {@link ReadinessProbe} descriptors; `blockedOn` is the ergonomic shorthand — a list of
 * upstream `owner/repo#N` handles; `consumerPackage` is the npm package whose publish provenance the
 * `blockedOn` shorthand resolves the handles against (e.g. `@nanobpm/engine-wasm`). */
export interface FeatureReadinessInput {
  readonly readiness?: unknown;
  readonly blockedOn?: unknown;
  readonly consumerPackage?: unknown;
}

/** The desugared gate: the probes the feature must satisfy before it implements, and the single
 * ISO-8601 bound the preflight's escalation timers fire off (the LONGEST of the probes' derived
 * timeouts, so no probe is cut short). `probes` is empty when the feature declared no readiness —
 * the gate is then skipped and the run proceeds straight to implementation (behaviour unchanged). */
export interface FeatureReadiness {
  readonly probes: ReadinessProbe[];
  readonly probeTimeout: string | null;
  readonly probePollEvery: string | null;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

/** A valid GitHub `owner/repo` slug: both segments are restricted to the characters GitHub itself
 * allows (alphanumerics, `-`, `_`, `.`). `parseIssue`'s shorthand branch matches `[^#]+` for the
 * slug, so it would otherwise admit shell metacharacters (`;`, `$( )`, backticks, spaces) that get
 * interpolated verbatim into the `command` probe's `exec` string (and the `capability` target).
 * Constraining the slug here shuts that injection surface for the whole `blockedOn` desugaring. */
const GITHUB_SLUG = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** Normalise a single `blockedOn` handle into a `capability` (with `consumerPackage`) or `command`
 * (fallback) probe. The handle MUST parse as a full `owner/repo#N` reference — a bare `repo#N`
 * cannot name a provenance source repo unambiguously, so it fails loudly here rather than desugaring
 * to a probe that can never resolve. */
function desugarHandle(handle: string, consumerPackage: string | null): ReadinessProbe {
  const parsed = parseIssue(handle.trim());
  if (!parsed) {
    throw new Error(
      `feature readiness: blockedOn handle '${handle}' must be a full 'owner/repo#123' reference ` +
        "(a bare 'repo#123' cannot name the upstream provenance repo)",
    );
  }
  // `parsed.number` is numeric (via `Number`), but `parsed.repo` is an unconstrained slug that lands in
  // a shell `command` target — reject anything that isn't a plain GitHub `owner/repo` before we build it.
  if (!GITHUB_SLUG.test(parsed.repo)) {
    throw new Error(
      `feature readiness: blockedOn handle '${handle}' has an invalid 'owner/repo' slug — only ` +
        "alphanumerics, '-', '_' and '.' are allowed in each segment",
    );
  }
  if (consumerPackage) {
    // The `capability` edge (#274): resolve which published `<consumerPackage>@version` first carries
    // this upstream handle and late-bind that `pkg@version` back into the run. The provenance source
    // repo is the handle's own repo (where the upstream lands and publishes).
    return {
      kind: "capability",
      target: `github-releases:${parsed.repo}`,
      match: { package: consumerPackage, capabilityRef: parsed.planKey },
      // A stuck/never-publishing upstream must ESCALATE (bounded) — never fail or proceed unbound.
      onTimeout: "escalate",
    };
  }
  // Fallback (no published-artifact edge): "merged is enough". `gh` reads its token from the ambient
  // env (like the `github-check`/`capability` kinds). PRs are issues in the REST API, but a PR closed
  // WITHOUT merging is also `closed` — so the probe prints `closed` only for a closed issue or a MERGED
  // PR, never for an abandoned PR (its code never landed). See {@link issueStateCommand}.
  return {
    kind: "command",
    target: issueStateCommand(parsed.repo, parsed.number),
    match: { stdoutIncludes: "closed" },
    onTimeout: "escalate",
  };
}

/** The `command` target the "merged is enough" fallback probes: the issue/PR's REST state. One builder
 * so {@link handleOfIssueStateCommand} can recognise exactly this shape again. */
export function issueStateCommand(repo: string, number: number): string {
  return `gh api repos/${repo}/issues/${number} --jq ${ISSUE_STATE_JQ}`;
}

/** Prints `closed` only for a closed ISSUE or a MERGED PR; a PR (open or closed-unmerged) prints
 * `pending`, so a handle's PR identity survives the `/issues/<n>` read and an abandoned PR never
 * releases the gate. */
const ISSUE_STATE_JQ = `'if .pull_request then (if .pull_request.merged_at then "closed" else "pending" end) else .state end'`;
const ISSUE_STATE_PREFIX = "gh api repos/";
const ISSUE_STATE_SUFFIX = ` --jq ${ISSUE_STATE_JQ}`;

/** The `owner/repo#N` handle a desugared `blockedOn` command probe waits on, or null for any other
 * command. Safe to display: it is recognised only when the target is EXACTLY what
 * {@link issueStateCommand} builds for a slug-constrained repo and a numeric issue, so it can carry no
 * secret — unlike an arbitrary `command` target, which stays `<redacted>` (issue #1147: "waiting on X"). */
export function handleOfIssueStateCommand(target: string): string | null {
  const t = target.trim();
  if (!t.startsWith(ISSUE_STATE_PREFIX) || !t.endsWith(ISSUE_STATE_SUFFIX)) return null;
  const path = t.slice(ISSUE_STATE_PREFIX.length, t.length - ISSUE_STATE_SUFFIX.length);
  const cut = path.lastIndexOf("/issues/");
  if (cut < 0) return null;
  const repo = path.slice(0, cut);
  const number = Number(path.slice(cut + "/issues/".length));
  if (!GITHUB_SLUG.test(repo) || !Number.isSafeInteger(number) || number <= 0) return null;
  return issueStateCommand(repo, number) === t ? `${repo}#${number}` : null;
}

/** Parse + desugar a feature's optional intake readiness into the gate's `readinessProbes` +
 * `probeTimeout`/`probePollEvery`. Accepts EITHER the full `readiness` descriptor list OR the `blockedOn` shorthand
 * (or both — they concatenate). Returns an empty probe set (gate skipped) when neither is present.
 *
 * Throws a descriptive error on a malformed descriptor (via {@link parseProbe}), a `blockedOn` entry
 * that is not a string, an unparseable handle, or a `consumerPackage` that is present but blank — a
 * mis-declared gate must fail loudly at submit, never wait forever at runtime. */
export function parseFeatureReadiness(
  input: FeatureReadinessInput | null | undefined,
  env: Record<string, string | undefined> = process.env,
): FeatureReadiness {
  const probes: ReadinessProbe[] = [];
  if (input && input.consumerPackage !== undefined && !isNonEmptyString(input.consumerPackage)) {
    throw new Error("feature readiness: 'consumerPackage' must be a non-blank package name when supplied");
  }
  const consumerPackage = input && isNonEmptyString(input.consumerPackage) ? input.consumerPackage.trim() : null;

  if (input?.readiness !== undefined && input.readiness !== null) {
    if (!Array.isArray(input.readiness)) {
      throw new Error("feature readiness: 'readiness' must be an array of probe descriptors");
    }
    for (const raw of input.readiness) probes.push(parseProbe(raw));
  }

  if (input?.blockedOn !== undefined && input.blockedOn !== null) {
    if (!Array.isArray(input.blockedOn)) {
      throw new Error("feature readiness: 'blockedOn' must be an array of 'owner/repo#123' handles");
    }
    for (const raw of input.blockedOn) {
      if (!isNonEmptyString(raw)) {
        throw new Error("feature readiness: each 'blockedOn' entry must be a non-blank 'owner/repo#123' handle");
      }
      probes.push(desugarHandle(raw, consumerPackage));
    }
  }

  if (probes.length === 0) return { probes: [], probeTimeout: null, probePollEvery: null };

  // One bound governs the whole preflight's escalation timers — the LONGEST of the probes' derived
  // timeouts (via the canonical `readinessTimeout`), so no probe is cut short. Mirrors the epic
  // lowering (app/planLowering.ts) so the feature and epic gates derive the bound identically.
  const probeTimeout = probes
    .map((p) => readinessTimeout(p, env))
    .reduce((a, b) => (isoDurationToMs(b, DEFAULT_READINESS_TIMEOUT) > isoDurationToMs(a, DEFAULT_READINESS_TIMEOUT) ? b : a));
  const probePollEvery = probes
    .map((p) => readinessPollEvery(p, env))
    .reduce((a, b) => (isoDurationToMs(b, DEFAULT_READINESS_TIMEOUT) < isoDurationToMs(a, DEFAULT_READINESS_TIMEOUT) ? b : a));
  return { probes, probeTimeout, probePollEvery };
}

/** A dependency line in an issue body: `Depends on #12`, `Depends-on: owner/repo#12, #13`,
 * `Blocked by #12` (optionally bulleted; a bold label may put the colon inside or outside the `**`). Only a line that STARTS with the keyword counts, and only the
 * issue refs immediately following it — prose that merely mentions "depends on" mid-sentence is not a
 * declared dependency. */
const DEPENDENCY_LINE = /^\s*(?:[-*]\s+)?(?:\*\*)?(?:depends[-\s]?on|blocked[-\s]?by)(?:\*\*)?\s*:?\s*(?:\*\*)?\s*(.+)$/i;

/** Extract the `owner/repo#N` handles an issue body declares as prerequisites (issue #1147). A bare
 * `#N` resolves against `repo` (the issue's own repo); a GitHub issue/PR URL is accepted too. The
 * issue's own handle (`self`) is dropped so a run can never wait on itself. Pure — the intake seam feeds
 * the result into the `blockedOn` shorthand so a declared prerequisite PARKS the run (no agent is
 * dispatched until it closes/merges) instead of dispatching an agent that finds it missing and escalates. */
export function parseIssueDependencies(body: string | null | undefined, repo: string, self?: string): string[] {
  const out = new Set<string>();
  for (const line of (body ?? "").split(/\r?\n/)) {
    const m = line.match(DEPENDENCY_LINE);
    if (!m) continue;
    for (const raw of m[1].split(/[,\s]+/)) {
      const tok = raw.replace(/[.;:)]+$/, "");
      if (tok === "" || /^(and|&)$/i.test(tok)) continue;
      // A bare `#N` is the issue's own repo; full handles and issue/PR URLs go through the canonical
      // grammars (`parseIssue` → `parsePr`), never a local regex.
      const ref = parseIssue(/^#\d+$/.test(tok) ? `${repo}${tok}` : tok) ?? parsePr(tok);
      if (!ref) break; // the ref list ends at the first non-ref word ("Depends on #2 being fixed")
      const handle = "planKey" in ref ? ref.planKey : ref.prKey;
      if (handle !== self) out.add(handle);
    }
  }
  return [...out];
}

/** Merge the issue-body prerequisites into an intake's explicit `blockedOn` list (deduplicated,
 * explicit handles first). A non-array explicit value is returned unchanged so `parseFeatureReadiness`
 * still rejects it loudly. */
export function mergeBlockedOn(explicit: unknown, fromBody: readonly string[]): unknown {
  if (fromBody.length === 0) return explicit;
  if (explicit !== undefined && explicit !== null && !Array.isArray(explicit)) return explicit;
  const merged: unknown[] = Array.isArray(explicit) ? [...explicit] : [];
  const seen = new Set(merged.map((h) => (typeof h === "string" ? h.trim() : h)));
  for (const h of fromBody) if (!seen.has(h)) merged.push(h);
  return merged;
}

/** The ONE shared feature-admission step that folds an issue's declared prerequisites into the intake
 * `blockedOn` (issue #1147) — used by BOTH the HTTP operation and the `start_feature` MCP worker, so no
 * entry point can dispatch past a `Depends on #N` line. Best-effort read: a fetch failure gates on the
 * explicit intake only (never blocks the start). `fetchBody` is injectable for tests. */
export async function blockedOnWithIssueDependencies(
  explicit: unknown,
  issue: { repo: string; number: number; planKey: string },
  token: string,
  fetchBody: (repo: string, number: number, token: string) => Promise<string | null> = fetchIssueBody,
): Promise<unknown> {
  const body = await fetchBody(issue.repo, issue.number, token).catch(() => null);
  return mergeBlockedOn(explicit, parseIssueDependencies(body, issue.repo, issue.planKey));
}

/** The readiness gate for a start with NO explicit intake (e.g. an auto-accept follow-up, issue #1133):
 * the issue's own declared `Depends on`/`Blocked by` prerequisites through the SAME shared admission step
 * the HTTP and MCP doors use, so no production starter dispatches past a declared dependency. */
export async function issueDependencyReadiness(
  issue: { repo: string; number: number; planKey: string },
  token: string,
  fetchBody: (repo: string, number: number, token: string) => Promise<string | null> = fetchIssueBody,
): Promise<FeatureReadiness> {
  return parseFeatureReadiness({ blockedOn: await blockedOnWithIssueDependencies(undefined, issue, token, fetchBody) });
}
