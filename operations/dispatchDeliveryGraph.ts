// POST /app/api/actions/delivery-graph/dispatch → operationId `dispatchDeliveryGraph` (ADR 0005
// Decision 7, issue #460). The OPERATOR-ONLY dispatch door: the cockpit's staged-proposals grid posts
// the `digest` of the proposal the operator picked; this door loads that `staged` proposal, runs the
// retained S4 runner for its previewed graph (`dispatchDeliveryGraphRun`), and marks the proposal
// `dispatched`.
//
// The operator clicking Dispatch IS the approval — there is no replayable token. This door is NOT part
// of the agent surface: the agent compile door returns only a navigational preview (no digest-as-
// dispatch-handle), so an agent cannot reach a run through the documented surface. Idempotent: a
// re-dispatch of an already-running run short-circuits with `alreadyRunning`. An unknown / expired /
// superseded / already-dispatched digest is a clean 400.

import { createHash } from "node:crypto";
import type { AppApi } from "@nanobpm/urban";
import type { Caller } from "@nanobpm/urban/runtime";
import { explicitAutoResolveEscalations } from "../app/autoResolveEscalations.ts";
import { isPlausibleBranchName } from "../app/baseBranch.ts";
import { linkBatchGraph } from "../app/batchDispatch.ts";
import { isConvergeTarget } from "../app/convergeTargets.ts";
import { canonicalJson, closingIssuesOf, validateDeliveryGraph } from "../app/deliveryGraph.ts";
import { agentEnrollmentTarget, digestInvisibleRawValues, graphCarriesRedactedSecrets } from "../app/deliveryGraphCompiler.ts";
import { dispatchDeliveryGraphRun } from "../app/deliveryGraphDispatch.ts";
import { getStagedProposal, markProposalDispatched, markProposalExpired, markProposalUndispatched } from "../app/deliveryGraphProposals.ts";
import { convergeConnectorRepo, resolveAgentNodeRepos, unresolvedAgentRepoNodes } from "../app/deliveryRunner.ts";
import { ALREADY_RUNNING_WARNING } from "../app/effectiveSettings.ts";
import { type EscalationOwnership, ownerlessOwnership, persistSubmitterBeforeLaunch, type RepoAccessChecker, recordedOwnership, recordSubmitter, repoAccess, requireOperator, requiresRepoAuthorization, stagedRun } from "../app/identity.ts";
import { parsePriority } from "../app/priority.ts";
import { isResolvableRepo } from "../app/repoEnvelope.ts";
import { isValidIsoDuration } from "../app/reviewWait.ts";
import type { DeliveryGraph, DeliveryGraphTextResult } from "../nano-generated/api-io.d.ts";
import { defineOperation } from "../nano-generated/operations.ts";

/** Cap an untrusted, rejected duration string before it is echoed into logs/response bodies. `openapi.yaml`
 * caps these dispatch duration fields at `maxLength: 64` at the edge, and the door re-enforces that bound
 * (see `MAX_DURATION_LEN`); this truncation is defense-in-depth for when the edge validator is bypassed,
 * so a very large malformed value can never bloat either the logs or the response. */
const MAX_ECHO_LEN = 80;
function truncateForEcho(value: string): string {
  return value.length > MAX_ECHO_LEN ? `${value.slice(0, MAX_ECHO_LEN)}… (${value.length} chars)` : value;
}

/** A STABLE, server-side dispatch run key for a secret-bearing staged proposal (issue #778, Option C).
 * The graph's identity is content-addressed over the REDACTED `semanticBpmn` digest, so two graphs
 * differing ONLY in a redacted-away credential (or other {@link digestInvisibleRawValues} content) share
 * one digest — a keyless dispatch would collapse the second onto the first's still-running instance. The
 * dispatch core therefore REQUIRES an explicit key for such a graph, but the cockpit's staged-proposals
 * UI posts no idempotency-key field. The operator clicking Dispatch on THIS specific stored proposal is
 * unambiguous, so we derive a key from TWO parts:
 *   • the proposal's semantic `digest` — which the compiler already normalises: it collapses every
 *     omitted-vs-default field (`edges`/`emits` → `[]`, a `false` boolean vs an absent one, …) and any
 *     top-level node/edge REORDER, so a re-stage of the same logical graph in a different encoding — which
 *     shares the digest and OVERWRITES `proposal.graph` — yields the SAME key and short-circuits as
 *     `alreadyRunning` instead of double-launching (issue #778 review, thread on omitted-vs-empty), and
 *   • a fingerprint of {@link digestInvisibleRawValues} — the exact raw content the digest CANNOT see —
 *     so a credential-differing proposal (identical digest) gets a DISTINCT key. That traversal now emits
 *     its entries in a canonical (code-unit sorted) order, so it too collapses a top-level node reorder:
 *     the fingerprint is reorder-invariant, matching the digest, so the whole key short-circuits a
 *     re-stage of the same logical graph regardless of node encoding order (issue #778 review).
 * Deriving both parts from the digest + the shared invisible-values traversal means the key needs NO
 * per-field enumeration of the compiler's defaults (which would drift), while still disambiguating on
 * every secret the digest drops. Prefixed so it is self-describing in run listings. */
export function stableProposalRunKey(digest: string, graph: DeliveryGraph): string {
  const fingerprint = canonicalJson(digestInvisibleRawValues(graph));
  return `staged-${createHash("sha256").update(`${digest}\u0000${fingerprint}`).digest("hex").slice(0, 16)}`;
}

/** After the terminal `markProposalDispatched` no-oped — the digest row left the `stage_seq` this dispatch
 * snapshotted between its `getStagedProposal` load and its mark — decide whether the still-`staged` row is
 * an EQUIVALENT re-stage of the graph we just launched: a BYTE-IDENTICAL graph re-staged into the same
 * digest row in that window (which bumps `stage_seq`). It is equivalent iff a live staged row is still
 * present AND its raw graph JSON is byte-identical to the launched one. We compare the LOSSLESS raw
 * `proposal.graph` (not the lossy semantic `digest`, which collapses credential-different graphs onto one
 * key), so a genuinely different (e.g. credential-different) re-stage is NOT mistaken for equivalent. When
 * true the door consumes the duplicate at its current revision — otherwise it would linger as an
 * undismissable `staged` row every future dispatch short-circuits onto the already-running run without
 * consuming; when false the row is a newer, never-launched revision the door must leave `staged` (issue
 * #778 review — thread dispatchDeliveryGraph.ts:320). */
export function isEquivalentReStage(reloaded: { graph: string } | null | undefined, launchedGraphJson: string): boolean {
  return !!reloaded && reloaded.graph === launchedGraphJson;
}

/** Door-level cap on a duration override, mirroring the `maxLength: 64` on these fields in `openapi.yaml`.
 * Re-enforced here so a syntactically-valid-but-oversized duration is still rejected when the edge
 * validator is bypassed (internal calls/tests), keeping seeded process variables and error/log output bounded. */
const MAX_DURATION_LEN = 64;

/** Validate an OPTIONAL run-level ISO-8601 duration override off the dispatch body (#505). Blank/
 * whitespace is treated as absent (→ the runner default). A present-but-malformed value returns
 * `{ ok: false, invalid }` so the door can reject it at submit rather than silently deploy an
 * uninterpretable timer. Reuses the canonical `reviewWait` grammar so accept/reject never drifts from
 * the runner's normalise-or-default one, and enforces `MAX_DURATION_LEN` so an oversized value is
 * rejected even if the OpenAPI `maxLength` edge check is bypassed. */
function validateDurationOverride(raw: unknown): { ok: true; value: string | undefined } | { ok: false; invalid: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== "string") return { ok: false, invalid: String(raw) };
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: undefined };
  if (trimmed.length > MAX_DURATION_LEN || !isValidIsoDuration(trimmed)) return { ok: false, invalid: trimmed };
  return { ok: true, value: trimmed.toUpperCase() };
}

/** The app context a delegate receives — derived from the framework handler type, not hand-typed. */
export type DispatchApp = AppApi;

/** The repository escalations of a dispatched run route on: its single effective repository (case-
 *  insensitively — GitHub names are), else none (the default candidate group). */
export function routingRepository(repos: ReadonlySet<string>): string | null {
  const distinct = new Map<string, string>();
  for (const r of repos) distinct.set(r.toLowerCase(), r);
  return distinct.size === 1 ? ([...distinct.values()][0] ?? null) : null;
}

/** The ONE answer to "which repositories can this delivery graph act on?" (issue #1189 ruling): the write-
 *  access check, the escalation candidate-group routing and the ownership snapshot all derive from it.
 *  An EXHAUSTIVE switch over node kinds — a new `DeliveryNodeKind` fails to compile here until it says
 *  which repositories it touches:
 *  - `agent`: its checkout repository (the ONE `resolveAgentNodeRepos` rule the runner seeds from) plus
 *    every issue its claim gate assigns with the app's credentials (`closingIssuesOf`, the SAME resolution
 *    `agentStepClaim` seeds), including a cross-repository `owner/name#N` close. A sequenced-issues graph
 *    (`sequenceIssues`) is a graph of agent nodes, so its issues are covered by this arm.
 *  - `connector` (converge/merge target): the literal PR's repository; a late-bound PR (`<node>.pr`, the CANONICAL fact only)
 *    resolves to the producing agent's checkout repository (the agent opens it there); anything else is
 *    UNRESOLVED. Other connector targets act on no repository.
 *  - `wait` / `human`: read-only watches / human tasks — they act on no repository.
 *  A delivery graph has no nested-graph node kind; should one be added, the switch forces it to be listed.
 *  `unresolved` names every node whose target repository cannot be determined: with auth enabled the
 *  caller refuses the dispatch on any of them (authorization cannot be verified); with auth disabled it is
 *  ignored (behaviour unchanged). */
export function deliveryGraphRepoScope(graph: DeliveryGraph, options: { repository?: string; baseBranch?: string; repoless?: boolean }): { repos: string[]; unresolved: string[] } {
  const repos = new Set<string>();
  const unresolved: string[] = [];
  if (options.repository !== undefined) repos.add(options.repository);
  const agentRepo = new Map<string, string | null>();
  for (const r of resolveAgentNodeRepos(graph, options)) agentRepo.set(r.nodeId, r.repository !== null && isResolvableRepo(r.repository) ? r.repository : null);
  for (const n of graph.nodes) {
    const kind: DeliveryGraph["nodes"][number]["kind"] = n.kind;
    switch (kind) {
      case "agent": {
        if (n.kind !== "agent") break;
        const stepRepo = agentRepo.get(n.id) ?? null;
        if (stepRepo !== null) repos.add(stepRepo);
        // Issue #1940: an implicit `converge`/`merge` enrollment enrolls the PR the agent reports, which is
        // pinned only by the agent's checkout. A repoless run (no checkout) or an unresolvable step repository
        // leaves that PR unpinned, so its repository cannot be authorized.
        if (n.agent !== undefined && agentEnrollmentTarget(n.agent) !== null && (options.repoless === true || stepRepo === null)) unresolved.push(n.id);
        for (const t of closingIssuesOf(n.agent?.prompt ?? "", stepRepo)) repos.add(t.repo);
        break;
      }
      case "connector": {
        if (n.kind !== "connector" || !isConvergeTarget(String(n.connector?.target ?? "").trim())) break;
        // The ONE canonical rule the runner also seeds as the connector's `targetRepo` (cancel's check).
        // A `repoless` run has no checkout, so its agents' reported PRs are not pinned to any repository
        // (the post-push reconcile is blanked): a `.pr` binding is UNRESOLVED there, never the declared repo.
        const prRepo = convergeConnectorRepo(n.connector?.payload?.pr, (id) => (options.repoless === true ? null : (agentRepo.get(id) ?? null)));
        if (prRepo !== null) repos.add(prRepo);
        else unresolved.push(n.id);
        break;
      }
      case "wait":
      case "human":
        break;
      default: {
        const never: never = kind;
        unresolved.push(String(never));
      }
    }
  }
  return { repos: [...repos], unresolved };
}

/** The auth-mode decision on a {@link deliveryGraphRepoScope}: with auth enabled (a verified user whose
 *  repository access is checked) any unresolved node refuses the dispatch — its write access cannot be
 *  verified; with auth disabled (anonymous / machine callers pass every repository check) nothing changes.
 *  Returns the refusal message, or `null` to admit. */
export function unresolvedRepoRefusal(scope: { unresolved: readonly string[] }, caller: Caller | undefined): string | null {
  if (scope.unresolved.length === 0 || !requiresRepoAuthorization(caller)) return null;
  return (
    `node(s) ${scope.unresolved.join(", ")} act on a repository that cannot be resolved, so write access cannot be verified (issue #1189) — ` +
    "give a converge connector a literal `owner/name#N` PR, or bind it to an agent step's PR fact"
  );
}

/** The dispatch door's result: an HTTP status plus the `DeliveryGraphTextResult` body. */
export interface StagedDispatchResult {
  status: 202 | 400 | 401 | 403 | 409;
  body: DeliveryGraphTextResult;
}

/**
 * The ONE operator dispatch flow for a staged proposal, keyed by `body.digest` (issue #1061 — shared
 * by `dispatchDeliveryGraph` and the one-call `compileAndDispatchDeliveryGraph`, so the two doors can
 * never drift). Validates the dispatch fields, loads the live staged proposal, and launches it.
 *
 * `expectedGraphJson` (optional) pins the LOSSLESS graph identity the caller just staged: the digest is
 * computed over the REDACTED semantic BPMN, so a concurrent re-stage of a credential-/payload-different
 * graph can overwrite the same digest row between the caller's stage and this load. When supplied, a
 * loaded proposal whose raw graph JSON differs is refused (409) BEFORE anything launches (#1061 review).
 */
export async function dispatchStagedProposal(app: DispatchApp, body: unknown, expectedGraphJson?: string, caller?: Caller, checker: RepoAccessChecker = repoAccess): Promise<StagedDispatchResult> {
  const digest = body && typeof body === "object" && "digest" in body && typeof body.digest === "string" ? body.digest.trim() : "";
  if (digest === "") {
    app.log.warn("dispatch-delivery-graph rejected: missing digest");
    return { status: 400, body: { ok: false, error: "request body must carry a `digest` naming the staged proposal to dispatch" } };
  }
  const idemRaw = body && typeof body === "object" && "idempotencyKey" in body && typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
  const idempotencyKey = idemRaw !== "" ? idemRaw : undefined;

  // Run-level timeout overrides (#505) — exposed at submission, validated as ISO-8601 durations here so
  // an invalid value is a clean 400 (never a deployed, uninterpretable timer). Absent → runner defaults.
  const rawTimeouts: Record<"nodeTimeout" | "probeTimeout" | "escalationSlaTimeout", unknown> =
    body && typeof body === "object"
      ? {
          nodeTimeout: "nodeTimeout" in body ? body.nodeTimeout : undefined,
          probeTimeout: "probeTimeout" in body ? body.probeTimeout : undefined,
          escalationSlaTimeout: "escalationSlaTimeout" in body ? body.escalationSlaTimeout : undefined,
        }
      : { nodeTimeout: undefined, probeTimeout: undefined, escalationSlaTimeout: undefined };
  const timeouts: { nodeTimeout?: string; probeTimeout?: string; escalationSlaTimeout?: string } = {};
  for (const field of ["nodeTimeout", "probeTimeout", "escalationSlaTimeout"] as const) {
    const parsed = validateDurationOverride(rawTimeouts[field]);
    if (!parsed.ok) {
      const shown = truncateForEcho(parsed.invalid);
      app.log.warn("dispatch-delivery-graph rejected: invalid duration", { field, value: shown, invalidLength: parsed.invalid.length });
      return { status: 400, body: { ok: false, error: `\`${field}\` must be an ISO-8601 duration (e.g. \`PT2H\`); got \`${shown}\`` } };
    }
    if (parsed.value !== undefined) timeouts[field] = parsed.value;
  }

  // Issue #2053: an optional priority for the run; absent, the run takes that of the batch that staged the graph.
  const priority = parsePriority(body && typeof body === "object" && "priority" in body ? body.priority : undefined);
  if (!priority.ok) {
    app.log.warn("dispatch-delivery-graph rejected: invalid priority");
    return { status: 400, body: { ok: false, error: priority.error } };
  }

  // Opt-in escalation steward (issue #889) — when the dispatch body sets `autoResolveEscalations`,
  // the run's escalations (and any `converge*` connector's enrolled PR) become eligible for steward
  // auto-resolution. Default off.
  // Absent ⇒ the project default NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT (issue #1357); explicit false opts out.
  const autoResolveEscalations = explicitAutoResolveEscalations(body);

  // Host-git provisioning override (#684/#686) — the OPTIONAL `owner/repo` + base branch the run's
  // `agent` nodes implement against. When both are present the runner seeds the canonical
  // `io.nanobpm.agentTask.repository` isolation envelope (`repoEnvelopeVars`) onto every agent cell's
  // job so it provisions a throwaway clone instead of mutating the worker's launch dir. `repository` is
  // shape-validated here (mirrors `repoEnvelopeVars`' own `owner/repo` allowlist) so a malformed value
  // is a clean 400 rather than a silently-dropped envelope; both absent → no envelope (legacy behaviour).
  const repoRaw = body && typeof body === "object" && "repository" in body && typeof body.repository === "string" ? body.repository.trim() : "";
  let repository: string | undefined;
  if (repoRaw !== "") {
    if (repoRaw.length > 255 || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repoRaw) || /\.git$/i.test(repoRaw)) {
      const shown = truncateForEcho(repoRaw);
      app.log.warn("dispatch-delivery-graph rejected: invalid repository", { value: shown });
      return { status: 400, body: { ok: false, error: `\`repository\` must be an \`owner/repo\` reference; got \`${shown}\`` } };
    }
    repository = repoRaw;
  }
  const baseRaw = body && typeof body === "object" && "baseBranch" in body && typeof body.baseBranch === "string" ? body.baseBranch.trim() : "";
  let baseBranch: string | undefined;
  if (baseRaw !== "") {
    // `baseBranch` becomes the isolation envelope's `ref` — a real Git ref the harness checks out and
    // branches off. Gate it with the canonical conservative branch-name allowlist (`app/plan.ts`,
    // shared with the epic/feature launch paths) so whitespace, shell metacharacters, newlines, a
    // leading `-`, `..`/`//`, etc. are a clean 400 rather than an invalid-ref/argument-parsing edge
    // case in a downstream git invocation.
    if (baseRaw.length > 255 || !isPlausibleBranchName(baseRaw)) {
      const shown = truncateForEcho(baseRaw);
      app.log.warn("dispatch-delivery-graph rejected: invalid baseBranch", { value: shown });
      return { status: 400, body: { ok: false, error: `\`baseBranch\` must be a plausible git branch name; got \`${shown}\`` } };
    }
    baseBranch = baseRaw;
  }

  // Repository provisioning (issue #729 / #739): a delivery-graph run whose `agent` nodes implement
  // against a repo MUST provision an ISOLATED clone per cell — silently dispatching envelope-less (issue
  // #684's field failure) let concurrent fan-out workers on one host share and clobber a single launch
  // dir. The operator supplies EITHER a run-level `repository` + `baseBranch` (the fallback default for
  // nodes that don't declare their own), OR `repoless: true` for a genuinely checkout-less graph, OR —
  // when every agent node declares its OWN `repository` (#739) — NEITHER. The remaining invariant (no
  // agent node resolves to NO repository on a non-`repoless` run) is checked AFTER the staged graph is
  // loaded below, since the request alone cannot see whether every node is self-provisioned.
  const hasRepoless = body !== null && typeof body === "object" && "repoless" in body;
  const repolessRaw = hasRepoless ? body.repoless : undefined;
  // `repoless` is a `true`-ONLY opt-out, exactly as the OpenAPI `oneOf` models it: it is `enum: [true]`
  // on the repoless variant and NOT a member of the other variants (`additionalProperties: false`).
  // So reject any present-but-not-`true` value — `false`, `"yes"`, `0`, … — rather than silently folding
  // `repoless: false` into the "not repoless" path.
  if (hasRepoless && repolessRaw !== true) {
    app.log.warn("dispatch-delivery-graph rejected: repoless is a true-only opt-out", { type: typeof repolessRaw });
    return {
      status: 400,
      body: {
        ok: false,
        error: "`repoless` is a `true`-only opt-out — omit it to provision a repository (with `repository` + `baseBranch`, or per-node declared repositories), or set `repoless: true` to dispatch a checkout-less graph",
      },
    };
  }
  const repoless = repolessRaw === true;
  // `repository` and `baseBranch` are a PAIR (the `DeliveryGraphDispatchWithRepository` variant requires
  // both): one without the other would launch agent work without the operator's intended base branch (or
  // repo). Reject an incomplete pair here so every door sharing this flow enforces it, edge or not.
  if ((repository === undefined) !== (baseBranch === undefined)) {
    app.log.warn("dispatch-delivery-graph rejected: incomplete repository/baseBranch pair");
    return {
      status: 400,
      body: { ok: false, error: "`repository` and `baseBranch` must be supplied together — pass both, or neither" },
    };
  }
  if (repoless && (repository !== undefined || baseBranch !== undefined)) {
    app.log.warn("dispatch-delivery-graph rejected: repoless with repository/baseBranch");
    return {
      status: 400,
      body: { ok: false, error: "`repoless: true` is mutually exclusive with `repository`/`baseBranch` — pass one or the other, not both" },
    };
  }

  // Load the live staged proposal for this digest — refuses an unknown/expired/superseded/already-
  // dispatched digest cleanly (no run is launched).
  const proposal = await getStagedProposal(app.data, digest);
  if (!proposal) {
    app.log.warn("dispatch-delivery-graph rejected: no live staged proposal", { digest });
    return {
      status: 400,
      body: { ok: false, error: `no staged proposal for digest ${digest} — it may have been dispatched, superseded, or aged out; recompile to re-stage it` },
    };
  }

  if (expectedGraphJson !== undefined && proposal.graph !== expectedGraphJson) {
    app.log.warn("dispatch-delivery-graph refused: staged graph replaced before dispatch", { digest });
    return {
      status: 409,
      body: {
        ok: false,
        error: `staged proposal ${digest} was replaced by a different graph (same digest) before dispatch; NOT launched — retry the call`,
      },
    };
  }

  // The stored graph was validated at stage time; dispatch re-compiles it to derive the run-row shape.
  // Snapshot the proposal's stage revision NOW so the terminal `markProposalDispatched` can guard its
  // flip against a concurrent re-stage that overwrites this same-digest row with a newer graph after we
  // read it (issue #778 review — thread dispatchDeliveryGraph.ts:243).
  const stageSeq = proposal.stage_seq;
  let graph: unknown;
  try {
    graph = JSON.parse(proposal.graph);
  } catch (err) {
    app.log.error("dispatch-delivery-graph: stored graph is corrupt", { digest });
    // Fail closed: a corrupt graph can never launch, so retire the proposal (→ `expired`) instead of
    // leaving an undismissable `staged` row that fails every dispatch attempt the same way. Guard the
    // expiry on the SAME `stage_seq` we read the corrupt graph at — a concurrent re-stage that overwrites
    // this same-digest row with a fresh (valid) graph in the window between `getStagedProposal` and this
    // update bumps `stage_seq`, so the guard makes the expiry a no-op rather than retiring a revision we
    // never inspected (issue #778 review — thread dispatchDeliveryGraph.ts:188, same revision guard as the
    // terminal `markProposalDispatched` below).
    await markProposalExpired(app.data, digest, stageSeq);
    return { status: 400, body: { ok: false, error: `staged proposal ${digest} is corrupt: ${err instanceof Error ? err.message : String(err)}` } };
  }

  // Per-node provisioning invariant (#739): now that the graph is loaded, reject a non-`repoless` run
  // in which some `agent` node resolves to NO repository — it declared none AND no run-level fallback
  // was supplied. Such a cell would silently share the worker's launch dir (issue #684), so fail loudly
  // with a clean 400 here rather than surfacing later as a launch-time throw (a 500). A graph in which
  // EVERY agent node resolves a repository (declared, or defaulted from the run level) passes — a fully
  // node-provisioned cross-repo graph needs neither a run-level repository nor `repoless`. The runner
  // re-enforces this at seed time (defense in depth). Guarded on a well-formed graph; a malformed one
  // falls through to `dispatchDeliveryGraphRun`'s own validation below.
  if (!repoless) {
    const graphErrors = validateDeliveryGraph(graph);
    if (graphErrors.length === 0) {
      // biome-ignore lint/plugin: validated staged graph narrowed to its contract after validateDeliveryGraph
      const typedGraph = graph as DeliveryGraph;
      const unresolved = unresolvedAgentRepoNodes(typedGraph, { repository, baseBranch });
      if (unresolved.length > 0) {
        app.log.warn("dispatch-delivery-graph rejected: unprovisioned agent node(s)", { digest, unresolved });
        return {
          status: 400,
          body: {
            ok: false,
            error:
              `${unresolved.length} agent node(s) resolve to no repository (${unresolved.join(", ")}): each must declare its own ` +
              "`repository`, or the dispatch must supply a run-level `repository` + `baseBranch` fallback, or set `repoless: true` " +
              "for a genuinely checkout-less graph — dispatching an unprovisioned node would silently share the worker's launch dir (issue #684/#739)",
          },
        };
      }
    }
  }

  // Issue #1189: every repository this run can act on — ONE derivation (`deliveryGraphRepoScope`) feeds
  // the write-access check, the escalation candidate-group routing and the ownership snapshot below. A
  // verified user must have write access to EVERY one before anything is claimed or launched.
  const effectiveRepos = new Set<string>();
  if (repository !== undefined) effectiveRepos.add(repository);
  if (validateDeliveryGraph(graph).length === 0) {
    // biome-ignore lint/plugin: validated staged graph narrowed to its contract after validateDeliveryGraph
    const scope = deliveryGraphRepoScope(graph as DeliveryGraph, { repository, baseBranch, repoless: repolessRaw === true });
    const refusal = unresolvedRepoRefusal(scope, caller);
    if (refusal !== null) {
      app.log.warn("dispatch-delivery-graph refused: unauthorizable repository", { digest, nodes: scope.unresolved });
      return { status: 400, body: { ok: false, error: refusal } };
    }
    for (const r of scope.repos) effectiveRepos.add(r);
  }
  for (const repo of effectiveRepos) {
    const access = await checker.check(caller, repo);
    if (!access.ok) {
      app.log.warn("dispatch-delivery-graph refused: no write access", { digest, repo });
      return { status: access.status, body: { ok: false, error: access.body.detail } };
    }
  }
  const routingRepo = routingRepository(effectiveRepos);

  // Derive the dispatch run key (issue #778, Option C). Honour an explicit operator-supplied
  // `idempotencyKey` verbatim — a BLANK/whitespace-only key is already normalised to `undefined` at the
  // request edge (`idemRaw`/`idempotencyKey` above), so `=== undefined` here covers both "omitted" and
  // "blank" (issue #778 review — thread dispatchDeliveryGraph.ts:243, already handled upstream). When the
  // staged graph carries credential-bearing values that redaction strips from the content-addressed
  // digest, that digest is NOT a faithful identity — two credential-differing graphs share it — so a
  // keyless dispatch is refused by the dispatch core. The cockpit UI posts no idempotency-key field, so
  // supply a STABLE server-side key derived from THIS proposal's parsed graph in canonical form
  // (`stableProposalRunKey`); a faithful-digest graph keeps its digest identity (key left undefined). A
  // malformed graph falls through to the core's own validation.
  let dispatchRunKey: string | undefined = idempotencyKey;
  if (dispatchRunKey === undefined) {
    const graphErrors = validateDeliveryGraph(graph);
    if (graphErrors.length === 0) {
      // biome-ignore lint/plugin: validated staged graph narrowed to its contract after validateDeliveryGraph
      const typedGraph = graph as DeliveryGraph;
      if (graphCarriesRedactedSecrets(typedGraph)) dispatchRunKey = stableProposalRunKey(digest, typedGraph);
    }
  }

  // Fence the LAUNCH on this approval (issue #1111 review — thread deliveryGraphDispatch.ts:199): the
  // run-row claim alone cannot stop a second overlapping request that read this same staged revision
  // from relaunching once the first's instance has ended. So the core consumes the proposal ATOMICALLY
  // (`staged`→`dispatched`, pinned to `stageSeq`) after winning the run claim and BEFORE launching; the
  // loser aborts with `fenced`. An equivalent re-stage that bumped `stage_seq` in our window is the same
  // graph, so it is consumed at its current revision. A failed launch returns the approval.
  let consumedSeq: number | null = null;
  const launchFence = {
    acquire: async (): Promise<boolean> => {
      if (await markProposalDispatched(app.data, digest, stageSeq)) {
        consumedSeq = stageSeq;
        return true;
      }
      const restaged = await getStagedProposal(app.data, digest);
      if (restaged && isEquivalentReStage(restaged, proposal.graph) && (await markProposalDispatched(app.data, digest, restaged.stage_seq))) {
        consumedSeq = restaged.stage_seq;
        return true;
      }
      return false;
    },
    release: async (): Promise<void> => {
      if (consumedSeq !== null) await markProposalUndispatched(app.data, digest, consumedSeq);
      consumedSeq = null;
    },
  };
  // Issue #1189: a proposal staged by `sequenceIssues` carries its submitter on the staged REVISION it
  // consumed (`stagedRun(digest, stage_seq)`) — a re-stage through any door takes a new seq and so never
  // inherits it. The submitter is recorded on the run BEFORE the engine starts (the pre-launch hook), so a
  // connector enrolling a PR from the new instance can never read it ownerless or as a previous launch's;
  // the process key is bound once the instance exists.
  let launchedOwner: EscalationOwnership = ownerlessOwnership(routingRepo);
  const dispatched = await dispatchDeliveryGraphRun(app, graph, {
    runKey: dispatchRunKey,
    title: proposal.title,
    repository,
    baseBranch,
    repoless,
    expectedDigest: digest,
    autoResolveEscalations,
    priority: priority.priority,
    launchFence,
    ...timeouts,
    escalationCandidateGroup: launchedOwner.escalationCandidateGroup,
    beforeLaunch: async (runKey) => {
      const staged = consumedSeq === null ? ownerlessOwnership(routingRepo) : recordedOwnership(app.data, stagedRun(digest, consumedSeq), routingRepo);
      // Issue #1940: a verified user's dispatch bounds the run's PR enrollments by the repositories
      // authorized at THIS dispatch, independently of the staged revision's escalation ownership (a stage
      // through compile-and-dispatch records none). Anonymous and machine dispatches stay unscoped.
      // A verified MACHINE dispatch is exempt from repository authorization even when it launches a
      // revision a user staged (whose assignee it keeps), so the exemption is recorded explicitly.
      launchedOwner = requiresRepoAuthorization(caller)
        ? { ...staged, authorizedRepos: [...effectiveRepos], repoScopeExempt: false }
        : caller?.kind === "client"
          ? { ...staged, authorizedRepos: null, repoScopeExempt: true }
          : staged;
      // Mandatory, not best-effort: a launch whose scope was not persisted would enroll PRs ownerless,
      // so a failed write fails the claim (and returns the approval) instead of launching.
      await persistSubmitterBeforeLaunch(app.data, { kind: "delivery", subjectKey: runKey }, launchedOwner, routingRepo);
      const batchRunId = await linkBatchGraph(app.data, digest, consumedSeq, runKey);
      return { escalationAssignee: launchedOwner.escalationAssignee, escalationCandidateGroup: launchedOwner.escalationCandidateGroup, batchRunId };
    },
  });
  if (dispatched.ok && !dispatched.alreadyRunning && dispatched.processInstanceKey) {
    // Bind the launched instance to the attribution recorded pre-launch (same snapshot, never a reread).
    await recordSubmitter(app.data, { kind: "delivery", subjectKey: dispatched.runKey, processKey: dispatched.processInstanceKey }, launchedOwner);
  }
  if (!dispatched.ok && dispatched.fenced) {
    return {
      status: 409,
      body: { ok: false, error: `staged proposal ${digest} was already dispatched by a concurrent request; it was NOT launched again — re-stage it to run it again` },
    };
  }
  if (!dispatched.ok) {
    app.log.warn("dispatch-delivery-graph refused: compile", { digest, errors: dispatched.errors.length });
    const outBody: DeliveryGraphTextResult = {
      ok: false,
      error: `graph failed validation: ${dispatched.errors.length} error(s)`,
      errors: dispatched.errors,
    };
    return { status: 400, body: outBody };
  }

  // Retire the proposal from the staged list — the run now shows in the in-flight grid. Guard against
  // an `idempotencyKey` that short-circuits onto an ALREADY-running run of a DIFFERENT graph: in that
  // case `dispatchDeliveryGraphRun` returns that other run's `digest`, so THIS proposal's graph was
  // never launched. Consuming it then would mark a proposal `dispatched` that never ran. Only retire the
  // proposal when the live run is genuinely this proposal's graph (`dispatched.digest === digest`).
  if (dispatched.digest !== digest) {
    app.log.warn("dispatch-delivery-graph refused: idempotencyKey bound to a different running graph", {
      digest,
      runDigest: dispatched.digest,
      runKey: dispatched.runKey,
    });
    return {
      status: 409,
      body: {
        ok: false,
        error: `idempotencyKey is already bound to a different running delivery graph (digest ${dispatched.digest}); the staged proposal ${digest} was NOT dispatched — retry with a fresh idempotencyKey (or none)`,
      },
    };
  }

  // Even when `dispatched.digest === digest`, that equality does NOT prove the short-circuited run is
  // THIS graph: the digest is content-addressed over the REDACTED `semanticBpmn`, so two graphs whose
  // AUTHORED values differ only in redacted-away material share it (the very reason a keyless secret-
  // bearing dispatch is refused upstream). An EXPLICIT `idempotencyKey` bypasses the lossless server-side
  // `stableProposalRunKey`, so a caller who re-uses one key across two such digest-colliding graphs (which
  // occupy the SAME digest-keyed proposal row, one re-staged over the other) would short-circuit onto the
  // FIRST graph's still-running run — `dispatched.alreadyRunning` — while the re-staged graph never
  // launched. Consuming the proposal then marks a graph `dispatched` that never ran. The run row now
  // persists a LOSSLESS identity fingerprint (migration 113), and the dispatch core reports
  // `identityConfirmed` — true when the running run's fingerprint MATCHES this graph's, i.e. a legitimate
  // SAME-payload retry (a lost response / operator double-click of the identical proposal).
  //
  // The proof is the fingerprint MATCH, NOT the redaction side of the INCOMING graph: the ambiguity is
  // symmetric. A secret-bearing running run collides in digest with a graph authored LITERALLY as its
  // redacted form (`https://***@host`) — that incoming graph has `graphCarriesRedactedSecrets === false`,
  // yet it is a DIFFERENT graph from the running run, so short-circuiting onto it is just as unprovable.
  // Gating the refusal on the incoming graph's own redaction let that authored-as-redacted twin slip
  // through and consume the running secret run's proposal (issue #778 review — thread
  // dispatchDeliveryGraph.ts:320). So refuse the genuinely ambiguous CROSS-graph short-circuit whenever
  // `!identityConfirmed` (which also covers a NULL pre-migration fingerprint we cannot prove), regardless
  // of which side carries the redacted value; a same-payload retry (`identityConfirmed`) falls through and
  // consumes the proposal, preserving the idempotency contract rather than 409-ing an identical retry
  // (issue #778 review — thread dispatchDeliveryGraph.ts:332).
  //
  // The gate must fire for a KEYLESS request too, not only an explicit `idempotencyKey`. A faithful-digest
  // graph (no redacted secret) dispatched WITHOUT a key leaves `dispatchRunKey` undefined, so the core
  // falls back to the DIGEST as the run key — which a redacted twin SHARES with an earlier run that was
  // itself keyed by that digest (e.g. an explicit `idempotencyKey === digest`). The keyless twin then
  // short-circuits onto that different graph's run with `identityConfirmed === false`, so scoping the
  // refusal to explicit-key requests would mark the twin `dispatched` though it never ran. `identityConfirmed`
  // is derived from the running run's persisted fingerprint, NOT from whether a key was supplied, so a
  // legitimate keyless same-payload retry still confirms and falls through — only a genuinely unprovable
  // short-circuit is refused (issue #778 review — thread dispatchDeliveryGraph.ts:325).
  if (dispatched.alreadyRunning && !dispatched.identityConfirmed) {
    app.log.warn("dispatch-delivery-graph refused: already-running short-circuit cannot prove the running run is this graph", {
      digest,
      runKey: dispatched.runKey,
    });
    return {
      status: 409,
      body: {
        ok: false,
        error:
          `this graph short-circuited onto an already-running delivery graph whose identity fingerprint does not match it, ` +
          `so its content-addressed digest (${digest}) cannot prove the running run is this exact graph; the staged proposal was NOT ` +
          "dispatched — re-dispatch with a distinct idempotencyKey per graph (or none, to use the lossless server-side key)",
      },
    };
  }
  // A fresh launch already consumed the proposal inside the fence; only a short-circuit still needs it.
  const marked = consumedSeq !== null || (await markProposalDispatched(app.data, digest, stageSeq));
  if (!marked) {
    // The row left the `staged` revision we snapshotted between our load and this flip. Distinguish the
    // two reasons it moved, because they need OPPOSITE handling:
    //   (a) an EQUIVALENT re-stage bumped `stage_seq` on a BYTE-IDENTICAL graph in our window — the run
    //       we launched IS that graph, so the still-`staged` row is a duplicate of what we just
    //       dispatched. Leaving it `staged` wedges an undismissable proposal that every future dispatch
    //       short-circuits onto our already-running run without ever consuming (issue #778 review — thread
    //       dispatchDeliveryGraph.ts:320). Consume it at its CURRENT revision.
    //   (b) a re-stage overwrote it with a DIFFERENT (credential-different) graph, or a
    //       dispatch/dismiss/supersede/expiry retired it — a newer, never-launched revision we must NOT
    //       clobber to `dispatched`.
    // Re-load and let `isEquivalentReStage` compare the LOSSLESS raw graph JSON (not the lossy digest,
    // which collapses credential-different graphs): byte-identical ⇒ equivalent re-stage (a), else (b).
    const restaged = await getStagedProposal(app.data, digest);
    if (isEquivalentReStage(restaged, proposal.graph)) {
      const consumed = await markProposalDispatched(app.data, digest, restaged?.stage_seq);
      app.log.warn("dispatch-delivery-graph: equivalent re-stage consumed at bumped revision", {
        digest,
        stageSeq,
        restagedSeq: restaged?.stage_seq,
        consumed,
      });
    } else {
      // A concurrent dispatch consumed it, or a re-stage overwrote it with a newer graph (bumping
      // stage_seq), or a dismiss/supersede/expiry retired it. The run we launched still stands; we
      // intentionally skip the mark so a newer, never-launched revision is not clobbered to `dispatched`
      // (issue #778 review).
      app.log.warn("dispatch-delivery-graph: staged revision changed before consume; mark skipped", { digest, stageSeq });
    }
  }

  const outBody: DeliveryGraphTextResult = {
    ok: true,
    status: dispatched.status,
    runKey: dispatched.runKey,
    digest: dispatched.digest,
    sideEffecting: dispatched.sideEffecting,
    alreadyRunning: dispatched.alreadyRunning,
  };
  if (dispatched.processInstanceKey !== undefined) outBody.processInstanceKey = dispatched.processInstanceKey;
  if (dispatched.processDefinitionId !== undefined) outBody.processDefinitionId = dispatched.processDefinitionId;
  if (dispatched.effective !== undefined) outBody.effective = dispatched.effective;
  outBody.warnings = dispatched.alreadyRunning ? [ALREADY_RUNNING_WARNING] : [];
  return { status: 202, body: outBody };
}

export default defineOperation("dispatchDeliveryGraph", async ({ body, caller }, app) => {
  // Issue #1189: an operator-only command (no-op with auth disabled — the single operator).
  const operator = requireOperator(caller);
  if (!operator.ok) return { status: operator.status, body: { ok: false, error: operator.body.detail } };
  return dispatchStagedProposal(app, body, undefined, caller);
});
