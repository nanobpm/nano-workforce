// nano-workforce — the generic artifact-readiness ReadinessProbe (ADR 0001 §2, issue #258).
//
// This is the CODE half of the durable wait-gate primitive. The gate itself is modelled in the
// engine (`resources/processes/readiness-gate.bpmn`): a service task (`pr.readiness-probe`, whose
// executor lives in `workers/readiness-probe/`) races, through an event-based gateway, the
// readiness message it publishes when a probe goes green against a timer catch that bounds the
// wait and escalates. The engine owns token semantics; this module only *reads* readiness, so a
// restarted worker simply re-probes (idempotent / resumable).
//
// The probe is DATA, not code — a {@link ReadinessProbe} descriptor with a `kind` and a per-kind
// `match` predicate. Authors add a readiness source by adding a `kind`'s matcher, never by editing
// the BPMN or the worker's control flow. Five built-in kinds ship (`http`, `command`, `npm`,
// `github-check`, `capability`); everything else is reached through the `command` escape hatch
// (ADR 0001 §2 pinned decision 1). The `capability` kind (ADR 0001 §4, issue #274) resolves a
// cross-repo capability edge — "which published version first carries capability C?" — from the
// publish-provenance substrate and late-binds the discovered `pkg@version` back through the gate
// via {@link ProbeResult.bind}, the reusable emit primitive. A probe carries NO secret material —
// any credential is read at execution time from the typed env-contract (`credentialEnv` names a
// declared {@link EnvKey}; ADR 0004 pinned decision 2) and is redacted from every log line.
import { isEnvKey, readEnv, readEnvOr } from "./contracts.ts";
import { allCheckNames, applyRollupEvents, awaitingRerunCheckNames, CHECK_EVENTS_QUERY, checkGateApps, checkGateConclusions, classifyMergeability, decidedFailingCheckNames, failingCheckNames, type PrState, pendingCheckNames } from "./github.ts";
import { parseIssue } from "./issueParse.ts";
import { parsePr } from "./prParse.ts";
import { isoDuration, isoDurationToMs } from "./reviewWait.ts";

/** The built-in readiness sources. `command` is the escape hatch that subsumes the long tail
 * (`gh`, `curl`, `docker manifest inspect`, a custom probe) — adding a first-class kind later is
 * an additive matcher, not a schema change. `capability` is the first such additive kind (#274):
 * it resolves "which published version first carries capability C?" from the publish-provenance
 * substrate and binds the discovered `pkg@version` back through the gate (see {@link matchCapability}).
 * `pr` (ADR 0005 §2) is the merge-state kind: it lifts the PR-liveness/mergeability READ out of the
 * merge loop (`app/mergeProtocol.ts` / `app/github.ts`) into a first-class probe so "watch an
 * in-flight PR reach a declared state" is a graph edge, not logic buried in the merge-loop node
 * body — the ACTION (landing the PR) stays in that node body; this kind only OBSERVES. */
export type ProbeKind = "http" | "command" | "npm" | "github-check" | "capability" | "pr" | "epic" | "issue";

/** The declared PR state a `pr` probe waits for (ADR 0005 §2). Each is a discovered fact about an
 * in-flight PR, read from its live GitHub state and evaluated by {@link matchPr}:
 *   • `ready`        — the PR is out of draft (the draft→ready transition is observable).
 *   • `merged`       — the PR has landed; binds `mergedSha` (the merge commit) as an output.
 *   • `mergeable`    — GitHub reports the PR as landable now ({@link classifyMergeability} `ready`:
 *                      CLEAN/HAS_HOOKS/UNSTABLE/BEHIND — required review + checks satisfied).
 *   • `checks-green` — every head check run is complete with none failing (required checks green).
 *   • `released`     — the PR has landed AND a published `match.package` release tag of the PR's repo
 *                      contains its merge commit (issue #1493). Binds `mergedSha` + `releasedTag`. It is
 *                      bound to the PR an upstream node EMITTED (`<node>.pr`), never to whatever closed
 *                      an issue — a hand-closed issue has no closing PR, so a probe keyed off the
 *                      issue's closer could never open. */
export type PrCondition = "ready" | "merged" | "mergeable" | "checks-green" | "released";

/** The declared epic (plan-fanout) state an `epic` probe waits for (issue #568). An nwf epic fans out
 * many slice PRs across waves whose numbers are unknown at compose time, so this kind gates on the
 * app's AGGREGATE ("all slices merged"), not a single PR. Both values mean the same terminal —
 * "fully merged" — and are read from the app's lineage read-model (`stage === "merged"`, i.e. every
 * opened slice landed): `merged` is the canonical name; `done` is accepted as a synonym for the plan
 * aggregate reaching `done`. A failed/abandoned/mixed epic never reports this stage, so it never goes
 * ready and the bounded wait routes to `onTimeout` rather than hanging. */
export type EpicCondition = "merged" | "done";

/** The declared GitHub-ISSUE state an `issue` probe waits for (issue #997) — a closed vocabulary,
 * read from GitHub truth only (never nwf lineage), so the gate opens however the issue landed (nwf,
 * Mergify, a human):
 *   • `closed`             — the issue is CLOSED for any reason (a NOT_PLANNED close counts).
 *   • `completed`          — the issue is CLOSED with `stateReason: COMPLETED` (a NOT_PLANNED close
 *                            does not count). The DEFAULT.
 *   • `closed-by-pr-merged`— the issue is CLOSED as completed AND at least one PR in its
 *                            `closedByPullRequestsReferences` is MERGED; the closing PR is then
 *                            bound as a `pr`-typed fact for a downstream `wait[pr]`/agent. */
export type IssueCondition = "closed" | "completed" | "closed-by-pr-merged";

/** What the gate does when the bounded wait times out (the engine timer arm fires). */
export type OnTimeout = "escalate" | "fail" | "continue";

/** Backoff policy between poll attempts. */
export type Backoff = "fixed" | "exponential";

// The CLOSED per-field vocabularies `parseProbe` validates against — the single runtime source of
// truth for "which probe kinds / onTimeout options / conditions are legal". Exported so the
// delivery-graph vocabulary surface (`app/deliveryGraphVocabulary.ts`, S3/#609) DERIVES its
// structured description from these exact arrays and a drift test fails the build if a kind/condition
// is added here without a matching vocabulary entry (AGENTS.md: no drift surfaces).
export const PROBE_KINDS: readonly ProbeKind[] = ["http", "command", "npm", "github-check", "capability", "pr", "epic", "issue"];
export const ON_TIMEOUTS: readonly OnTimeout[] = ["escalate", "fail", "continue"];
// The DEFAULT `onTimeout` an omitted value takes — the single source of truth `parseProbe` fills in and
// the compiler's display drops as an effective default (writing it explicitly is behaviourally identical
// to omitting it, so surfacing it would fork `semanticBpmn`/the digest from the omitted-equivalent
// graph; issue #778 review — thread deliveryGraphCompiler.ts:1398).
export const DEFAULT_ON_TIMEOUT: OnTimeout = "escalate";
export const BACKOFFS: readonly Backoff[] = ["fixed", "exponential"];
export const PR_CONDITIONS: readonly PrCondition[] = ["ready", "merged", "mergeable", "checks-green", "released"];
export const EPIC_CONDITIONS: readonly EpicCondition[] = ["merged", "done"];
export const ISSUE_CONDITIONS: readonly IssueCondition[] = ["closed", "completed", "closed-by-pr-merged"];

/** The per-kind readiness predicate. Every field is optional; each kind reads only the ones it
 * understands and applies a sensible default when a field is absent (see the matchers below). */
export interface ProbeMatch {
  /** http: the exact HTTP status that means ready (default: any 2xx). */
  readonly status?: number;
  /** http: a substring the response body must contain. */
  readonly bodyIncludes?: string;
  /** command: the exit code that means ready (default: 0). */
  readonly exitCode?: number;
  /** command / npm: a substring stdout must contain. */
  readonly stdoutIncludes?: string;
  /** npm: the version that must be published (default: the version in `pkg@version`). */
  readonly version?: string;
  /** github-check: the check-run conclusion that means ready (default: "success"). */
  readonly conclusion?: string;
  /** github-check: restrict the predicate to the named check run (default: every check run). */
  readonly checkName?: string;
  /** capability: the upstream issue/PR handle the resolved version must carry in its publish
   * provenance — `nano-ide#274` or the bare `#274`. Required for the `capability` kind. */
  readonly capabilityRef?: string;
  /** capability / pr(`released`): the package whose releases are scanned (e.g. `@nanobpm/urban`). Provenance is
   * per-package scoped — the same `#C` may appear in two packages — so this is required. */
  readonly package?: string;
  /** capability: an OPTIONAL empirical verifier command for the gated fallback (decision 5). Run
   * ONCE at the gate boundary (poll budget exhausted) against the newest published `package`
   * version when deterministic provenance resolved nothing; exit 0 binds that newest version. Left
   * unset, the capability edge is deterministic-only. The resolved `pkg@version` and bare version
   * are exposed to the command as `RESOLVED_ARTIFACT` / `RESOLVED_VERSION`. */
  readonly verifyCommand?: string;
  /** pr: the declared PR state the probe waits for (default `merged`). One of {@link PrCondition} —
   * `ready` (out of draft), `merged`, `mergeable`, or `checks-green`. */
  readonly prState?: PrCondition;
  /** epic: the declared epic (plan-fanout) aggregate state the probe waits for (default `merged`).
   * One of {@link EpicCondition} — `merged`/`done` both mean "fully merged" (every opened slice
   * landed). Issue #568. */
  readonly epicState?: EpicCondition;
  /** issue: the declared GitHub-issue state the probe waits for (default `completed`). One of
   * {@link IssueCondition} — `closed` (any reason), `completed` (stateReason COMPLETED), or
   * `closed-by-pr-merged` (completed AND a closing PR is MERGED, bound downstream as a `pr` fact).
   * Issue #997. */
  readonly issueState?: IssueCondition;
  /** capability / pr(`released`): also count SemVer PRERELEASE versions (`<pkg>@1.2.0-beta.1`), ordered by
   * SemVer precedence (`1.2.0-beta.1` < `1.2.0`). Default `false`: a prerelease is not a release, so a
   * gate on a prerelease-only package fails closed (waits, then the default escalate-on-timeout).
   * Issue #1518. */
  readonly includePrereleases?: boolean;
}

/** The poll cadence: how often to re-probe, how long to keep trying, and the backoff shape. */
export interface ProbePoll {
  readonly everyMs?: number;
  readonly timeoutMs?: number;
  readonly backoff?: Backoff;
}

/** A declared readiness probe — the whole descriptor the gate is handed as a process variable.
 * Scalar + nested-object shape mirrored by the `ReadinessProbe` `nano:shape` in the BPMN so it is
 * typed end-to-end. Carries NO secret: `credentialEnv` names a declared env-contract key, never a
 * value. */
export interface ReadinessProbe {
  readonly kind: ProbeKind;
  readonly target: string;
  readonly match?: ProbeMatch;
  readonly poll?: ProbePoll;
  readonly onTimeout?: OnTimeout;
  /** The declared {@link EnvKey} whose value supplies a credential at execution time (e.g.
   * `GITHUB_TOKEN` for a private `http` probe's `Authorization` header). Supported for the `http`
   * kind ONLY — `parseProbe` rejects it on any other kind, which consumes credentials from the
   * ambient env. Read via `readEnv`, never inlined. */
  readonly credentialEnv?: string;
}

/** The result of a single probe attempt. `detail` is a short, already-redacted human note.
 * `bind` is the OPTIONAL late-bound value a matcher discovered (the reusable "emit" primitive,
 * #274 Gap B): a kind-agnostic `key → value` map the worker forwards into the `readiness-ready`
 * message so the gate can surface it as an output process variable (e.g. the `capability` kind
 * binds `{ resolvedArtifact: "@nanobpm/urban@0.54.0" }`). Provenance is public, so nothing in
 * `bind` is redacted; keep values free of any secret material by construction. */
export interface ProbeResult {
  readonly ready: boolean;
  readonly detail: string;
  readonly bind?: Record<string, string>;
  /** An OPTIONAL compact, human-readable summary of what the probe actually OBSERVED at poll time
   * (issue #514 Defect A). Diagnostic-only — it is NEVER part of the gate contract, it does not gate
   * readiness, and it carries no secret material (provenance is public). The `capability` kind
   * populates it with {@link summariseCapabilityCandidates} so an ESCALATION (false-negative wait)
   * surfaces the candidate releases the matcher saw and whether each referenced the ref, letting a
   * human/agent tell a genuine "not published yet" from a transient false-negative. */
  readonly observed?: string;
  /** Set when `ready` is a FAIL-OPEN fallback (the dependency could not be read at all), not an observed
   * pass. The probe loop proceeds on it; a caller that must PROVE the blocker cleared (the steward's
   * readiness auto-acknowledge, issue #1637) must treat it as not ready. */
  readonly failOpen?: true;
}

/** A single published GitHub Release, reduced to the two fields the capability resolver reads: the
 * `<package>@<version>` tag and the release body carrying the `## Provenance` `#NNN` refs. Kept
 * separate from I/O so {@link matchCapability} is pure/unit-testable. */
export interface GithubRelease {
  readonly tag: string;
  readonly body: string;
}

/** A raw HTTP response the http matcher inspects (kept separate from I/O so it is pure-testable). */
export interface HttpResponse {
  readonly status: number;
  readonly body: string;
}

/** A raw command result the command/npm matchers inspect. */
export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** The injectable I/O seam — the ONE place the probe touches the outside world. The default
 * implementation ({@link defaultProbeExec}) uses `fetch` + `node:child_process`; tests pass a stub
 * so every matcher and the poll loop are exercised without a network or a subprocess. */
export interface ProbeExec {
  httpGet(url: string, headers: Record<string, string>): Promise<HttpResponse>;
  run(command: string, env: Record<string, string | undefined>): Promise<CommandResult>;
  /** OPTIONAL in-process read of the app's own lineage read-model for `root` (issue #1141), returning
   * the same `{ items: [...] }` envelope `GET /app/api/lineage?root=` serves. The `epic` kind reads
   * its OWN app's data, so the worker wires this to `app.data` and never loops out over
   * `NANO_WORKFORCE_BASE_URL` — a public base behind a gateway/auth proxy answered that self-call 401
   * on every poll. Absent (a bare executor / tests) → the HTTP read is used. */
  readLineage?(root: string): Promise<unknown>;
  /** OPTIONAL in-process, BATCHED read of a desugared `blockedOn` dependency's state (issue #1509):
   * `closed` (a closed issue or a merged PR), `pending`, or `null` when it cannot say — the probe then
   * falls back to its `gh` command. The worker wires it to one shared batcher, so N blocked runs on M
   * distinct issues cost at most one GraphQL request per poll window and spawn no `gh` per issue. */
  readDependencyState?(repo: string, number: number): Promise<"closed" | "pending" | null>;
}

/** A probe that CANNOT observe its target (issue #1141): a permanent read failure — bad/missing
 * credential, an unauthenticated self-read, a nonexistent repo, an absent or incompatible `gh` —
 * that no amount of polling can clear. Reporting it as "not ready" would park the gate silently until
 * its (multi-day) timeout, so {@link probeOnce} THROWS this instead and the worker lets it fail the
 * job: the engine raises an incident carrying the message promptly. Transient failures (network,
 * 5xx, 403 rate limit) never throw — they stay "not ready" and retry within the bounded wait. */
export class ProbeUnobservableError extends Error {
  override name = "ProbeUnobservableError";
}

/** The FIRST non-blank stderr line of a failed command, redacted and length-capped, so a probe
 * detail says WHY a read failed (`HTTP 404: Not Found …`) instead of an opaque "gh api failed". */
export function commandErrorSummary(out: CommandResult): string {
  // Redact the WHOLE stderr first: splitting first would cut a credential that spans a line break
  // out of `redactString`'s newline-safe handling and leak its head (PR #1284 review).
  const redacted = redactString(out.stderr);
  const line = redacted.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? "";
  const text = line === "" ? `exit ${out.code}` : line;
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** Whether a failed `gh` read is PERMANENT (issue #1141): the CLI is absent (127), unauthenticated, or
 * the target is invisible/absent (401/404/410), or the CLI rejects the invocation (too old for a flag).
 * 403 is deliberately excluded — GitHub also uses it for a transient rate limit. */
export function isPermanentGhFailure(out: CommandResult): boolean {
  if (out.code === 127) return true;
  return /\bHTTP (401|404|410)\b|Bad credentials|Not Found|gh auth login|not logged in|authentication (required|failed)|unknown (flag|shorthand flag|command)|command not found/i.test(
    out.stderr,
  );
}

/** Classify a failed `gh` read for `kind`: throw {@link ProbeUnobservableError} when permanent, else a
 * not-ready result whose detail carries the (redacted) error. */
function ghReadFailure(kind: string, out: CommandResult): ProbeResult {
  const why = commandErrorSummary(out);
  if (isPermanentGhFailure(out)) throw new ProbeUnobservableError(`${kind}: cannot observe target — gh api failed: ${why}`);
  return { ready: false, detail: `${kind}: gh api failed: ${why} (not ready)` };
}

// ── Poll-policy defaults ──────────────────────────────────────────────────────────────────────
/** Default interval between poll attempts (ms) when the descriptor omits `poll.everyMs`. */
export const DEFAULT_EVERY_MS = 15_000;
/** The default probe poll cadence as the ISO-8601 duration the delivery-graph compiler/runner seeds when a
 * wait node declares none (issue #1080) — the ONE derivation of the default cadence string. */
export const DEFAULT_PROBE_POLL_EVERY: string = msToIsoDuration(DEFAULT_EVERY_MS);
/** Default bounded budget (ms) when the descriptor omits `poll.timeoutMs` (30 minutes). */
export const DEFAULT_TIMEOUT_MS = 1_800_000;
/** Default backoff shape when the descriptor omits `poll.backoff`. */
export const DEFAULT_BACKOFF: Backoff = "exponential";
/** Ceiling on a single backoff delay (ms) — an exponential ramp can never park a probe for days. */
export const MAX_EVERY_MS = 5 * 60_000;
/** Per-attempt I/O deadline (ms) for the default {@link ProbeExec} (60s). Both `fetch` and the
 * command subprocess are bounded by it, so a single stuck attempt always resolves in bounded time
 * (as an error the poll loop treats as "not ready yet") instead of hanging the worker forever —
 * neither the local poll budget nor the engine timer can bound a JS handler blocked inside I/O. */
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 60_000;
/** Default gate timeout when neither the descriptor nor `NANO_READINESS_POLL_TIMEOUT` supplies one. */
export const DEFAULT_READINESS_TIMEOUT = "PT30M";

/** The ONE canonical readiness-signal message the wait-gate correlates on to release the wait
 * (ADR 0001 §2) — the correlation key is per-caller (`=gateKey` for the in-flow probe worker,
 * `=prKey` for the review-ready wait), not a single fixed key. Both the in-flow probe worker
 * (`pr.readiness-probe`) and the out-of-band
 * poller-correlated shape used by the review-ready migration (#259, per #258 pinned decision 3)
 * publish under this ONE name — so there is a single "wait for the world" message, no bespoke twin. */
export const READINESS_READY_MESSAGE = "readiness-ready";

const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Parse + validate a raw descriptor (a process variable) into a typed {@link ReadinessProbe}.
 * Throws a descriptive error on an unknown/missing `kind`, a blank `target`, an invalid
 * `onTimeout`/`backoff`, or a `credentialEnv` on a non-`http` kind — a malformed probe must fail
 * loudly at the worker, never silently wait forever (nor let a caller believe a subprocess probe is
 * authenticated when its credential is silently ignored).
 *
 * `opts.allowLateBoundTarget` opts a caller into accepting a fact-bound `<nodeId>.<fact>` target for
 * the `pr`/`epic` kinds — the #548/#570 late-binding reference the delivery-graph compiler rewrites
 * to the observed handle at dispatch. It is OFF by default: only the delivery-graph dispatch path
 * (`app/deliveryRunner.ts`) sets it. Every other surface (e.g. feature-intake readiness in
 * `app/featureReadiness.ts`) has no such compiler rewrite, so a fact-ref target there could never
 * resolve — keeping it off means a mis-declared gate fails loudly at submit rather than degrading
 * into a runtime timeout/escalation. */
export function parseProbe(raw: unknown, opts?: { allowLateBoundTarget?: boolean }): ReadinessProbe {
  const allowLateBoundTarget = opts?.allowLateBoundTarget === true;
  if (!isRecord(raw)) throw new Error("readiness probe: descriptor must be an object");
  const kind = str(raw.kind).trim();
  if (!isProbeKind(kind)) {
    throw new Error(`readiness probe: unknown kind '${kind}' (expected one of ${PROBE_KINDS.join(", ")})`);
  }
  const target = str(raw.target).trim();
  if (target === "") throw new Error(`readiness probe (${kind}): 'target' is required`);

  const onTimeoutRaw = str(raw.onTimeout).trim();
  if (onTimeoutRaw !== "" && !isOnTimeout(onTimeoutRaw)) {
    throw new Error(`readiness probe: invalid onTimeout '${onTimeoutRaw}' (expected ${ON_TIMEOUTS.join(", ")})`);
  }
  const onTimeout: OnTimeout = onTimeoutRaw === "" ? DEFAULT_ON_TIMEOUT : onTimeoutRaw;

  const match = isRecord(raw.match) ? parseMatch(raw.match) : undefined;
  // A capability edge whose ref or package is blank can never resolve — fail loudly here rather than
  // wait forever (mirroring the blank-`target` guard above). Both are required for this kind.
  if (kind === "capability") {
    if (!match?.capabilityRef) {
      throw new Error("readiness probe (capability): 'match.capabilityRef' is required (e.g. 'nano-ide#274' or '#274')");
    }
    // A ref that carries no numeric issue/PR id (e.g. 'cap274' has a number, but 'nano-ide#' or a
    // bare word does not) can never resolve — `matchCapability` would only surface it as a timeout
    // much later. Reject it now, via the SAME canonical parser the resolver uses, so a malformed
    // edge fails loudly at parse (mirroring the intent of the blank-ref guard above).
    if (!capabilityNumber(match.capabilityRef)) {
      throw new Error(
        `readiness probe (capability): 'match.capabilityRef' ('${match.capabilityRef}') must carry a ` +
          "numeric issue/PR id (e.g. 'nano-ide#274' or '#274')",
      );
    }
    if (!match?.package) {
      throw new Error("readiness probe (capability): 'match.package' is required (provenance is per-package scoped)");
    }
  }
  // A pr edge whose target names no numeric PR id can never resolve — fail loudly at parse (mirroring
  // the capability ref guard) rather than surface it as a timeout much later. `owner/repo#123`. A
  // FACT-BOUND target (`<nodeId>.<fact>`, e.g. `open.pr`) is exempt: it is a #548 late-binding
  // reference the compiler rewrites to the OBSERVED PR at dispatch and the readiness-probe worker
  // resolves at runtime — it is legitimately not a literal here, so validating it as one would reject
  // the documented canonical `agent → converge-merge → wait[pr merged]` shape (issue #570). A
  // genuinely malformed literal (dot-free, e.g. `foo`) is not fact-ref-shaped, so it still fails. The
  // exemption is gated on `allowLateBoundTarget`: a non-delivery-graph caller (default OFF) has no
  // compiler rewrite, so a fact-ref target there can never resolve — it must fail loudly at submit.
  if (kind === "pr" && match?.prState === "released" && !match.package) {
    throw new Error("readiness probe (pr): match.prState 'released' requires 'match.package' (the released package, e.g. '@nanobpm/urban')");
  }
  if (kind === "pr" && !(allowLateBoundTarget && isFactRefTarget(target)) && !parsePrTarget(target)) {
    throw new Error(
      `readiness probe (pr): 'target' ('${target}') must be an 'owner/repo#<number>' PR reference or a GitHub PR URL (e.g. 'nanobpm/nano-workforce#377')`,
    );
  }
  // An epic edge is keyed by the durable `planKey` (`owner/repo#NN`, the epic issue) — the stable
  // business id, so a resubmit/replay still resolves (issue #568). Validate it as a literal planKey,
  // exempting a fact-bound reference for the same #548 late-binding reason as `pr` above (and gated
  // on the same `allowLateBoundTarget` opt-in, so a non-delivery-graph caller still fails loudly).
  // The validator is the CANONICAL-KEY-ONLY {@link parsePlanKey}, NOT `parsePrTarget`: `parsePr`'s
  // grammar includes GitHub PR URLs, but a lineage root is only ever stored as `owner/repo#N`, so a
  // URL target here would pass a `parsePrTarget` check and then query `/lineage?root=<the URL>`,
  // matching nothing — the probe could only time out instead of failing loudly at submission (#857).
  if (kind === "epic" && !(allowLateBoundTarget && isFactRefTarget(target)) && !parsePlanKey(target)) {
    throw new Error(
      `readiness probe (epic): 'target' ('${target}') must be an 'owner/repo#<number>' planKey (the epic issue, e.g. 'nanobpm/nano-workforce#374')`,
    );
  }
  // An issue edge (issue #997) is keyed by the ISSUE reference `owner/repo#<number>` (or a GitHub
  // issue URL) — validated via the canonical {@link parseIssue} grammar (`owner/repo#N` or a
  // `/issues/N` URL), with the same #548 fact-bound late-binding exemption (gated on
  // `allowLateBoundTarget`) as `pr`/`epic`. Fail loudly at parse rather than surface a never-resolvable
  // target as a timeout much later.
  if (kind === "issue" && !(allowLateBoundTarget && isFactRefTarget(target)) && !parseIssue(target)) {
    throw new Error(
      `readiness probe (issue): 'target' ('${target}') must be an 'owner/repo#<number>' issue reference or a GitHub issue URL (e.g. 'nanobpm/nano-workforce#997')`,
    );
  }
  const poll = isRecord(raw.poll) ? parsePoll(raw.poll) : undefined;
  const credentialEnv = str(raw.credentialEnv).trim() || undefined;
  if (credentialEnv !== undefined && !isEnvKey(credentialEnv)) {
    throw new Error(
      `readiness probe: credentialEnv '${credentialEnv}' is not a declared env-contract key ` +
        "(register it in app/contracts.ts) — a probe must never inline a secret",
    );
  }
  // A credential is only ever consumed by the `http` kind (as an Authorization header). For
  // command/npm/github-check it would be silently ignored, so reject it here rather than let a
  // caller believe the subprocess runs authenticated (github-check's `gh api` reads its own token
  // from the ambient env, not from `credentialEnv`).
  if (credentialEnv !== undefined && kind !== "http") {
    throw new Error(
      `readiness probe (${kind}): 'credentialEnv' is only supported for the 'http' kind ` +
        "(applied as an Authorization header); it has no effect on a command/npm/github-check probe",
    );
  }

  return { kind, target, match, poll, onTimeout, credentialEnv };
}

// Membership guards that narrow a validated string to its union without a type assertion (the
// `no-unsafe-type-assertion` gate bans `as`).
export function isProbeKind(v: string): v is ProbeKind {
  for (const k of PROBE_KINDS) if (k === v) return true;
  return false;
}
function isOnTimeout(v: string): v is OnTimeout {
  for (const t of ON_TIMEOUTS) if (t === v) return true;
  return false;
}

// `isBackoff` narrows a validated string to its union without a type assertion (the
// `no-unsafe-type-assertion` gate bans `as`).
export function isBackoff(v: string): v is Backoff {
  for (const b of BACKOFFS) if (b === v) return true;
  return false;
}

function parseMatch(raw: Record<string, unknown>): ProbeMatch {
  return {
    status: num(raw.status),
    bodyIncludes: str(raw.bodyIncludes).trim() || undefined,
    exitCode: num(raw.exitCode),
    stdoutIncludes: str(raw.stdoutIncludes).trim() || undefined,
    version: str(raw.version).trim() || undefined,
    conclusion: str(raw.conclusion).trim() || undefined,
    checkName: str(raw.checkName).trim() || undefined,
    capabilityRef: str(raw.capabilityRef).trim() || undefined,
    package: str(raw.package).trim() || undefined,
    verifyCommand: str(raw.verifyCommand).trim() || undefined,
    prState: parsePrCondition(raw.prState),
    epicState: parseEpicCondition(raw.epicState),
    issueState: parseIssueCondition(raw.issueState),
    // Only an actual boolean `true` or string "true" opts in — a malformed value (e.g. `[true]`) fails
    // closed, mirroring the compiler's `includePrereleasesEnabled` identity normalisation.
    includePrereleases:
      raw.includePrereleases === true || (typeof raw.includePrereleases === "string" && raw.includePrereleases.trim().toLowerCase() === "true") ? true : undefined,
  };
}

/** Narrow a raw `match.issueState` to an {@link IssueCondition}, throwing on a non-empty unknown value
 * so a mistyped state fails loudly at parse rather than waiting forever. An absent/blank value yields
 * undefined — {@link matchIssue} then applies the `completed` default. */
function parseIssueCondition(raw: unknown): IssueCondition | undefined {
  const s = str(raw).trim();
  if (s === "") return undefined;
  if (!isIssueCondition(s)) {
    throw new Error(`readiness probe (issue): invalid match.issueState '${s}' (expected one of ${ISSUE_CONDITIONS.join(", ")})`);
  }
  return s;
}

function isIssueCondition(v: string): v is IssueCondition {
  for (const c of ISSUE_CONDITIONS) if (c === v) return true;
  return false;
}

/** Narrow a raw `match.epicState` to an {@link EpicCondition}, throwing on a non-empty unknown value so
 * a mistyped state fails loudly at parse rather than waiting forever. An absent/blank value yields
 * undefined — {@link matchEpic} then applies the `merged` default. */
function parseEpicCondition(raw: unknown): EpicCondition | undefined {
  const s = str(raw).trim();
  if (s === "") return undefined;
  if (!isEpicCondition(s)) {
    throw new Error(`readiness probe (epic): invalid match.epicState '${s}' (expected one of ${EPIC_CONDITIONS.join(", ")})`);
  }
  return s;
}

function isEpicCondition(v: string): v is EpicCondition {
  for (const c of EPIC_CONDITIONS) if (c === v) return true;
  return false;
}

// A late-binding probe `target` is a `<nodeId>.<fact>` reference to an upstream node's emitted fact
// (#548) — the compiler rewrites it to the OBSERVED value at dispatch via a FEEL `context put`, and
// the readiness-probe worker resolves it at runtime, so it is legitimately NOT a literal
// `owner/repo#N` at parse time (issue #570). A literal PR/epic handle always carries a `#<number>` and
// never this dotted, hash-free shape, so the two are unambiguous. Splits on the LAST dot, mirroring
// the graph's `resolveFrom` (a node id MAY contain dots; a fact name — matched by FACT_REF_FACT — may
// not), so a dot-free malformed literal is not fact-ref-shaped and still fails its kind's validation.
const FACT_REF_NODE_ID = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const FACT_REF_FACT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Whether `target` is a `<nodeId>.<fact>` late-binding fact reference (issue #548/#570) rather than a
 * literal `owner/repo#<number>` handle. See the note above. */
export function isFactRefTarget(target: string): boolean {
  const t = target.trim();
  if (t === "" || t.includes("#")) return false;
  const dot = t.lastIndexOf(".");
  if (dot <= 0 || dot === t.length - 1) return false;
  return FACT_REF_NODE_ID.test(t.slice(0, dot)) && FACT_REF_FACT.test(t.slice(dot + 1));
}

/** Narrow a raw `match.prState` to a {@link PrCondition}, throwing on a non-empty unknown value so a
 * mistyped state (`"landed"` for `"merged"`) fails loudly at parse rather than waiting forever. An
 * absent/blank value yields undefined — `matchPr` then applies the `merged` default. */
function parsePrCondition(raw: unknown): PrCondition | undefined {
  const s = str(raw).trim();
  if (s === "") return undefined;
  if (!isPrCondition(s)) {
    throw new Error(`readiness probe (pr): invalid match.prState '${s}' (expected one of ${PR_CONDITIONS.join(", ")})`);
  }
  return s;
}

function isPrCondition(v: string): v is PrCondition {
  for (const c of PR_CONDITIONS) if (c === v) return true;
  return false;
}

function parsePoll(raw: Record<string, unknown>): ProbePoll {
  const backoffRaw = str(raw.backoff).trim();
  if (backoffRaw !== "" && !isBackoff(backoffRaw)) {
    throw new Error(`readiness probe: invalid backoff '${backoffRaw}' (expected ${BACKOFFS.join(", ")})`);
  }
  return {
    everyMs: num(raw.everyMs),
    timeoutMs: num(raw.timeoutMs),
    backoff: backoffRaw === "" ? undefined : backoffRaw,
  };
}

/** The effective poll policy: descriptor values, clamped to sane bounds, with defaults filled in.
 * `everyMs`/`timeoutMs` below 1ms fall back to their defaults (a zero interval would busy-spin). */
export function normalizePoll(poll: ProbePoll | undefined): Required<ProbePoll> {
  const everyRaw = poll?.everyMs;
  const timeoutRaw = poll?.timeoutMs;
  const everyMs = typeof everyRaw === "number" && everyRaw >= 1 ? Math.trunc(everyRaw) : DEFAULT_EVERY_MS;
  const timeoutMs =
    typeof timeoutRaw === "number" && timeoutRaw >= 1 ? Math.trunc(timeoutRaw) : DEFAULT_TIMEOUT_MS;
  // TRIM `backoff` to match `parseProbe` (`parsePoll` does `str(raw.backoff).trim()`): a padded
  // `" exponential "` runs as the SAME `exponential` policy, so leaving the whitespace here would make
  // the compiler's display path (`normalizePoll(p.poll)`) emit a spurious non-default `Poll:` line for a
  // runtime-default poll — forking `semanticBpmn`/the digest from the omitted-equivalent graph and
  // letting a re-stage bypass the idempotency fence to duplicate the run (issue #778 review — thread
  // deliveryGraphCompiler.ts:1414). A whitespace-only / unrecognised value falls back to the default
  // (the compiler display path takes raw JSON; a genuinely invalid backoff fails loudly later in
  // `parseProbe`, so defaulting the DISPLAY is safe and keeps the effective-policy render honest).
  const backoffTrimmed = typeof poll?.backoff === "string" ? poll.backoff.trim() : undefined;
  const backoff = backoffTrimmed && isBackoff(backoffTrimmed) ? backoffTrimmed : DEFAULT_BACKOFF;
  return { everyMs: Math.min(everyMs, MAX_EVERY_MS), timeoutMs, backoff };
}

/** The delay (ms) before the `attempt`-th retry (1-based). Fixed backoff returns `everyMs`;
 * exponential doubles per attempt, clamped to {@link MAX_EVERY_MS}. */
export function nextDelay(attempt: number, poll: Required<ProbePoll>): number {
  if (poll.backoff === "fixed") return poll.everyMs;
  const factor = 2 ** Math.max(0, attempt - 1);
  return Math.min(poll.everyMs * factor, MAX_EVERY_MS);
}

// ── Per-kind matchers (pure — operate on an already-fetched raw response) ───────────────────────

/** http readiness: status matches (`match.status`, else any 2xx) AND, if given, the body contains
 * `match.bodyIncludes`. */
export function matchHttp(match: ProbeMatch | undefined, resp: HttpResponse): ProbeResult {
  const statusOk =
    typeof match?.status === "number" ? resp.status === match.status : resp.status >= 200 && resp.status < 300;
  const bodyOk = match?.bodyIncludes ? resp.body.includes(match.bodyIncludes) : true;
  const ready = statusOk && bodyOk;
  return { ready, detail: `http ${resp.status}${ready ? "" : " (not ready)"}` };
}

/** command readiness: exit code matches (`match.exitCode`, else 0) AND, if given, stdout contains
 * `match.stdoutIncludes`. */
export function matchCommand(match: ProbeMatch | undefined, resp: CommandResult): ProbeResult {
  const wantCode = typeof match?.exitCode === "number" ? match.exitCode : 0;
  const codeOk = resp.code === wantCode;
  const stdoutOk = match?.stdoutIncludes ? resp.stdout.includes(match.stdoutIncludes) : true;
  const ready = codeOk && stdoutOk;
  return { ready, detail: `command exit ${resp.code}${ready ? "" : " (not ready)"}` };
}

/** npm readiness: `npm view <pkg>@<version> version` printed a version (the package@version is
 * published). If `match.version` (or the version in `pkg@version`) is given, the printed version
 * must equal it; otherwise any non-empty version means ready. */
export function matchNpm(match: ProbeMatch | undefined, target: string, resp: CommandResult): ProbeResult {
  if (resp.code !== 0) return { ready: false, detail: "npm view failed (not published yet)" };
  const printed = resp.stdout.trim();
  if (printed === "") return { ready: false, detail: "npm: version not published yet" };
  const want = match?.version ?? versionOf(target);
  const ready = want ? printed.split(/\s+/).includes(want) || printed === want : true;
  return { ready, detail: `npm ${ready ? "published" : "version mismatch"}` };
}

/** github-check readiness: parse a `check-runs` payload and require the relevant runs to have the
 * wanted conclusion (`match.conclusion`, else "success"). With `match.checkName` only that check
 * is considered; otherwise every check run must be complete + successful and at least one exists. */
export function matchGithubCheck(match: ProbeMatch | undefined, payload: unknown): ProbeResult {
  const runs = checkRunsOf(payload);
  const want = match?.conclusion ?? "success";
  const named = match?.checkName;
  const relevant = named ? runs.filter((r) => r.name === named) : runs;
  if (relevant.length === 0) {
    return { ready: false, detail: named ? `github-check: '${named}' not found yet` : "github-check: no runs yet" };
  }
  const ready = relevant.every((r) => r.status === "completed" && r.conclusion === want);
  return { ready, detail: `github-check ${ready ? want : "pending/failed"}` };
}

interface CheckRun {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string;
}

function checkRunsOf(payload: unknown): CheckRun[] {
  const rawRuns = isRecord(payload) && Array.isArray(payload.check_runs) ? payload.check_runs : [];
  const out: CheckRun[] = [];
  for (const r of rawRuns) {
    if (!isRecord(r)) continue;
    out.push({ name: str(r.name), status: str(r.status), conclusion: str(r.conclusion) });
  }
  return out;
}

/** The version segment of a `pkg@version` (or `@scope/pkg@version`) target, or undefined. */
function versionOf(target: string): string | undefined {
  const at = target.lastIndexOf("@");
  if (at <= 0) return undefined;
  const v = target.slice(at + 1).trim();
  return v === "" ? undefined : v;
}

// ── Capability resolver (#274 Gap A — a stable, pure "which version first carries C?" matcher) ───

/** Compare two dotted numeric version strings (`major.minor.patch…`), reusing the exact semantics of
 * nano-ide `scripts/publish.mjs` `cmpVersion` so the resolver and the publisher agree on ordering.
 * Missing trailing segments count as 0; returns <0, 0, or >0. */
export function cmpVersion(a: string, b: string): number {
  // Compare each component EXACTLY (BigInt) so components above Number.MAX_SAFE_INTEGER never lose
  // precision and mis-order newest-release selection (issue #1617). A non-digit segment keeps the
  // legacy Number() coercion semantics (blank → 0, otherwise NaN → treated as equal).
  const pa = a.split(".");
  const pb = b.split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = (pa[i] ?? "0").trim();
    const y = (pb[i] ?? "0").trim();
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
      const d = BigInt(x) - BigInt(y);
      if (d !== 0n) return d < 0n ? -1 : 1;
      continue;
    }
    const d = Number(x) - Number(y);
    if (d !== 0 && !Number.isNaN(d)) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The bare, purely numeric `#NNN` number from a capability handle — `nano-ide#274`, `#274`, or a
 * naked `274` all normalise to `274`. Returns undefined for anything without a number, so a blank/
 * malformed ref never accidentally matches. */
function capabilityNumber(ref: string): string | undefined {
  const m = ref.match(/(\d+)\s*$/);
  return m ? m[1] : undefined;
}

/** Does a release body's `## Provenance` reference `#NNN`? Matched on a `#`-prefixed word boundary so
 * `#27` never spuriously satisfies `#274`. */
function bodyReferences(body: string, num: string): boolean {
  return new RegExp(`#${num}(?!\\d)`).test(body);
}

/** A numeric-dotted SemVer-ish core, e.g. `1.58.0`. */
const VERSION_CORE = /^\d+(\.\d+)*$/;

/** The same core plus an optional SemVer prerelease suffix (`1.2.0-beta.1`) and ignored build metadata
 * (`+sha`). The ONE prerelease-tolerant grammar, used only when `match.includePrereleases` opts in. */
const PRERELEASE_ID = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
/** Digit-only prerelease identifiers must not carry leading zeros (SemVer §9); build identifiers may. */
const VERSION_WITH_PRERELEASE = new RegExp(
  // A prerelease suffix requires a canonical SemVer `major.minor.patch` core (no leading zeros, exactly
  // three parts); without one the legacy numeric-dotted stable grammar is preserved.
  `^(?:\\d+(\\.\\d+)*|(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)-${PRERELEASE_ID}(\\.${PRERELEASE_ID})*)(\\+[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?$`,
);

/** Does `v` match the release-version grammar — stable-only, or stable + prerelease when opted in? */
function isReleaseVersion(v: string, includePrereleases: boolean): boolean {
  return includePrereleases ? VERSION_WITH_PRERELEASE.test(v) : VERSION_CORE.test(v);
}

/** Compare two versions by SemVer precedence (spec §11): the numeric core via {@link cmpVersion}; then a
 * version WITHOUT a prerelease outranks one with; prerelease identifiers compare left to right — numeric
 * ones numerically and below alphanumeric ones, alphanumeric ones in ASCII order, a shorter prefix set
 * first. Build metadata is ignored. For stable-only versions it is exactly {@link cmpVersion}. */
export function cmpSemver(a: string, b: string): number {
  const split = (v: string): [string, string[] | undefined] => {
    const noBuild = v.split("+")[0] ?? "";
    const dash = noBuild.indexOf("-");
    return dash < 0 ? [noBuild, undefined] : [noBuild.slice(0, dash), noBuild.slice(dash + 1).split(".")];
  };
  const [ca, pa] = split(a);
  const [cb, pb] = split(b);
  const core = cmpVersion(ca, cb);
  if (core !== 0) return core;
  if (pa === undefined || pb === undefined) return pa === pb ? 0 : pa === undefined ? 1 : -1;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = BigInt(x) - BigInt(y);
      if (d !== 0n) return d < 0n ? -1 : 1;
    } else if (xn !== yn) {
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** Is `tag` a **package-scoped** version tag — `<anything>@<version>` (numeric-dotted), the monorepo
 * convention (e.g. `@nanobpm/urban@0.54.0`, `c8ctl-plugin-nano@1.58.0`)? Used to decide whether a
 * repo follows the single-package (`v1.58.0` / bare) convention: a repo is "single-package" only when
 * it emits NO package-scoped tags at all. Anchored on the LAST `@` so scoped npm names (`@org/name@1.0.0`)
 * are recognised.
 *
 * Detection is deliberately INDEPENDENT of a probe's `includePrereleases` opt-in (#1586): a prerelease
 * `pkg@1.2.0-beta.1` tag still reveals the package-scoped convention, so a repo whose only scoped tags
 * are prereleases is a monorepo and its `v` tags are ignored. The opt-in only governs which versions
 * are eligible to resolve; this fails closed (wait/escalate) rather than mis-attributing a `v` tag. */
function isPackageScopedVersionTag(tag: string): boolean {
  const at = tag.lastIndexOf("@");
  if (at <= 0) return false; // no `@`, or a leading `@` (scoped-name start) with nothing before it
  return VERSION_WITH_PRERELEASE.test(tag.slice(at + 1).trim());
}

/** True when the repo's observed release set contains NO `<anything>@<version>`-prefixed package-scoped
 * tags at all — i.e. it follows the single-package `v<version>` / bare `<version>` convention
 * (semantic-release default), so a bare `v1.58.0` tag may be attributed to the sole package (#764).
 * A repo using package-scoped tags is a monorepo: bare `v` tags are ignored there, keeping
 * per-package provenance scoping airtight (a sibling package's provenance can never leak). */
function repoIsSinglePackage(releases: readonly GithubRelease[]): boolean {
  for (const rel of releases) {
    if (rel && typeof rel.tag === "string" && isPackageScopedVersionTag(rel.tag)) return false;
  }
  return true;
}

/** The `<version>` a release tag carries for `pkg`, or undefined when it belongs to another package /
 * is not a version tag. A tag is a candidate for `pkg` when **either**:
 *
 * 1. it is `<pkg>@<version>` (numeric-dotted) — the monorepo convention, per-package scoped so a
 *    sibling package's provenance can never leak; **or**
 * 2. `singlePackage` is true (the repo emits no package-scoped tags — see {@link repoIsSinglePackage})
 *    AND the tag is `v<version>` or a bare `<version>` — the single-package / semantic-release-default
 *    convention (#764). In a monorepo (`singlePackage` false) bare `v` tags are ignored, so scoping
 *    stays airtight. */
function versionForPackage(tag: string, pkg: string, singlePackage: boolean, includePrereleases = false): string | undefined {
  const prefix = `${pkg}@`;
  if (tag.startsWith(prefix)) {
    const v = tag.slice(prefix.length).trim();
    return isReleaseVersion(v, includePrereleases) ? v : undefined;
  }
  if (singlePackage) {
    const v = (tag.startsWith("v") ? tag.slice(1) : tag).trim();
    if (isReleaseVersion(v, includePrereleases)) return v;
  }
  return undefined;
}

/** A compact, deterministic, BOUNDED summary of the capability candidate releases a probe observed
 * (issue #514 Defect A). Lists the releases carrying a resolvable `<match.package>` version — tagged
 * `<match.package>@<version>`, or (for a single-package repo) a `v<version>`/bare `<version>` tag —
 * newest first, and,
 * for each, whether its body referenced `match.capabilityRef` — so an escalated capability gate can
 * show a human/agent EXACTLY what the probe saw (a genuine "not published yet" vs. a transient
 * false-negative where a matching release was live but its provenance body was momentarily empty).
 * PURE / never throws — a malformed or empty list yields a plain "no releases observed" note.
 * Output is capped (newest {@link CAPABILITY_SUMMARY_LIMIT}) so a repo with hundreds of releases
 * cannot bloat the escalation form or a log line. Provenance is public — nothing here is redacted. */
export function summariseCapabilityCandidates(
  match: ProbeMatch | undefined,
  releases: readonly GithubRelease[],
  singlePackage: boolean = repoIsSinglePackage(releases),
): string {
  const pkg = match?.package;
  const ref = match?.capabilityRef;
  if (!pkg) return "capability: no package configured";
  const num = ref ? capabilityNumber(ref) : undefined;
  const candidates: { version: string; refs: boolean }[] = [];
  for (const rel of releases) {
    if (!rel || typeof rel.tag !== "string" || typeof rel.body !== "string") continue;
    const version = versionForPackage(rel.tag, pkg, singlePackage, match?.includePrereleases === true);
    if (!version) continue;
    candidates.push({ version, refs: num !== undefined && bodyReferences(rel.body, num) });
  }
  if (candidates.length === 0) return `no ${pkg} releases observed`;
  candidates.sort((a, b) => cmpSemver(b.version, a.version)); // newest first, deterministic
  const shown = candidates.slice(0, CAPABILITY_SUMMARY_LIMIT);
  const more = candidates.length > shown.length ? ` (+${candidates.length - shown.length} more)` : "";
  if (num === undefined) {
    // No parseable ref number to test candidates against: distinguish a configured-but-unparseable ref
    // from a genuinely absent one, and OMIT the per-candidate/aggregate "refs/no" flags — with nothing
    // to match, every candidate would carry a meaningless "no", which is misleading rather than diagnostic.
    const why = ref ? "(unparseable ref)" : "(no ref configured)";
    const parts = shown.map((c) => `${pkg}@${c.version}`);
    return `${candidates.length} ${pkg} release(s) observed ${why}: ${parts.join("; ")}${more}`;
  }
  const referencing = candidates.filter((c) => c.refs).length;
  const refLabel = `#${num}`;
  const parts = shown.map((c) => `${pkg}@${c.version} ${c.refs ? `refs ${refLabel}` : `no ${refLabel}`}`);
  return `${candidates.length} ${pkg} release(s) observed, ${referencing} referencing ${refLabel}: ${parts.join("; ")}${more}`;
}

/** Newest-N cap on {@link summariseCapabilityCandidates} so a >100-release repo cannot bloat the
 * escalation form or a warn log line. */
const CAPABILITY_SUMMARY_LIMIT = 8;

/** capability readiness (#274 Gap A): among GitHub Releases tagged `<match.package>@*` whose body
 * references `match.capabilityRef`, resolve the **lowest** SemVer version — that is the version that
 * *first* carries the capability (`firstVersion`). Late-binds it as `{ resolvedArtifact }` so the
 * gate can hand the exact `pkg@version` to the consumer (#274 Gap B). PURE: it operates on an
 * already-fetched, parsed releases list and NEVER throws — a malformed/empty list is simply
 * "not ready yet" (keep waiting), so a transient provenance read cannot crash the poll loop. */
export function matchCapability(match: ProbeMatch | undefined, releases: readonly GithubRelease[]): ProbeResult {
  const pkg = match?.package;
  const ref = match?.capabilityRef;
  const singlePackage = repoIsSinglePackage(releases);
  const observed = summariseCapabilityCandidates(match, releases, singlePackage);
  if (!pkg || !ref) return { ready: false, detail: "capability: missing package/capabilityRef", observed };
  const num = capabilityNumber(ref);
  if (!num) return { ready: false, detail: "capability: unparseable capabilityRef (no #NNN)", observed };

  let firstVersion: string | undefined;
  for (const rel of releases) {
    if (!rel || typeof rel.tag !== "string" || typeof rel.body !== "string") continue;
    const version = versionForPackage(rel.tag, pkg, singlePackage, match?.includePrereleases === true);
    if (!version) continue;
    if (!bodyReferences(rel.body, num)) continue;
    if (firstVersion === undefined || cmpSemver(version, firstVersion) < 0) firstVersion = version;
  }
  if (firstVersion === undefined) return { ready: false, detail: `capability #${num} not published in ${pkg} yet`, observed };
  const resolvedArtifact = `${pkg}@${firstVersion}`;
  return { ready: true, detail: `capability #${num} carried by ${resolvedArtifact}`, bind: { resolvedArtifact }, observed };
}

/** The **newest** published SemVer version of `pkg` across `releases` — the target of the gated
 * empirical fallback (decision 5), which installs the latest release and verifies the capability
 * behaviourally when deterministic provenance resolved nothing. PURE / never throws. */
export function newestPublishedVersion(
  pkg: string | undefined,
  releases: readonly GithubRelease[],
  includePrereleases = false,
): string | undefined {
  if (!pkg) return undefined;
  let newest: string | undefined;
  const singlePackage = repoIsSinglePackage(releases);
  for (const rel of releases) {
    if (!rel || typeof rel.tag !== "string") continue;
    const version = versionForPackage(rel.tag, pkg, singlePackage, includePrereleases);
    if (!version) continue;
    if (newest === undefined || cmpSemver(version, newest) > 0) newest = version;
  }
  return newest;
}

/** Parse a raw `gh api .../releases` payload (already JSON-decoded) into the minimal
 * {@link GithubRelease} list the resolver reads. Tolerant: non-array/malformed input yields `[]`,
 * so a bad provenance read degrades to "not ready", never a throw. Draft releases are dropped. Also accepts the `--paginate
 * --slurp` shape — an array whose elements are themselves per-page arrays — flattening one level so
 * releases beyond the first 100 (the true lowest version that first carried a capability) are seen. */
export function parseReleases(payload: unknown): GithubRelease[] {
  if (!Array.isArray(payload)) return [];
  const out: GithubRelease[] = [];
  const push = (r: unknown): void => {
    // A draft release is unpublished (only visible to authenticated readers): it must never count as
    // a published version — not for `capability` provenance, not for the `released` gate (#1495 review).
    if (!isRecord(r) || r.draft === true) return;
    out.push({ tag: str(r.tag_name), body: str(r.body) });
  };
  for (const el of payload) {
    if (Array.isArray(el)) {
      for (const r of el) push(r);
    } else {
      push(el);
    }
  }
  return out;
}

/** Split a `capability` target (`github-releases:owner/repo`) into the provenance source repo. The
 * `github-releases:` scheme prefix is optional — a bare `owner/repo` is accepted too. */
export function parseReleasesTarget(target: string): string {
  const t = target.trim();
  const scheme = "github-releases:";
  return t.startsWith(scheme) ? t.slice(scheme.length).trim() : t;
}

/** Build the `gh api` command that lists a repo's releases (the provenance substrate). `gh` reads
 * its token from the ambient env, exactly like the `github-check` kind — no `credentialEnv`.
 * `--paginate --slurp` walks the FULL release history (not just the first `per_page=100` page), so a
 * repo with >100 releases can still surface the lowest version that first carried a capability;
 * `--slurp` wraps the pages in an outer array that {@link parseReleases} flattens. */
export function githubReleasesCommand(repo: string): string {
  return `gh api --paginate --slurp ${shellQuote(`repos/${repo}/releases?per_page=100`)} -H ${shellQuote("Accept: application/vnd.github+json")}`;
}

// ── PR / merge-state probe (ADR 0005 §2 — lift the merge-loop READ into a first-class probe) ─────

/** A live PR observation, reduced to the fields {@link matchPr} reads. It extends the shared
 * {@link PrState} (so `classifyMergeability` and the merge loop's liveness vocabulary are reused
 * verbatim, never re-derived) and adds `mergedSha`, the merge commit oid a `merged` match binds
 * downstream. Kept separate from I/O — {@link parsePrView} builds it from an already-fetched
 * `gh pr view --json …` payload — so the matcher stays pure/unit-testable, exactly like
 * {@link GithubRelease}. */
export interface PrObservation extends PrState {
  /** The merge commit oid once landed (`gh pr view --json mergeCommit`), else null. */
  readonly mergedSha: string | null;
  /** Count of head checks still in flight (queued/in progress), so a `checks-green` gate never
   * reports green while a run hasn't concluded. Derived via `pendingCheckNames`. */
  readonly pendingChecks: number;
}

/** Parse a raw `gh pr view --json state,mergedAt,mergeStateStatus,statusCheckRollup,isDraft,headRefOid,mergeCommit`
 * payload (already JSON-decoded) into a {@link PrObservation}. Reuses the SAME check-rollup readers
 * as `fetchPrState` (`failingCheckNames`/`allCheckNames`) so a superseded/cancelled run is collapsed
 * identically. Tolerant: a malformed/empty payload yields an all-open, no-checks observation, so a
 * transient read degrades to "not ready" (keep waiting), never a throw. */
export function parsePrView(payload: unknown): PrObservation {
  const j = isRecord(payload) ? payload : {};
  const rollup = Array.isArray(j.statusCheckRollup) ? j.statusCheckRollup : [];
  const names = failingCheckNames(rollup);
  const pending = pendingCheckNames(rollup);
  const merged = str(j.state).toUpperCase() === "MERGED" || str(j.mergedAt).trim() !== "";
  const mergeCommit = isRecord(j.mergeCommit) ? j.mergeCommit : undefined;
  const mergedSha = mergeCommit && str(mergeCommit.oid).trim() !== "" ? str(mergeCommit.oid).trim() : null;
  return {
    merged,
    state: merged ? "merged" : str(j.state).toUpperCase() === "CLOSED" ? "closed" : "open",
    mergeStateStatus: (str(j.mergeStateStatus) || "UNKNOWN").toUpperCase(),
    failingChecks: names.length,
    failingCheckNames: names,
    totalChecks: rollup.length,
    presentCheckNames: allCheckNames(rollup),
    pendingCheckNames: pending,
    checkGateConclusions: checkGateConclusions(rollup),
    checkGateApps: checkGateApps(rollup),
    awaitingRerunCheckNames: awaitingRerunCheckNames(rollup),
    decidedFailingCheckNames: decidedFailingCheckNames(rollup),
    isDraft: j.isDraft === true,
    headRefOid: str(j.headRefOid).trim() || null,
    mergeQueueEntry: null, // readiness probe doesn't read native-queue membership (merge-loop-only signal)
    unresolvedThreads: -1, // …nor the review-threads probe (merge-stage-only signal, #921) → unprobed
    mergedSha,
    pendingChecks: pending.length,
  };
}

/** pr readiness (ADR 0005 §2): does the observed PR satisfy the declared `match.prState`
 * (default `merged`)? PURE — it operates on an already-fetched {@link PrObservation} and NEVER
 * throws, so a transient/garbled read is simply "not ready yet". A `merged` match binds the merge
 * commit as `{ mergedSha }` (mirroring the `capability` kind's `resolvedArtifact` bind) so a
 * downstream edge can pin the exact landed commit. The merge ACTION stays in the merge-loop node
 * body — this kind only OBSERVES. */
export function matchPr(match: ProbeMatch | undefined, pr: PrObservation): ProbeResult {
  const want: PrCondition = match?.prState ?? "merged";
  switch (want) {
    case "ready": {
      // draft→ready: a non-draft PR (already-merged PRs are non-draft too, so they also satisfy it).
      const ready = !pr.isDraft;
      return { ready, detail: `pr ${ready ? "ready (not draft)" : "still draft"}` };
    }
    case "merged": {
      if (!pr.merged) return { ready: false, detail: "pr not merged yet" };
      const bind = pr.mergedSha ? { mergedSha: pr.mergedSha } : undefined;
      return { ready: true, detail: `pr merged${pr.mergedSha ? ` (${pr.mergedSha})` : ""}`, bind };
    }
    case "mergeable": {
      const m = classifyMergeability(pr);
      const ready = m === "ready";
      return { ready, detail: `pr mergeability ${m}` };
    }
    case "checks-green": {
      // Required checks green: at least one head run exists, none failing, AND none still in flight.
      // A queued/in-progress run has no failing conclusion, so counting only `failingChecks` would
      // report green while checks are still running — `pendingChecks` closes that gap. `failingChecks
      // < 0` is token mode (checks unenumerable) — stay conservative (not ready), never falsely green.
      const ready = pr.failingChecks === 0 && pr.pendingChecks === 0 && pr.totalChecks > 0;
      const detail =
        pr.totalChecks < 0
          ? "pr checks unenumerable (not ready)"
          : pr.totalChecks === 0
            ? "pr no checks yet"
            : pr.failingChecks > 0
              ? `pr checks ${pr.failingChecks} failing`
              : pr.pendingChecks > 0
                ? `pr checks ${pr.pendingChecks} pending`
                : "pr checks green";
      return { ready, detail };
    }
    case "released":
      // Needs a release read on top of the PR view — {@link probeReleased} owns it; the pure matcher
      // alone can only say whether the precondition (merged) holds.
      return { ready: false, detail: pr.merged ? "pr merged; release containment not checked (not ready)" : "pr not merged yet (released)" };
  }
}

/** The `gh api` compare command: is `head` (a release tag) ahead of / identical to `base` (a commit)? */
export function compareCommand(repo: string, base: string, head: string): string {
  return `gh api ${shellQuote(`repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`)} --jq .status`;
}

/** pr `released` readiness (issue #1493): the PR merged AND the NEWEST `match.package` release tag of
 * the PR's repo contains the merge commit (`compare` status `ahead`/`identical`). A merged PR with no
 * merge commit, or a probe with no `match.package`, can never become ready, so it raises
 * {@link ProbeUnobservableError} at once rather than waiting out the timeout. A transient read failure
 * is not-ready. */
export async function probeReleased(
  match: ProbeMatch,
  pr: PrObservation,
  repo: string,
  exec: ProbeExec,
  env: Record<string, string | undefined>,
): Promise<ProbeResult> {
  const pkg = (match.package ?? "").trim();
  if (pkg === "") throw new ProbeUnobservableError("pr: cannot observe target — prState 'released' needs match.package");
  if (!pr.merged) return { ready: false, detail: "pr not merged yet (released)" };
  if (!pr.mergedSha) throw new ProbeUnobservableError("pr: cannot observe target — merged PR has no merge commit");
  const out = await exec.run(githubReleasesCommand(repo), env);
  if (out.code !== 0) return ghReadFailure("pr", out);
  const releases = parseReleases(parseJson(out.stdout));
  const pre = match.includePrereleases === true;
  const version = newestPublishedVersion(pkg, releases, pre);
  const singlePackage = repoIsSinglePackage(releases);
  const tag = version === undefined ? undefined : releases.find((r) => versionForPackage(r.tag, pkg, singlePackage, pre) === version)?.tag;
  if (tag === undefined) return { ready: false, detail: `pr merged (${pr.mergedSha}); no ${pkg} release yet (not ready)` };
  const cmp = await exec.run(compareCommand(repo, pr.mergedSha, tag), env);
  if (cmp.code !== 0) return ghReadFailure("pr", cmp);
  const status = cmp.stdout.trim().replace(/^"|"$/g, "");
  const ready = status === "ahead" || status === "identical";
  return ready
    ? { ready, detail: `pr released in ${tag}`, bind: { mergedSha: pr.mergedSha, releasedTag: tag } }
    : { ready, detail: `pr merged (${pr.mergedSha}); newest ${pkg} release ${tag} is ${status || "unknown"} (not ready)` };
}

/** Split a PR reference into its repo + numeric PR number, or `null` when it is not one (so
 * `parseProbe` can reject a never-resolvable target loudly). A THIN ADAPTER over the canonical
 * {@link parsePr} (`app/prParse.ts`) — the single PR-shape grammar — so every surface agrees on what a PR
 * reference is: `owner/repo#N` or a GitHub PR URL (`https://github.com/owner/repo/pull/N`). The agent
 * contract tells producers to return "a URL or `owner/repo#N`" and the converge-merge connector accepts
 * both; a second, stricter regex here made the downstream `wait[pr merged]` incident on a URL (#856).
 * An `@N` form is still NOT a PR (`owner/repo@<ref>` is the repo-ref syntax, `parseRepoRef`). */
export function parsePrTarget(target: string): { repo: string; number: string } | null {
  const pr = parsePr(target);
  return pr ? { repo: pr.repo, number: String(pr.number) } : null;
}

/** Split an epic probe target into its canonical planKey, or `null` when it is not one. Unlike
 * {@link parsePrTarget} this accepts ONLY the canonical `owner/repo#<number>` key shape — never a
 * GitHub URL. An epic probe is keyed by the durable lineage root (`owner/repo#N`, the epic issue's
 * planKey, issue #568), and the lineage read-model stores roots in exactly that shape: admitting a
 * URL here (via `parsePr`'s wider grammar) would let `probeOnce` query `/lineage?root=<the URL>`,
 * which matches no root, so the probe could only time out instead of failing loudly at submission
 * (#857). Derived from the canonical {@link parsePr} (no second grammar): a URL-shaped input parses
 * fine there, so it is rejected by shape, not by a stricter regex. */
export function parsePlanKey(target: string): { planKey: string } | null {
  const pr = parsePr(target);
  // Canonical-key discriminator: `pr.prKey === target.trim()` proves the value ROUND-TRIPS through
  // `parsePr` to EXACTLY the submitted string, which only the bare `owner/repo#N` shorthand does — a
  // URL parses to a *different* prKey (`…/pull/7` → `o/r#7`), so it is rejected by shape. No extra
  // slash-count check is needed: the shorthand branch's repo capture is now exactly one `/`
  // (`[^/#]+/[^/#]+`, #857 review), so a URL-shaped/multi-slash value no longer parses at all and the
  // round-trip test alone is the discriminator. The legitimate `owner/github.com#42` (a repo
  // literally named `github.com`, one slash) still round-trips.
  return pr && pr.prKey === target.trim() ? { planKey: pr.prKey } : null;
}

/** Build the `gh pr view` command that reads a PR's merge-state fields. `gh` reads its token from the
 * ambient env (like `github-check`/`capability`) — no `credentialEnv`. */
export function prViewCommand(repo: string, number: string): string {
  return `gh pr view ${shellQuote(number)} --repo ${shellQuote(repo)} --json ${shellQuote("state,mergedAt,mergeStateStatus,statusCheckRollup,isDraft,headRefOid,mergeCommit")}`;
}

/** The GraphQL page query backing {@link enrichPrViewEvents}, as a single-quoted shell argument.
 * Mirrors the merge loop's enrichment (`enrichRollupEvents` in `app/github.ts`) but runs through the
 * probe's injected {@link ProbeExec} so the readiness path stays host-agnostic and unit-testable. */
function prCheckEventsQuery(): string {
  return CHECK_EVENTS_QUERY;
}

/** Enrich a `pr`-probe rollup with each run's triggering event, through the probe's injected
 * executor. The `gh pr view --json statusCheckRollup` read omits `event`, so without this the
 * readiness path groups by name alone and a green `push` run hides a red required `pull_request` run
 * of the same name — `checks-green` then reports ready while the PR run is red (PR #957 review).
 * Pages `statusCheckRollup.contexts` to exhaustion and pins the read to the rollup's head SHA
 * (aborting the stamp when the head moved between the two reads), exactly like the merge loop's
 * `enrichRollupEvents`. Never throws: any transport/parse failure leaves the rollup event-less. */
async function enrichPrViewEvents(
  exec: ProbeExec,
  env: Record<string, string | undefined>,
  repo: string,
  number: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const j = payload;
  if (!Array.isArray(j.statusCheckRollup) || j.statusCheckRollup.length === 0) return;
  const rollup = j.statusCheckRollup;
  const headSha = typeof j.headRefOid === "string" ? j.headRefOid : "";
  const [owner, name] = repo.split("/");
  const nodes: unknown[] = [];
  let after: string | null = null;
  for (;;) {
    const args = [
      "api",
      "graphql",
      "-f",
      `query=${prCheckEventsQuery()}`,
      "-f",
      `o=${owner}`,
      "-f",
      `r=${name}`,
      "-F",
      `n=${number}`,
    ];
    if (after !== null) args.push("-f", `after=${after}`);
    const command = `gh ${args.map(shellQuote).join(" ")}`;
    const out = await exec.run(command, env);
    if (out.code !== 0) return; // a transport hiccup leaves the rollup event-less (name-only gates)
    const page = parseJson(out.stdout);
    if (!isRecord(page)) return;
    const data = isRecord(page.data) ? page.data : undefined;
    const repository = data && isRecord(data.repository) ? data.repository : undefined;
    const pullRequest = repository && isRecord(repository.pullRequest) ? repository.pullRequest : undefined;
    const commits = pullRequest && isRecord(pullRequest.commits) ? pullRequest.commits : undefined;
    const firstCommit = commits && Array.isArray(commits.nodes) ? commits.nodes[0] : undefined;
    const commit = isRecord(firstCommit) && isRecord(firstCommit.commit) ? firstCommit.commit : undefined;
    if (!isRecord(commit)) return;
    // Head-pin: the rollup came from the earlier `gh pr view`; if the head moved since, these
    // contexts belong to a different head — stamping them would join events across heads.
    const oid = typeof commit.oid === "string" ? commit.oid : "";
    if (headSha !== "" && oid !== "" && oid !== headSha) return;
    const rollupObj = isRecord(commit.statusCheckRollup) ? commit.statusCheckRollup : undefined;
    const contexts = rollupObj && isRecord(rollupObj.contexts) ? rollupObj.contexts : undefined;
    if (contexts === undefined) return;
    if (Array.isArray(contexts.nodes)) nodes.push(...contexts.nodes);
    const pageInfo = isRecord(contexts.pageInfo) ? contexts.pageInfo : undefined;
    const endCursor = pageInfo && typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : "";
    if (pageInfo?.hasNextPage !== true || endCursor === "") break;
    after = endCursor;
  }
  applyRollupEvents(rollup, nodes);
}

// ── Epic / plan-fanout probe (issue #568 — gate a graph on an epic reaching "fully merged") ──────

/** A live epic (plan-fanout) observation, reduced to the fields {@link matchEpic} reads. An nwf epic
 * fans out many slice PRs across waves, so "fully merged" is an AGGREGATE, read from the app's own
 * lineage read-model (`/lineage?root=<planKey>`, {@link parseEpicLineage}) rather than any single PR.
 * `stage`/`active` are the lineage thread's already-derived frontier: an epic reaches `stage:"merged"`
 * (and `active:false`) EXACTLY when every opened slice landed (`app/lineage.ts`), while a
 * failed/abandoned/mixed epic settles on `abandoned`/`resolved` — never `merged` — so it never goes
 * ready and the bounded wait routes to `onTimeout`. Kept separate from I/O so the matcher stays
 * pure/unit-testable, exactly like {@link PrObservation}. */
export interface EpicObservation {
  /** Whether the planKey resolved to a known lineage thread at all (an as-yet-unknown/never-started
   * epic yields `present:false` → not ready, keep waiting). */
  readonly present: boolean;
  /** The lineage thread's derived frontier stage (e.g. `converging`, `merged`, `resolved`). */
  readonly stage: string;
  /** Whether the arc still has an active frontier (false once every stage has settled). */
  readonly active: boolean;
  /** Count of slice PRs on the epic — bound downstream as a fact (parity with the `pr` kind's
   * `mergedSha`), so a consumer can pin how many PRs the epic landed. */
  readonly prCount: number;
  /** The lineage thread's root kind (`epic` for a plan-fanout epic, `feature`/`pr`/… otherwise; `""`
   * when absent). A known plan-fanout epic must satisfy the AGGREGATE — never the GitHub issue fallback. */
  readonly kind: string;
}

/** Parse a raw `/lineage?root=<planKey>` response (already JSON-decoded) into an {@link EpicObservation}
 * for `planKey`. The endpoint returns the Camunda list envelope `{ items: [thread], page }` (or
 * `items: []` for an unknown root) — see `operations/getLineage.ts` + `app/apiShape.ts`; this reads
 * the item whose `rootRequestKey` matches `planKey`. Tolerant: a malformed/empty payload yields an
 * absent observation, so a transient read degrades to "not ready" (keep waiting), never a throw. */
export function parseEpicLineage(payload: unknown, planKey: string): EpicObservation {
  const j = isRecord(payload) ? payload : {};
  const threads = Array.isArray(j.items) ? j.items : [];
  const key = planKey.trim();
  const thread = threads.find((t) => isRecord(t) && str(t.rootRequestKey).trim() === key);
  if (!isRecord(thread)) return { present: false, stage: "", active: false, prCount: 0, kind: "" };
  const prCount = num(thread.prCount);
  return {
    present: true,
    stage: str(thread.stage).trim().toLowerCase(),
    active: thread.active === true,
    prCount: typeof prCount === "number" ? prCount : 0,
    kind: str(thread.kind).trim().toLowerCase(),
  };
}

/** epic readiness (issue #568): does the observed epic satisfy the declared `match.epicState`
 * (default `merged`)? PURE — it operates on an already-fetched {@link EpicObservation} and NEVER
 * throws, so a transient/garbled read is simply "not ready yet". "Fully merged" means the lineage
 * thread settled on `stage:"merged"` — every opened slice landed. A failed/abandoned/mixed epic
 * settles on another terminal (`abandoned`/`resolved`/`converged`), so it stays not-ready and the
 * bounded wait routes to `onTimeout` rather than hanging. A `merged` match binds `{ prCount }` so a
 * downstream edge can pin how many slice PRs the epic landed (parity with the `pr` kind's
 * `mergedSha`). Both `merged` and `done` map to the same "fully merged" terminal. */
export function matchEpic(match: ProbeMatch | undefined, epic: EpicObservation): ProbeResult {
  const want: EpicCondition = match?.epicState ?? "merged";
  if (!epic.present) return { ready: false, detail: `epic (${want}): planKey not observed yet (not ready)` };
  if (epic.stage === "merged" && !epic.active) {
    return { ready: true, detail: `epic fully merged (${epic.prCount} slices)`, bind: { prCount: String(epic.prCount) } };
  }
  const settled = !epic.active;
  return {
    ready: false,
    detail: settled
      ? `epic settled on '${epic.stage}' (not fully merged) — routing via onTimeout`
      : `epic in flight (stage '${epic.stage || "unknown"}', not merged yet)`,
    observed: `stage=${epic.stage || "unknown"} active=${epic.active} prCount=${epic.prCount}`,
  };
}

/** Build the `gh issue view` command reading an issue's closure state (#992) — extended with
 * `closedByPullRequestsReferences` so the ONE issue-state reader also serves the `issue` kind's
 * `closed-by-pr-merged` condition (#997): the `issue` probe and the `epic` kind's GitHub fallback
 * share this command rather than adding a parallel reader. `gh` reads its token from the ambient
 * env, like the `pr` kind. */
export function issueViewCommand(repo: string, number: string): string {
  return `gh issue view ${shellQuote(number)} --repo ${shellQuote(repo)} --json ${shellQuote("state,stateReason,closedByPullRequestsReferences")}`;
}

/** issue readiness (issue #997): does the observed issue satisfy the declared `match.issueState`
 * (default `completed`)? PURE — it operates on an already-fetched `gh issue view` payload and NEVER
 * throws, so a failed/garbled `gh` read is simply "not ready yet" (the bounded wait routes to
 * `onTimeout`). Reads GitHub truth ONLY (never nwf lineage), so the gate opens however the issue
 * landed (nwf, Mergify, a human).
 *
 * `closed-by-pr-merged` additionally requires at least one MERGED PR in
 * `closedByPullRequestsReferences` and binds it as `{ closingPr: "owner/repo#N" }` — a `pr`-typed fact a
 * downstream `wait[pr]`/agent consumes, mirroring how the canonical
 * `agent → connector[converge] → wait[pr]` shape hands its PR on. The repo half is the reference's
 * OWN repository (a closing PR may be cross-repo), falling back to `targetRepo`. Each reference's
 * `state` is NOT in the CLI payload — {@link probeOnce} enriches it before matching. */
export function matchIssue(match: ProbeMatch | undefined, payload: unknown, targetRepo?: string): ProbeResult {
  const want: IssueCondition = match?.issueState ?? "completed";
  const j = isRecord(payload) ? payload : {};
  const state = str(j.state).trim().toUpperCase();
  const reason = str(j.stateReason).trim().toUpperCase();
  const closed = state === "CLOSED";
  const completed = closed && reason === "COMPLETED";
  const base = `issue state=${state || "unknown"} reason=${reason || "none"}`;
  switch (want) {
    case "closed":
      return closed
        ? { ready: true, detail: `issue closed (${reason || "no reason"}) on GitHub` }
        : { ready: false, detail: `${base} (not closed)` };
    case "completed":
      return completed
        ? { ready: true, detail: "issue closed as completed on GitHub" }
        : { ready: false, detail: `${base} (not closed-completed)` };
    case "closed-by-pr-merged": {
      if (!completed) return { ready: false, detail: `${base} (not closed-completed)` };
      const merged = mergedClosingPr(j, targetRepo);
      if (merged === null) {
        return { ready: false, detail: `${base} (no merged closing PR observed)` };
      }
      return { ready: true, detail: `issue closed by merged PR ${merged}`, bind: { closingPr: merged } };
    }
  }
}

/** The first MERGED PR in a `gh issue view` payload's `closedByPullRequestsReferences`, rendered as
 * the canonical `owner/repo#N` fact (the reference's own repository or `/pull/` URL, falling back
 * to `targetRepo`). Returns null when no reference is MERGED. PURE /
 * tolerant — a malformed references list simply yields null (not ready). */
function mergedClosingPr(j: Record<string, unknown>, targetRepo: string | undefined): string | null {
  for (const r of closingRefs(j)) {
    if (str(r.state).trim().toUpperCase() !== "MERGED") continue;
    const ref = closingRefTarget(r, targetRepo);
    if (ref !== null) return `${ref.repo}#${ref.number}`;
  }
  return null;
}

/** The record-shaped entries of a `gh issue view` payload's `closedByPullRequestsReferences`. */
function closingRefs(j: Record<string, unknown>): Record<string, unknown>[] {
  const refs = Array.isArray(j.closedByPullRequestsReferences) ? j.closedByPullRequestsReferences : [];
  return refs.filter(isRecord);
}

/** The `owner/repo` + number of ONE closing-PR reference. A closing PR may live in a DIFFERENT repo
 * than its issue, so the reference's OWN repo wins (its `repository{owner{login},name}` — the shape
 * the `gh` CLI emits — else its `/pull/` URL); the issue's `targetRepo` is only a fallback. */
function closingRefTarget(r: Record<string, unknown>, targetRepo: string | undefined): { repo: string; number: number } | null {
  const number = num(r.number);
  if (number === undefined) return null;
  const rr = isRecord(r.repository) ? r.repository : undefined;
  const owner = rr && isRecord(rr.owner) ? str(rr.owner.login).trim() : "";
  const name = rr ? str(rr.name).trim() : "";
  const repo = (owner && name ? `${owner}/${name}` : "") || repoFromPrUrl(str(r.url)) || (targetRepo ?? "").trim();
  return repo === "" ? null : { repo, number };
}

/** The read of ONE PR's state, used to enrich `closedByPullRequestsReferences` — the `gh issue view`
 * CLI selects only identity/URL/repository for those references, never `state`. */
export function prStateCommand(repo: string, number: string): string {
  return `gh pr view ${shellQuote(number)} --repo ${shellQuote(repo)} --json ${shellQuote("state")}`;
}

/** Fill in each closing reference's `state` by reading the PR itself (the CLI payload never carries
 * it — #1000 review). Mutates `payload` in place. A failed/garbled read leaves that reference
 * state-less (not MERGED → not ready), never a throw. */
async function enrichClosingPrStates(
  exec: ProbeExec,
  env: Record<string, string | undefined>,
  payload: unknown,
  issueRepo: string,
): Promise<boolean> {
  if (!isRecord(payload)) return false;
  let complete = true;
  for (const r of closingRefs(payload)) {
    if (str(r.state).trim() !== "") continue;
    const ref = closingRefTarget(r, issueRepo);
    if (ref === null) {
      complete = false;
      continue;
    }
    const out = await exec.run(prStateCommand(ref.repo, String(ref.number)), env);
    const pr = out.code === 0 ? parseJson(out.stdout) : undefined;
    if (isRecord(pr) && str(pr.state).trim() !== "") r.state = str(pr.state);
    else complete = false;
  }
  return complete;
}

/** The `gh pr view` read of the issues a PR declares it closes (issue #1884). */
export function prClosingIssuesCommand(repo: string, number: string): string {
  return `gh pr view ${shellQuote(number)} --repo ${shellQuote(repo)} --json ${shellQuote("closingIssuesReferences")}`;
}

/** The outcome of looking for a merged PR that replaced a closed-unmerged one (issue #1884). */
export type ReplacementLookup =
  | { kind: "found"; ref: string; repo: string; pr: PrObservation }
  | { kind: "none" }
  | { kind: "unreadable"; detail: string };

/** Issue #1884: the awaited PR was closed unmerged. Look for a MERGED PR that closed one of the issues
 * the closed PR referenced — the replacement that delivered the same scope. A failed or garbled GitHub
 * read is `unreadable` (keep waiting), never `none`: an unreadable response is not proof that no
 * replacement exists. */
export async function findMergedReplacement(
  exec: ProbeExec,
  env: Record<string, string | undefined>,
  repo: string,
  number: string,
): Promise<ReplacementLookup> {
  const out = await exec.run(prClosingIssuesCommand(repo, number), env);
  if (out.code !== 0) return { kind: "unreadable", detail: "gh pr view (closing issues) failed" };
  const j = parseJson(out.stdout);
  if (!isRecord(j) || !Array.isArray(j.closingIssuesReferences)) return { kind: "unreadable", detail: "closing issues read malformed" };
  for (const raw of j.closingIssuesReferences) {
    // A malformed entry is an unreadable response, not proof of "no replacement" (#1885 review).
    if (!isRecord(raw)) return { kind: "unreadable", detail: "closing issue entry malformed" };
    const n = Number(raw.number);
    if (!Number.isInteger(n) || n <= 0) return { kind: "unreadable", detail: "closing issue entry has no number" };
    const r = isRecord(raw.repository) ? raw.repository : undefined;
    const owner = r && isRecord(r.owner) ? str(r.owner.login).trim() : "";
    const name = r ? str(r.name).trim() : "";
    const issueRepo = owner !== "" && name !== "" ? `${owner}/${name}` : repo;
    const iv = await exec.run(issueViewCommand(issueRepo, String(n)), env);
    if (iv.code !== 0) return { kind: "unreadable", detail: `gh issue view ${issueRepo}#${n} failed` };
    const payload = parseJson(iv.stdout);
    if (!isRecord(payload) || str(payload.state).trim() === "" || !Array.isArray(payload.closedByPullRequestsReferences)) {
      return { kind: "unreadable", detail: `issue ${issueRepo}#${n} read malformed` };
    }
    if (!matchIssue({ issueState: "completed" }, payload).ready) continue;
    if (!(await enrichClosingPrStates(exec, env, payload, issueRepo))) {
      return { kind: "unreadable", detail: `closing PR state read for ${issueRepo}#${n} failed` };
    }
    const m = matchIssue({ issueState: "closed-by-pr-merged" }, payload, issueRepo);
    const closing = m.bind?.closingPr;
    if (!m.ready || closing === undefined) continue;
    const target = parsePrTarget(closing);
    if (!target || (target.repo === repo && target.number === number)) continue;
    const pv = await exec.run(prViewCommand(target.repo, target.number), env);
    if (pv.code !== 0) return { kind: "unreadable", detail: `gh pr view ${closing} failed` };
    const pj = parseJson(pv.stdout);
    if (!isRecord(pj) || str(pj.state).trim() === "") return { kind: "unreadable", detail: `pr ${closing} read malformed` };
    const obs = parsePrView(pj);
    if (!obs.merged) continue;
    return { kind: "found", ref: closing, repo: target.repo, pr: obs };
  }
  return { kind: "none" };
}

/** The `owner/repo` of a GitHub PR URL (`https://github.com/owner/repo/pull/N`), else "". */
function repoFromPrUrl(url: string): string {
  const m = /github\.com\/([^/]+\/[^/]+)\/pull\/\d+/.exec(url.trim());
  return m ? m[1] : "";
}

/** GitHub-truth "landed" check for an issue (#992): ready EXACTLY when the issue is CLOSED with
 * `stateReason: COMPLETED` — independent of who/what closed it (nwf, Mergify, a human). A thin
 * adapter over the ONE issue-state matcher ({@link matchIssue} with the `completed` condition), so
 * the `epic` fallback and the first-class `issue` kind (#997) can never drift on what "closed" means.
 * PURE; a malformed payload is simply not ready. A NOT_PLANNED closure never counts as landed. */
export function matchIssueClosed(payload: unknown): ProbeResult {
  const r = matchIssue({ issueState: "completed" }, payload);
  return r.ready ? { ready: true, detail: "issue closed as completed on GitHub (landed outside nwf lineage)" } : r;
}

/** Build the app's lineage read-model URL for an epic's `planKey`. The app mounts its OpenAPI paths
 * under `/app/api` (mirroring `abandonUrl`/`blackboardUrl` in `app/blackboard.ts`), and `?root=`
 * accepts a `plan_key`. `base` is the ONE `NANO_WORKFORCE_BASE_URL` env contract (never a second
 * name), read through the typed schema — so an epic gate is observed over the SAME reachable base a
 * remote fleet already uses for the abandon/blackboard hooks. */
export function epicLineageUrl(planKey: string, base: string): string {
  const b = base.trim().replace(/\/+$/, "") || readEnvOr("NANO_WORKFORCE_BASE_URL");
  return `${b}/app/api/lineage?root=${encodeURIComponent(planKey.trim())}`;
}


/** A valid GitHub `owner/repo` slug: both segments are restricted to the characters GitHub itself
 * allows (alphanumerics, `-`, `_`, `.`). `parseIssue`'s shorthand branch matches `[^#]+` for the
 * slug, so it would otherwise admit shell metacharacters (`;`, `$( )`, backticks, spaces) that get
 * interpolated verbatim into the `command` probe's `exec` string (and the `capability` target).
 * Constraining the slug here shuts that injection surface for the whole `blockedOn` desugaring. */
export const GITHUB_SLUG = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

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
  const ref = dependencyRefOfIssueStateCommand(target);
  return ref ? `${ref.repo}#${ref.number}` : null;
}

function dependencyRefOfIssueStateCommand(target: string): { repo: string; number: number } | null {
  const t = target.trim();
  if (!t.startsWith(ISSUE_STATE_PREFIX) || !t.endsWith(ISSUE_STATE_SUFFIX)) return null;
  const path = t.slice(ISSUE_STATE_PREFIX.length, t.length - ISSUE_STATE_SUFFIX.length);
  const cut = path.lastIndexOf("/issues/");
  if (cut < 0) return null;
  const repo = path.slice(0, cut);
  const number = Number(path.slice(cut + "/issues/".length));
  if (!GITHUB_SLUG.test(repo) || !Number.isSafeInteger(number) || number <= 0) return null;
  return issueStateCommand(repo, number) === t ? { repo, number } : null;
}

/** HTTP statuses that mean the dependency can NEVER be read with this credential (bad/insufficient
 * token, or the issue is invisible/absent) — retrying cannot help. 403 is excluded: GitHub also uses it for
 * a (transient) rate limit, so it stays not-ready and retries within the bounded wait. */
/** The shell's "command not found" exit — the ONLY gh failure that means the CLI is absent. */
const GH_ABSENT_EXIT = 127;

const PERMANENT_READ_FAILURES = new Set([401, 404, 410]);

/** The `blockedOn` dependency read when the `gh` command failed (issue #1147 review): a token-only
 * deployment has no `gh` CLI, so read the SAME issue/PR state over the REST token transport. Dependency
 * ordering must never permanently block dispatch: when the read is IMPOSSIBLE (no token, or a permanent
 * 401/404) the probe fails OPEN — ready, with a detail the worker logs — so the run proceeds. This
 * applies to dependency ordering ONLY; merge gates never route through here. A transient failure
 * (network, 5xx, rate limit — including an installed `gh` that exits non-127 with no token) stays not-ready so the bounded wait retries it. */
async function dependencyStateViaToken(
  dep: { repo: string; number: number },
  exec: ProbeExec,
  env: Record<string, string | undefined>,
  ghAbsent: boolean,
): Promise<ProbeResult> {
  const handle = `${dep.repo}#${dep.number}`;
  const token = readEnvOr("GITHUB_TOKEN", "", env);
  if (token === "") {
    // gh IS installed but failed (network blip, 5xx, rate limit, sandbox denial): transient — the
    // default deployment authenticates gh from its own login with no GITHUB_TOKEN, so failing open
    // here would release the gate before the upstream merges. Only a genuinely absent gh is impossible.
    if (!ghAbsent) return { ready: false, detail: `dependency ${handle}: gh read failed (not ready)` };
    return { ready: true, failOpen: true, detail: `dependency ${handle}: unreadable (gh failed, no GITHUB_TOKEN) — proceeding without dependency ordering (fail open)` };
  }
  const resp = await exec.httpGet(`https://api.github.com/repos/${dep.repo}/issues/${dep.number}`, {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
  });
  if (PERMANENT_READ_FAILURES.has(resp.status)) {
    return { ready: true, failOpen: true, detail: `dependency ${handle}: unreadable (HTTP ${resp.status}) — proceeding without dependency ordering (fail open)` };
  }
  if (resp.status < 200 || resp.status >= 300) return { ready: false, detail: `dependency ${handle}: read HTTP ${resp.status} (not ready)` };
  const j = parseJson(resp.body);
  if (!isRecord(j)) return { ready: false, detail: `dependency ${handle}: malformed read (not ready)` };
  // Same semantics as the `gh` jq: a closed ISSUE or a MERGED PR; never an open/abandoned PR.
  const pr = j.pull_request;
  const closed = isRecord(pr) ? typeof pr.merged_at === "string" && pr.merged_at !== "" : j.state === "closed";
  return { ready: closed, detail: `dependency ${handle}: ${closed ? "closed/merged" : "open"} (token transport)${closed ? "" : " (not ready)"}` };
}

// ── Single probe attempt (does I/O via the injected {@link ProbeExec}) ──────────────────────────

/** Run ONE probe attempt for `probe`, resolving any credential from the typed env-contract and
 * dispatching to the kind's matcher. Read-only and idempotent, so a re-run (worker restart) is
 * safe. A thrown I/O error is caught by the caller (the poll loop) and treated as "not ready yet".
 */
export async function probeOnce(
  probe: ReadinessProbe,
  exec: ProbeExec,
  env: Record<string, string | undefined> = process.env,
): Promise<ProbeResult> {
  const credential = credentialFor(probe, env);
  switch (probe.kind) {
    case "http": {
      const headers: Record<string, string> = { accept: "*/*" };
      if (credential) headers.authorization = `Bearer ${credential}`;
      return matchHttp(probe.match, await exec.httpGet(probe.target, headers));
    }
    case "command": {
      const dep = dependencyRefOfIssueStateCommand(probe.target);
      if (dep !== null && exec.readDependencyState !== undefined) {
        // #1509: the batched in-process read prints exactly what the command's jq would.
        const state = await exec.readDependencyState(dep.repo, dep.number).catch(() => null);
        if (state !== null) return matchCommand(probe.match, { code: 0, stdout: state, stderr: "" });
      }
      const out = await exec.run(probe.target, env);
      if (dep === null || out.code === 0) return matchCommand(probe.match, out);
      return dependencyStateViaToken(dep, exec, env, out.code === GH_ABSENT_EXIT);
    }
    case "npm":
      return matchNpm(probe.match, probe.target, await exec.run(npmCommand(probe.target), env));
    case "github-check": {
      const { repo, ref } = parseRepoRef(probe.target);
      const out = await exec.run(githubCheckCommand(repo, ref), env);
      // A check-runs 404 can be a ref not pushed YET, so github-check never raises — but it does say why.
      if (out.code !== 0) return { ready: false, detail: `github-check: gh api failed: ${commandErrorSummary(out)} (not ready)` };
      return matchGithubCheck(probe.match, parseJson(out.stdout));
    }
    case "capability": {
      const repo = parseReleasesTarget(probe.target);
      const out = await exec.run(githubReleasesCommand(repo), env);
      if (out.code !== 0) return ghReadFailure("capability", out);
      return matchCapability(probe.match, parseReleases(parseJson(out.stdout)));
    }
    case "pr": {
      const ref = parsePrTarget(probe.target);
      // By the time a wait runs, its upstream fact has been emitted (or not): a blank or still-unresolved
      // `<node>.<fact>` target can never become observable, so raise it now (issue #1493) instead of
      // reporting not-ready until the multi-day timeout.
      if (!ref) throw new ProbeUnobservableError(`pr: cannot observe target — '${probe.target.trim() || "<empty>"}' is not a PR reference (unresolved upstream fact?)`);
      const out = await exec.run(prViewCommand(ref.repo, ref.number), env);
      if (out.code !== 0) return { ready: false, detail: "pr: gh pr view failed (not ready)" };
      const payload = parseJson(out.stdout);
      if (!isRecord(payload)) return matchPr(probe.match, parsePrView(payload));
      // Normalise each run's triggering event BEFORE parsing (PR #957 review): the `gh pr view`
      // rollup omits `event`, so an un-enriched read groups by name alone and a green `push` run
      // hides a red required `pull_request` run of the same name — `checks-green` would report
      // ready while the PR run is red. Shared transport logic with the merge loop, over the
      // injected executor.
      await enrichPrViewEvents(exec, env, ref.repo, ref.number, payload);
      let pr = parsePrView(payload);
      let prRepo = ref.repo;
      let replacementPr: string | null = null;
      const want = probe.match?.prState ?? "merged";
      if (pr.state === "closed" && (want === "merged" || want === "released")) {
        // Issue #1884: the awaited PR was closed WITHOUT merging. Polling it can never go green, so
        // either adopt the merged PR that closed its issue (a replacement) or raise it now.
        const replacement = await findMergedReplacement(exec, env, ref.repo, ref.number);
        if (replacement.kind === "unreadable") return { ready: false, detail: `pr: ${replacement.detail} (not ready)` };
        if (replacement.kind === "none") {
          throw new ProbeUnobservableError(
            `pr: awaited PR ${ref.repo}#${ref.number} was closed without merging and no merged replacement PR closed its issue — ` +
              "bind a replacement PR, reopen it and retry to keep waiting, or cancel the run",
          );
        }
        pr = replacement.pr;
        prRepo = replacement.repo;
        replacementPr = replacement.ref;
      }
      const res = want === "released" ? await probeReleased(probe.match ?? { prState: "released" }, pr, prRepo, exec, env) : matchPr(probe.match, pr);
      if (!res.ready) return res;
      // Issue #1887: a ready `pr` wait binds the PR it actually observed under the dedicated `closingPr`
      // name (the one a `pr`-typed wait emit is sourced from) — the awaited PR itself, or the adopted
      // replacement when the awaited one closed unmerged — so the delivery graph keeps the replacement as
      // its bound pr fact instead of the dead original.
      if (replacementPr === null) return { ...res, bind: { ...(res.bind ?? {}), closingPr: `${ref.repo}#${ref.number}` } };
      return {
        ...res,
        detail: `${res.detail} via replacement ${replacementPr} (awaited ${ref.repo}#${ref.number} closed unmerged)`,
        bind: { ...(res.bind ?? {}), pr: replacementPr, closingPr: replacementPr },
      };
    }
    case "issue": {
      // GitHub truth only (never nwf lineage) — the gate opens however the issue landed (nwf,
      // Mergify, a human). A fact-bound target that is still unresolved (`<node>.<fact>`) is not a
      // literal issue ref, so treat it as "not ready" and keep waiting rather than issue a malformed
      // request. A failed/garbled `gh` read is "not ready" (the bounded wait routes to `onTimeout`),
      // never a throw.
      const ref = parseIssue(probe.target);
      if (!ref) return { ready: false, detail: "issue: unparseable/unresolved target (not ready)" };
      const out = await exec.run(issueViewCommand(ref.repo, String(ref.number)), env);
      if (out.code !== 0) return { ready: false, detail: "issue: gh issue view failed (not ready)" };
      const payload = parseJson(out.stdout);
      if ((probe.match?.issueState ?? "completed") === "closed-by-pr-merged" && matchIssue({ issueState: "completed" }, payload).ready) {
        await enrichClosingPrStates(exec, env, payload, ref.repo);
      }
      return matchIssue(probe.match, payload, ref.repo);
    }
    case "epic": {
      // "Fully merged" is the app's AGGREGATE, not a GitHub read — observe it over the app's own
      // lineage read-model (level-triggered, same poll machinery as `pr`). A fact-bound target that is
      // still unresolved (`<node>.<fact>`) is not a literal planKey, so treat it as "not ready" and
      // keep waiting rather than issue a malformed request. Key the read (and the thread match) by the
      // CANONICAL planKey from {@link parsePlanKey} — the shape lineage roots are stored under — never
      // the raw target string, so a padded literal cannot silently miss every thread and burn the wait
      // budget, and a URL-shaped value is rejected here rather than queried as a root (#857).
      const key = parsePlanKey(probe.target);
      if (!key) return { ready: false, detail: "epic: unresolved/unparseable planKey (not ready)" };
      const url = epicLineageUrl(key.planKey, readEnvOr("NANO_WORKFORCE_BASE_URL", "", env));
      let lineage: ProbeResult;
      let observed: EpicObservation | null = null;
      // The GitHub issue-closure fallback (#992) is only safe when lineage was READ successfully and
      // the thread is genuinely absent/non-epic there. A failed/unauthenticated/unparseable read
      // leaves the aggregate guard blind, so the fallback stays shut (fail closed).
      let lineageRead = false;
      try {
        // The lineage endpoint enforces the app's optional shared-secret guard (`x-hook-secret`,
        // `operations/getLineage.ts`): send the configured secret so a protected deployment's read
        // is authenticated rather than 401-blind.
        const headers: Record<string, string> = { accept: "application/json" };
        const hookSecret = readEnvOr("NANO_PR_WEBHOOK_SECRET", "", env);
        if (hookSecret) headers["x-hook-secret"] = hookSecret;
        // Prefer the in-process read (#1141): the app reading its own read-model needs no HTTP hop.
        const resp = exec.readLineage
          ? { status: 200, body: JSON.stringify(await exec.readLineage(key.planKey)) }
          : await exec.httpGet(url, headers);
        if (PERMANENT_READ_FAILURES.has(resp.status)) {
          throw new ProbeUnobservableError(
            `epic: cannot observe target — lineage read HTTP ${resp.status} (check NANO_WORKFORCE_BASE_URL reaches the app and NANO_PR_WEBHOOK_SECRET matches)`,
          );
        }
        if (resp.status < 200 || resp.status >= 300) {
          lineage = { ready: false, detail: `epic: lineage read HTTP ${resp.status} (not ready)` };
        } else {
          const body = parseJson(resp.body);
          // Validate the envelope BEFORE enabling the #992 fallback: only a well-formed lineage list
          // (`{ items: [] }`) proves the thread is genuinely absent/non-epic. A malformed 2xx (`{}`,
          // no `items` array, unparseable) is as blind as a thrown/401 read — it cannot tell "no such
          // thread" from "a known epic whose slices are unmerged" — so it must fail closed, never open
          // the gate via GitHub issue closure.
          if (isRecord(body) && Array.isArray(body.items)) {
            observed = parseEpicLineage(body, key.planKey);
            lineage = matchEpic(probe.match, observed);
            lineageRead = true;
          } else {
            lineage = { ready: false, detail: "epic: lineage read malformed (no items envelope) (not ready)" };
          }
        }
      } catch (e) {
        if (e instanceof ProbeUnobservableError) throw e;
        // Error CLASS only — never the raw message (it may carry URL/credential detail), matching the
        // worker's `errorDetail` sanitisation.
        lineage = { ready: false, detail: `epic: lineage read failed (${e instanceof Error ? e.name : "Error"})` };
      }
      if (lineage.ready) return lineage;
      // A KNOWN plan-fanout epic keeps the aggregate guarantee: a closed parent issue does not mean
      // every slice merged, so never let the issue-closure fallback bypass `matchEpic` for it.
      if (observed?.present && observed.kind === "epic") return lineage;
      // #992: nwf lineage only records merges nwf itself drove. A dependency that landed any other
      // way (Mergify/human merge after the loop was cancelled, work done outside nwf, nwf reset) is
      // only visible as GitHub truth — the issue CLOSED as COMPLETED. Accept that route too — but
      // ONLY once lineage was read successfully: a failed read (401/5xx/throw) cannot distinguish
      // "no such thread" from "a known epic whose slices are unmerged", so it must fail closed.
      if (!lineageRead) return lineage;
      const ref = parsePr(key.planKey);
      if (!ref) return lineage;
      const out = await exec.run(issueViewCommand(ref.repo, String(ref.number)), env);
      if (out.code !== 0) return lineage;
      const gh = matchIssueClosed(parseJson(out.stdout));
      // Keep the epic kind's `prCount` fact contract (#572): retain a known lineage count; zero only
      // when lineage is absent/unreadable.
      const prCount = observed?.present ? observed.prCount : 0;
      return gh.ready ? { ...gh, bind: { prCount: String(prCount) } } : { ...lineage, detail: `${lineage.detail}; ${gh.detail}` };
    }
  }
}

/** Build the gated empirical fallback for a `capability` probe (decision 5) — a thunk the poll loop
 * runs ONCE at the gate boundary (local budget exhausted) when deterministic provenance resolved
 * nothing. It installs nothing itself: it fetches releases, picks the NEWEST published version, and
 * runs the descriptor's `match.verifyCommand` against it (with `RESOLVED_ARTIFACT`/`RESOLVED_VERSION`
 * in the env) — exit 0 binds that newest version, letting a capability that provenance under-reported
 * still resolve empirically. Returns `null` (no fallback) for a non-capability probe, a capability
 * probe with no `verifyCommand` (deterministic-only), or when no version/releases are available — so
 * the default path stays a pure deterministic lookup and the agent judgment is the gated exception. */
export function makeCapabilityFallback(
  probe: ReadinessProbe,
  exec: ProbeExec,
  env: Record<string, string | undefined>,
): () => Promise<ProbeResult | null> {
  return async () => {
    if (probe.kind !== "capability") return null;
    const verify = probe.match?.verifyCommand;
    const pkg = probe.match?.package;
    if (!verify || !pkg) return null;
    const listed = await exec.run(githubReleasesCommand(parseReleasesTarget(probe.target)), env);
    if (listed.code !== 0) return null;
    const newest = newestPublishedVersion(pkg, parseReleases(parseJson(listed.stdout)), probe.match?.includePrereleases === true);
    if (!newest) return null;
    const artifact = `${pkg}@${newest}`;
    const res = await exec.run(verify, { ...env, RESOLVED_ARTIFACT: artifact, RESOLVED_VERSION: newest });
    if (res.code === 0) {
      return { ready: true, detail: `capability verified empirically at ${artifact}`, bind: { resolvedArtifact: artifact } };
    }
    return { ready: false, detail: "capability: empirical verification failed at gate boundary" };
  };
}

/** The upstream issue/PR a `capability` probe waits to see published (issue #1376): a full
 * `owner/repo#N` capabilityRef names it directly; a bare `#N` / `repo#N` ref lives in the probe's
 * provenance (releases) repo. Null for any other kind or an unparseable ref. */
export function capabilityUpstream(probe: ReadinessProbe): { repo: string; number: number } | null {
  if (probe.kind !== "capability") return null;
  const ref = probe.match?.capabilityRef?.trim() ?? "";
  const num = capabilityNumber(ref);
  if (!num) return null;
  const full = ref.match(/^([^/\s#]+\/[^/\s#]+)#\d+$/);
  const repo = full ? full[1] : parseReleasesTarget(probe.target);
  if (!GITHUB_SLUG.test(repo)) return null;
  return { repo, number: Number(num) };
}

/** A `capability` probe's upstream issue/PR state (issue #1376): `"closed"` (an issue closed for any
 * reason, or a PR merged or closed), `"open"`, or `""` when it is UNKNOWN (no upstream, a failed read,
 * an unrecognised answer). Unknown is never an observation: the process keeps its last CONFIRMED state
 * and acknowledged baseline, so a transient read failure neither reads as a reopening (re-arming a
 * re-escalation for an already-acknowledged closure) nor as a closure. */
export type UpstreamState = "open" | "closed" | "";

export async function capabilityUpstreamState(
  probe: ReadinessProbe,
  exec: ProbeExec,
  env: Record<string, string | undefined>,
): Promise<UpstreamState> {
  const up = capabilityUpstream(probe);
  if (up === null) return "";
  const out = await exec.run(`gh api ${shellQuote(`repos/${up.repo}/issues/${up.number}`)} --jq .state`, env).catch(() => null);
  if (out === null || out.code !== 0) return "";
  const state = out.stdout.trim();
  return state === "closed" || state === "open" ? state : "";
}

/** Resolve the credential a probe declares, from the typed env-contract only. Returns undefined
 * when no `credentialEnv` is declared or the key is unset — never a value from the descriptor. */
function credentialFor(probe: ReadinessProbe, env: Record<string, string | undefined>): string | undefined {
  if (probe.credentialEnv === undefined || !isEnvKey(probe.credentialEnv)) return undefined;
  return readEnv(probe.credentialEnv, env);
}

/** Build the `npm view` command for a `pkg@version` target. The target is single-quote-escaped so
 * a hostile descriptor cannot break out of the argument. */
export function npmCommand(target: string): string {
  return `npm view ${shellQuote(target)} version`;
}

/** Build the `gh api` command that lists the check runs for a ref. */
export function githubCheckCommand(repo: string, ref: string): string {
  return `gh api ${shellQuote(`repos/${repo}/commits/${ref}/check-runs`)} -H ${shellQuote("Accept: application/vnd.github+json")}`;
}

/** Split an `owner/repo@ref` github-check target into its parts. Defaults the ref to `HEAD`. */
export function parseRepoRef(target: string): { repo: string; ref: string } {
  const at = target.lastIndexOf("@");
  if (at <= 0) return { repo: target, ref: "HEAD" };
  return { repo: target.slice(0, at), ref: target.slice(at + 1).trim() || "HEAD" };
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ── Timeout duration derivation (probe poll budget → the gate's FEEL timer) ─────────────────────

/** Convert a millisecond budget into an ISO-8601 duration for a BPMN `<bpmn:timeDuration>`.
 * Rounds up to whole seconds (a sub-second budget still yields at least `PT1S`), so the engine
 * timer never rounds down to a zero-length (immediately-firing) duration. */
export function msToIsoDuration(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  return `PT${seconds}S`;
}

/** The authoritative gate timeout (an ISO-8601 duration) for a probe: the descriptor's
 * `poll.timeoutMs` when present, else `NANO_READINESS_POLL_TIMEOUT`, else the built-in default.
 * This is the value the gate's timer arm is seeded with — the engine, not the worker, owns the
 * bound. Kept here so whoever seeds a readiness-gate instance derives it from ONE place. */
export function readinessTimeout(
  probe: ReadinessProbe,
  env: Record<string, string | undefined> = process.env,
): string {
  const declared = probe.poll?.timeoutMs;
  if (typeof declared === "number" && declared >= 1) return msToIsoDuration(Math.trunc(declared));
  return isoDuration(readEnvOr("NANO_READINESS_POLL_TIMEOUT", DEFAULT_READINESS_TIMEOUT, env), DEFAULT_READINESS_TIMEOUT);
}

/** The poll cadence (an ISO-8601 duration) seeded onto a readiness-gate instance as `probePollEvery`:
 * the descriptor's `poll.everyMs` when present, else `NANO_READINESS_POLL_EVERY_MS`, else the built-in
 * {@link DEFAULT_EVERY_MS}, clamped to {@link MAX_EVERY_MS}. Since Option A (#428), the engine — not the
 * worker — owns the retry cadence: the `wait-poll` timers in `readiness-gate.bpmn` (and the preflight
 * loops in `feature.bpmn`/`plan-fanout.bpmn`) read `=probePollEvery`, re-activating the now single-shot
 * `pr.readiness-probe` once per interval. Derived here so whoever seeds a gate derives the cadence from
 * ONE place (mirroring {@link readinessTimeout} for the bound), and worker/engine can never drift.
 * `msToIsoDuration` rounds up (via `Math.ceil`) to a whole second, with a one-second minimum, so the
 * timer never rounds to an immediately-refiring zero-length duration (which would reintroduce a
 * busy-spin — the very defect Option A removes). */
export function readinessPollEvery(
  probe: ReadinessProbe,
  env: Record<string, string | undefined> = process.env,
): string {
  const declared = probe.poll?.everyMs;
  const ms =
    typeof declared === "number" && declared >= 1
      ? Math.min(Math.trunc(declared), MAX_EVERY_MS)
      : (() => {
          const envEvery = Number(readEnvOr("NANO_READINESS_POLL_EVERY_MS", String(DEFAULT_EVERY_MS), env));
          return Number.isFinite(envEvery) && envEvery >= 1 ? Math.min(Math.trunc(envEvery), MAX_EVERY_MS) : DEFAULT_EVERY_MS;
        })();
  return msToIsoDuration(ms);
}

/** The NEXT engine poll cadence after a not-ready poll (issue #1808): the current `probePollEvery`
 * doubled, clamped to {@link MAX_EVERY_MS}. The probe worker returns it as `probePollEvery`, so the
 * loop's `wait-poll` timer (`=probePollEvery`, on the wait scope the gate seeded) backs off on its own:
 * from the 15s default it reaches the 5-minute cap after five polls. Since Option A (#428) the engine
 * owns the cadence, and before this every blocked run re-probed at the seeded interval forever
 * (82 long-blocked runs made 95% of all engine jobs). `poll.backoff: "fixed"` keeps a constant
 * cadence — the configured cadence verbatim, even above the cap (a seeded `PT10M` stays `PT10M`, never
 * shortened to the 5-minute cap); only the exponential arm is capped (see {@link nextDelay}, the same
 * shape for the worker's local loop). An unparsable or
 * missing cadence backs off from {@link DEFAULT_EVERY_MS}. */
export function nextPollEvery(current: unknown, backoff: Backoff = DEFAULT_BACKOFF): string {
  const parsed = typeof current === "string" ? isoDurationToMs(current, "") : 0;
  const every = parsed >= 1 ? parsed : DEFAULT_EVERY_MS;
  return msToIsoDuration(nextDelay(2, { everyMs: every, timeoutMs: 0, backoff }));
}

/** The effective gate budget in **milliseconds** — the ms twin of {@link readinessTimeout}, resolved
 * by the SAME precedence (descriptor `poll.timeoutMs`, else `NANO_READINESS_POLL_TIMEOUT`, else the
 * built-in default) and sharing its env key + default. The worker's local poll budget MUST use this
 * rather than a hard-coded default: an operator who raises `NANO_READINESS_POLL_TIMEOUT` past the
 * built-in 30m would otherwise stop the worker probing while the gate's engine timer keeps waiting —
 * a window in which the artifact can go ready with nothing left to observe it, spuriously escalating
 * the gate. The declared branch stays exact ms (the gate rounds it up to whole seconds for its ISO
 * timer); the env branch parses through {@link isoDurationToMs}, the same grammar `readinessTimeout`
 * validates with, so the two bounds can never drift. */
export function readinessTimeoutMs(
  probe: ReadinessProbe,
  env: Record<string, string | undefined> = process.env,
): number {
  const declared = probe.poll?.timeoutMs;
  if (typeof declared === "number" && declared >= 1) return Math.trunc(declared);
  return isoDurationToMs(readEnvOr("NANO_READINESS_POLL_TIMEOUT", DEFAULT_READINESS_TIMEOUT, env), DEFAULT_READINESS_TIMEOUT);
}

/** The worker's local poll budget in **milliseconds**, bound to the gate **per instance**.
 *
 * The gate's engine timers (`resources/processes/readiness-gate.bpmn`) fire off the *process
 * variable* `probeTimeout` (`<bpmn:timeDuration>=probeTimeout</…>`), seeded once when the gate
 * instance is created. The worker must adopt that SAME seeded value rather than recompute the bound
 * from the ambient env ({@link readinessTimeoutMs}): if `NANO_READINESS_POLL_TIMEOUT` changes after
 * the instance is created (or `probeTimeout` was seeded from a different source), an env-recomputed
 * worker can stop probing while the engine timer is still waiting — a window where the artifact can
 * go ready with no worker left to publish `readiness-ready`, spuriously escalating the gate.
 *
 * So prefer the seeded `probeTimeout` (parsed through {@link isoDurationToMs}, the same grammar the
 * engine timer is validated with, so worker-ms and engine-ISO can't drift), and fall back to the
 * env-derived twin only when it is absent/blank — e.g. a direct caller or unit test that drives the
 * loop without seeding the process variable. */
export function probeBudgetMs(
  probeTimeout: string | undefined,
  probe: ReadinessProbe,
  env: Record<string, string | undefined> = process.env,
): number {
  const seeded = (probeTimeout ?? "").trim();
  if (seeded !== "") return isoDurationToMs(seeded, DEFAULT_READINESS_TIMEOUT);
  return readinessTimeoutMs(probe, env);
}

// ── Default I/O implementation (Node) ───────────────────────────────────────────────────────────

/** The production {@link ProbeExec}: `fetch` for http, a shell subprocess for command/npm/gh. Every
 * attempt is bounded by `attemptTimeoutMs` ({@link DEFAULT_ATTEMPT_TIMEOUT_MS}) — `fetch` via an
 * `AbortController` and the subprocess via `exec`'s `timeout`/`killSignal` — so a hung endpoint or a
 * stuck command becomes a bounded error the poll loop retries, never an I/O block the engine timer
 * cannot cancel. */
export function defaultProbeExec(attemptTimeoutMs: number = DEFAULT_ATTEMPT_TIMEOUT_MS): ProbeExec {
  return {
    async httpGet(url, headers) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);
      try {
        const r = await fetch(url, { headers, redirect: "follow", signal: controller.signal });
        const body = await r.text().catch(() => "");
        return { status: r.status, body };
      } finally {
        clearTimeout(timer);
      }
    },
    async run(command, env) {
      const { exec } = await import("node:child_process");
      return await new Promise<CommandResult>((resolve) => {
        exec(
          command,
          { env, maxBuffer: 16 * 1024 * 1024, timeout: attemptTimeoutMs, killSignal: "SIGKILL" },
          (err, stdout, stderr) => {
            const code = err && typeof err.code === "number" ? err.code : err ? 1 : 0;
            resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          },
        );
      });
    },
  };
}

// ── Log redaction (ADR 0004 pinned decision 2 — never leak a probe's target/output/credential) ──

/** A log-safe rendering of a probe: kind + a redacted target (URL userinfo and query string
 * stripped, since either can carry a token) — never the credential, body, or stdout. A `command`
 * target is an arbitrary shell snippet that can easily embed a secret, so it is never logged at all:
 * only the kind + a fixed placeholder is rendered for it. */
export function redactTarget(probe: ReadinessProbe): string {
  if (probe.kind === "command") return `${probe.kind}:<redacted>`;
  return `${probe.kind}:${redactString(probe.target)}`;
}

/** The ONE canonical embedded-`//<userinfo>@` credential-userinfo span, shared by the redactor
 * ({@link redactString}, which REWRITES the span to `//***@`) and the semantic reject path
 * ({@link hasEmbeddedCredential}, used by `validateDeliveryGraph` to REJECT a credential-bearing
 * `agent.jobType`). Keeping ONE source string means the "what counts as an embedded credential" rule
 * can never drift between the two — the redactor must strip exactly what the validator rejects, or a
 * credential the validator misses would be echoed un-redacted. The userinfo class is `[^/?#]` (NOT
 * `[^/@\s]`, and NOT the earlier `[^/@]`/`[^/]`): it deliberately spans WHITESPACE up to the `@`, so a
 * malformed-but-operator-authored `//user:secret pass@host` (a literal space in the userinfo) is
 * caught, not left to leak verbatim into the executable `<zeebe:taskDefinition type=…>` / compiled BPMN
 * (issue #778 review — thread deliveryGraph.ts:570). The userinfo colon is DELIBERATELY OPTIONAL
 * (`[^/?#]*@`, not `[^/?#]*:[^/?#]*@`):
 * a passwordless, username-only `//token@host` is a bearer/OAuth token riding the userinfo and MUST be
 * caught too — a plain worker-routing job type never contains a `//…@` span at all (with or without a
 * colon), so requiring a colon would only re-open a real leak for no legitimate gain (issue #778 review
 * — thread readiness.ts:1170). `[^/?#]*@` is a single-quantifier match — linear, no catastrophic
 * backtracking.
 *
 * The userinfo class is `[^/?#]` (NOT `[^/@]`): per RFC 3986 the userinfo runs to the LAST `@` before the
 * authority's path, so a malformed-but-accepted multi-`@` value (`//user:pass@ss@host`) must collapse
 * through EVERY `@` up to the path — an earlier `[^/@]*@` stopped at the FIRST `@`, rewriting only
 * `//user:pass@` and leaking the `ss@host` suffix into the display artifact (issue #778 review — thread
 * readiness.ts:1175).
 *
 * The class also EXCLUDES `?` and `#` (NOT the earlier `[^/]`): per RFC 3986 a raw `?`/`#` starts the
 * query/fragment and so ENDS the authority — a `//host?token=secret@tail` carries its `@` INSIDE the
 * query, with no userinfo at all. An unbounded `[^/]*@` greedily consumed the `?` marker
 * (`//host?token=secret@` → `//***@`), so the follow-on `?query`/`#fragment` strip in {@link redactString}
 * found no marker and left `tail` visible. Bounding the userinfo before `?`/`#` keeps the marker in
 * place so the whole query/fragment (incl. any `@tail`) is redacted, while a genuine `//user:pass@host?…`
 * still collapses its userinfo AND has its query stripped (issue #778 review — thread readiness.ts:1199).
 * `[^/?#]` still excludes `/` (so it never crosses into the path), and the trailing `@` is anchored
 * greedily to the last one before a `/`/`?`/`#`; `[^/?#]*@` remains a single-quantifier match, so it is
 * linear with no catastrophic backtracking. */
export const EMBEDDED_CREDENTIAL_SRC = "\\/\\/[^/?#]*@";

/** Strip credential-bearing pieces from a free-form target string for logging: any `user:pass@`
 * userinfo and any `?query`/`#fragment` (a token often rides the query). The query/fragment strip uses
 * `[\s\S]*` (NOT `.*$`, which cannot cross a line break) so an embedded CR/LF after the `?`/`#` — e.g.
 * `https://host/?token=secret\nnext` — cannot leave the token un-redacted; everything from the first
 * `?`/`#` to end-of-string is consumed regardless of intervening newlines. The userinfo class is
 * `[^/?#]` (NOT `[^/@\s]`, NOT the earlier `[^/@ ]`/`[^/@ \t]`/`[^/@]`, and NOT the later `[^/]`): ANY character smuggled
 * INSIDE the
 * userinfo up to the `@` — a raw CR/LF (`https://user:pa\nss@host`), an embedded TAB
 * (`https://user:pa\tss@host`), a literal SPACE (`https://user:secret pass@host`, a malformed but
 * operator-authored value), OR an extra raw `@` (`https://user:pass@ss@host`, whose userinfo per RFC
 * 3986 runs to the LAST `@`) — must not break the `//…@` match and leave the credential tail visible.
 * An earlier `[^/@ ]` bounded the userinfo at a SPACE to avoid over-matching prose, and `[^/@]` stopped
 * at the FIRST `@` (leaking a multi-`@` suffix), but both let a credential escape into an
 * operator-visible display artifact; since the RAW value
 * still reaches runtime unmodified and only the DISPLAY doc is affected, redacting more (through the
 * last `@` before the path) is the safe direction (issue #778 review). The `?`/`#` exclusion is the
 * INVERSE correction: a `[^/]` userinfo crossed a raw query/fragment delimiter — a `?token=…@tail` query
 * (no userinfo; the `@` rides the query) collapsed to `//***@tail`, consuming the `?` marker so the
 * follow-on `?query`/`#fragment` strip below found nothing and LEAKED `tail`. Bounding the userinfo at
 * `?`/`#` keeps the marker so the query strip redacts the whole tail (issue #778 review — thread
 * readiness.ts:1199). `[^/?#]*@` remains a
 * single-quantifier match, so it is
 * linear with no catastrophic backtracking. Callers that surface the result in a display artifact must
 * first pass it through `stripXmlInvalidChars` so an XML-forbidden control (e.g. U+000B) inside the
 * userinfo cannot split the `//…@` match and be re-joined at render. */
export function redactString(s: string): string {
  return redactEmbeddedCredential(s).replace(/[?#][\s\S]*$/, (m) => `${m[0]}***`);
}

/** Strip ONLY the embedded `//<userinfo>@` credential span(s) from a string, collapsing each to
 * `//***@` and leaving everything else (including any `?query`/`#fragment`, which may be a MEANINGFUL
 * opaque-token character rather than URL syntax) untouched. Shares the ONE canonical
 * {@link EMBEDDED_CREDENTIAL_SRC} span so "what counts as an embedded credential" can never drift from
 * the redactor ({@link redactString}) or the validator ({@link hasEmbeddedCredential}). A `//<userinfo>@`
 * span is UNAMBIGUOUSLY a credential wherever it sits — a plain opaque identifier
 * (`slack:#releases`, `owner/repo#42`, `pkg@version`) never contains one — so it is safe to strip
 * regardless of the value's URL-shape or the span's position, which is why {@link redactConnectorValue}
 * runs it on a NON-URL-shaped free-form value (a probe target / PR ref) whose credential rides AFTER a
 * prefix (`prefix //user:pass@host#42`) that the anchored {@link isUrlShaped} check would miss (issue
 * #778 review — thread deliveryGraph.ts:162/566). `[^/]*@` is a single-quantifier match — linear, no
 * catastrophic backtracking. */
export function redactEmbeddedCredential(s: string): string {
  return s.replace(new RegExp(EMBEDDED_CREDENTIAL_SRC, "g"), "//***@");
}

/** The ONE canonical embedded SCHEME-RELATIVE credential-URL token: a `//<userinfo>@authority…` run
 * (bounded by the next literal space) whose `//` carries userinfo. The `@` UNAMBIGUOUSLY marks the run a
 * URL — an opaque ref (`//host#42`, `slack:#releases`, `owner/repo#42`) never carries `//user@` — so its
 * `?query`/`#fragment` IS URL syntax and may hide a token, exactly like an explicit-scheme
 * {@link EMBEDDED_SCHEME_URL_SRC}. Distinct from the userinfo-ONLY {@link EMBEDDED_CREDENTIAL_SRC}, which
 * strips just the `//user:pass@` span and (correctly, for an opaque `//host#42`) LEAVES the tail: a
 * userinfo-bearing `//user:pass@host?token=secret` embedded after a non-URL prefix is scheme-relative,
 * so the anchored whole-value {@link isUrlShaped} check misses it (non-URL prefix) and the userinfo-only
 * strip leaks the `?token=secret` tail (issue #778 review — thread deliveryGraph.ts:188). Requiring the
 * `@` keeps genuine opaque `//host#42` refs (no userinfo) untouched. The token runs to the next literal
 * SPACE (`[^ ]*`), NOT the wider `\s` class, so it CROSSES an XML-valid internal TAB/LF/CR and still
 * redacts a `?query` secret sitting past it. The userinfo class is `[^/?#]` (NOT the earlier `[^/]`):
 * bounding it before a raw `?`/`#` stops the userinfo span crossing the query/fragment delimiter — a
 * `//host?token=secret@tail` (no userinfo; the `@` rides the query) no longer collapses to `//***@tail`
 * (leaking `tail`); it instead falls through to {@link redactEmbeddedSchemeRelativeUrl}, which strips the
 * whole `?query` (issue #778 review — thread readiness.ts:1199, mirroring the {@link EMBEDDED_CREDENTIAL_SRC}
 * fix). `[^/?#]*@` and `[^ ]*` are separated by the literal `@`
 * anchor, so the match stays linear with no catastrophic backtracking. */
const EMBEDDED_CREDENTIAL_URL_SRC = "\\/\\/[^/?#]*@[^ ]*";

/** Redact each embedded SCHEME-RELATIVE credential-URL (`//<userinfo>@authority…`) token IN PLACE via
 * {@link redactString} — stripping its `//user:pass@` userinfo AND any `?query`/`#fragment` — while
 * leaving opaque `//host#42` refs (no userinfo) untouched. Lets {@link redactConnectorValue} catch a
 * query/fragment secret riding a credential-bearing scheme-relative URL after a non-URL prefix
 * (`prefix //user:pass@host?token=secret`) that the anchored {@link isUrlShaped} whole-value check AND
 * the userinfo-only {@link redactEmbeddedCredential} both miss (issue #778 review — thread
 * deliveryGraph.ts:188). Deterministic and total. */
export function redactEmbeddedCredentialUrl(s: string): string {
  return s.replace(new RegExp(EMBEDDED_CREDENTIAL_URL_SRC, "g"), (m) => redactString(m));
}

/** The ONE canonical embedded ABSOLUTE-URL token: an EXPLICIT-scheme `scheme://authority…` run bounded
 * by whitespace. Deliberately requires an explicit `scheme:` before the `//` (NOT the scheme-relative
 * `//authority` {@link isUrlShaped} also accepts): an absolute URL's `?query`/`#fragment` are
 * UNAMBIGUOUSLY URL syntax and may hide a token, so they are safe to strip; a scheme-relative
 * `//host#42` (or an opaque `slack:#releases`, `owner/repo#42`) instead carries a MEANINGFUL opaque
 * `#`/`?` (a `parsePrTarget` PR ref) that must survive, so it is left to the userinfo-only
 * {@link redactEmbeddedCredential}. The scheme may be followed by XML-attribute whitespace
 * (`\s*` — TAB/LF/CR/space) BEFORE the `//` authority, exactly like {@link isUrlShaped}: those are valid
 * XML `Char`s that `stripXmlInvalidChars` does NOT remove, so an embedded `scheme<whitespace>//authority`
 * after a non-URL prefix (`prefix https:\t//user:pass@host?token=secret`) is not whole-value URL-shaped,
 * escapes the anchored {@link isUrlShaped} check, and — without this `\s*` — was missed here too, leaving
 * the fallback {@link redactEmbeddedCredential} to strip only the `//…@` userinfo and LEAK the
 * `?token=secret` tail. Keeping this token's `scheme:` + `\s*` + `//` shape aligned with `isUrlShaped`
 * closes that gap (issue #778 review — thread readiness.ts:1239). The token then runs to the next literal
 * (`[^ ]+`), NOT the wider `\s` class, so it CROSSES an XML-valid internal TAB/LF/CR (0x09/0x0A/0x0D —
 * the only whitespace `stripXmlInvalidChars` keeps) and still redacts a `?query`/`#fragment` secret
 * sitting past it (`https://host/pa\tth?token=secret`); a `\s`-bounded token stopped at that internal
 * whitespace and leaked the tail (#778 review — thread deliveryGraph.ts:188). Over-redacting across an
 * internal newline is the safe direction. `\s*` and `[^ ]+` are separated by the literal `:`/`//`
 * anchors, so the match stays linear with no catastrophic backtracking. */
const EMBEDDED_SCHEME_URL_SRC = "[a-z][a-z0-9+.-]*:\\s*\\/\\/[^ ]+";

/** Redact each embedded ABSOLUTE-URL (explicit `scheme://…`) token in a free-form value IN PLACE via
 * {@link redactString} — stripping that token's `user:pass@` userinfo AND `?query`/`#fragment` — while
 * leaving surrounding prose and any scheme-relative/opaque `//…`/`#`/`?` run untouched (those are
 * handled, credential-only, by {@link redactEmbeddedCredential}). Lets {@link redactConnectorValue}
 * catch a query/fragment secret riding an embedded absolute URL after a non-URL prefix
 * (`prefix https://host/path?token=secret`) that the anchored {@link isUrlShaped} whole-value check
 * misses (issue #778 review — thread deliveryGraph.ts:181). Deterministic and total. */
export function redactEmbeddedUrl(s: string): string {
  return s.replace(new RegExp(EMBEDDED_SCHEME_URL_SRC, "gi"), (m) => redactString(m));
}

/** The ONE canonical embedded SCHEME-RELATIVE URL token that carries a `?query`: a userinfo-LESS
 * `//authority…?query…` run (bounded by the next literal space). Distinct from the userinfo-bearing
 * {@link EMBEDDED_CREDENTIAL_URL_SRC} (which the `@` marks a URL) and the explicit-scheme
 * {@link EMBEDDED_SCHEME_URL_SRC}: a `senior:feature //host?token=secret` embedded after a non-URL prefix
 * has NO userinfo `@` and NO explicit `scheme:`, so the anchored {@link isUrlShaped} whole-value check,
 * {@link redactEmbeddedCredentialUrl}, and {@link redactEmbeddedUrl} ALL miss it — leaking the
 * `?token=secret` tail (issue #778 review — thread deliveryGraph.ts:633). A scheme-relative `//authority`
 * whose `?` is present is UNAMBIGUOUSLY URL syntax — an opaque ref (`owner/repo#42`, `//host#42`) uses a
 * `#<digits>` fragment (`parsePrTarget`), never a `//…?…` query — so its query is safe to strip while a
 * userinfo-less opaque `//host#42` (no `?`) is left to keep its meaningful `#42`. The token runs to the
 * next literal SPACE (`[^ ]*`), NOT the wider `\s` class, so it CROSSES an XML-valid internal TAB/LF/CR
 * and still redacts a `?query` secret sitting past it. `[^ ]*` before/after the literal `?` anchor keeps
 * the match linear with no catastrophic backtracking. */
const EMBEDDED_SCHEME_RELATIVE_URL_SRC = "\\/\\/[^ ]*\\?[^ ]*";

/** Redact each embedded SCHEME-RELATIVE URL (`//authority…?query…`, no userinfo, no explicit scheme)
 * token IN PLACE via {@link redactString} — stripping its `?query`/`#fragment` — while leaving a
 * userinfo-less opaque `//host#42` PR ref (no `?`) untouched. Lets {@link redactConnectorValue} catch a
 * query secret riding a scheme-relative URL after a non-URL prefix (`prefix //host?token=secret`) that
 * the anchored {@link isUrlShaped} check, {@link redactEmbeddedCredentialUrl}, and {@link redactEmbeddedUrl}
 * all miss (issue #778 review — thread deliveryGraph.ts:633). Deterministic and total. */
export function redactEmbeddedSchemeRelativeUrl(s: string): string {
  return s.replace(new RegExp(EMBEDDED_SCHEME_RELATIVE_URL_SRC, "g"), (m) => redactString(m));
}

/** The canonical scheme-relative `//` authority marker — the `//` that opens an authority in ANY URL
 * form (absolute `scheme://`, scheme-relative `//`, credential `//user@`). A worker-routing job type
 * never legitimately contains it. */
const SCHEME_RELATIVE_AUTHORITY_SRC = "\\/\\/";

/** True when `value` embeds a scheme-relative `//authority` token (see {@link SCHEME_RELATIVE_AUTHORITY_SRC}).
 * A plain worker-routing job type / opaque id NEVER contains `//` — so a match (whether it carries
 * userinfo, an explicit scheme, a `?query`, a `#fragment`, or nothing) is illegitimate in an
 * `agent.jobType` and must be rejected, closing the userinfo-less scheme-relative gap
 * (`senior:feature //host?token=secret`) that {@link hasEmbeddedCredential} (needs `@`),
 * {@link hasEmbeddedUrl} (needs an explicit scheme), and the anchored {@link isUrlShaped} (whole-value
 * only) all miss (issue #778 review — thread deliveryGraph.ts:633). */
export function hasSchemeRelativeAuthority(value: string): boolean {
  return new RegExp(SCHEME_RELATIVE_AUTHORITY_SRC).test(value);
}

/** True when `value` embeds a `//<userinfo>@host` credential token (see {@link EMBEDDED_CREDENTIAL_SRC};
 * the userinfo colon is optional, so a passwordless `//token@host` bearer token also matches).
 * A plain worker-routing job type / opaque id never contains one, so a match is a credential leak to reject. */
export function hasEmbeddedCredential(value: string): boolean {
  return new RegExp(EMBEDDED_CREDENTIAL_SRC).test(value);
}

/** True when `value` embeds an absolute-URL token (`scheme://authority…`; see
 * {@link EMBEDDED_SCHEME_URL_SRC}). A plain worker-routing job type / opaque id never contains one, so a
 * match is a URL whose `?query`/`#fragment` can hide a token and which — since the executable
 * `<zeebe:taskDefinition type=…>` carries the job type VERBATIM — would leak into the compiled BPMN.
 * Distinct from {@link hasEmbeddedCredential}: that catches only a `//<userinfo>@` credential span and
 * misses a userinfo-less `senior:feature https://host?token=secret` (issue #778 review — thread
 * deliveryGraph.ts:602). */
export function hasEmbeddedUrl(value: string): boolean {
  return new RegExp(EMBEDDED_SCHEME_URL_SRC, "i").test(value);
}

/** The ONE canonical "is this value a URL?" classifier — a `scheme://authority` OR scheme-relative
 * `//authority` form, either of which can hide a credential in userinfo/query/fragment. It is the single
 * source of truth for URL-shape detection shared by the connector/jobType display redactor
 * ({@link redactString} callers in the compiler) AND the semantic validation boundary
 * (`validateDeliveryGraph`), so the "what counts as credential-bearing/URL-shaped" rule can never drift
 * between the redact path and the reject path (issue #778 review — thread deliveryGraphCompiler.ts:1606).
 * Classify on the TRIMMED value so leading whitespace (` //user:pass@host` — the OpenAPI edge caps
 * length but does not trim) cannot bypass the anchored check. The scheme may be followed by
 * XML-attribute whitespace (TAB/LF/CR/space) before the `//` authority: those characters are valid XML
 * `Char`s that `stripXmlInvalidChars` does NOT remove, so `https:\t//user:pass@host` must still classify
 * as URL-shaped or its credential escapes redaction as "not a URL" (issue #778 review — thread
 * readiness.ts:1191). Deterministic and total. */
export function isUrlShaped(value: string): boolean {
  return /^([a-z][a-z0-9+.-]*:\s*)?\/\//i.test(value.trim());
}

/** Issue #1028: the `detail` prefix a wait gate reports when it was satisfied because its late-bound
 * target's producer skipped (no target to wait on). Progress keys the node's `skipped` state on it. */
export const WAIT_SKIPPED_DETAIL_PREFIX = "wait gate: skipped";
