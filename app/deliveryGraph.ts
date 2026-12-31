// nano-workforce — the pure, side-effect-free SEMANTIC validator for an agent-authored delivery
// graph (ADR 0005, slice S0). The `DeliveryGraph` SHAPE is validated at the edge by the openapi
// schema (`openapi.yaml` → generated `DeliveryGraph` contract); this module validates the semantics
// the JSON Schema CANNOT express and that a compiler/runner must be able to trust before it does
// anything:
//
//   • unknown `kind` — a node whose `kind` is not in the CLOSED allowlist (the trust boundary,
//     Decision 1/2). Defensive because the body arrives untyped from a request.
//   • duplicate node id — two nodes sharing an id, which would make every edge to it ambiguous.
//   • dangling edge — an edge endpoint (`from`/`to`) that names no node in the graph.
//   • bad `from` reference — a qualified `<nodeId>.<fact>` whose fact is not declared in that node's
//     typed `emits[]` (Decision 3/4 — binds are validated, not stringly).
//   • cycle — the edge set must be a DAG (discovered-fact dependencies flow forward only).
//
// It is modelled on the epic-set validator `validateEpicSet` (app/plan.ts): a PURE in-memory walk
// that runs BEFORE any side effect. Unlike `validateEpicSet` (which throws at the first offending
// edge), this COLLECTS every error and returns them, so a co-designing agent gets ONE actionable,
// path-qualified list per compile attempt (the S1 compiler surfaces them as `{ ok:false, errors }`).
// Every error carries a JSON-path-qualified `path` (`nodes[2].kind`, `edges[1].from`, …) so the
// caller can point the author straight at the offending input.

import { TRANSCRIPT_URL_BASE_VAR } from "./agentic/transcript-url.ts";
import { isPlausibleBranchName } from "./baseBranch.ts";
import { isEnvKey } from "./contracts.ts";
import { isConvergeTarget } from "./convergeTargets.ts";
import { type BoundFact, resolveConvergePr } from "./deliveryConnector.ts";
import { isNodeLandValue, isRawConvergeMergeJobType, missingCompletionPolicyMessage, NODE_COMPLETION_POLICIES, NODE_LAND_VALUES } from "./nodePolicy.ts";
import { parseIssue } from "./plan.ts";
import { BACKOFFS, hasEmbeddedCredential, hasEmbeddedUrl, hasSchemeRelativeAuthority, isBackoff, isUrlShaped, redactEmbeddedCredentialUrl, redactEmbeddedSchemeRelativeUrl, redactEmbeddedUrl, redactString } from "./readiness.ts";
import { isResolvableRepo } from "./repoEnvelope.ts";
import { PUSH_EVIDENCE_ATTEMPT_VAR } from "./supervisorPushBridge.ts";

/** The CLOSED node-kind allowlist (ADR 0005 Decision 2) — the trust boundary. Extensible only by a
 * deliberate ADR/PR (add the openapi variant + a case here), never by a graph author. Kept as the
 * single source of truth for "which kinds are legal" so the validator and any future compiler agree. */
export const DELIVERY_NODE_KINDS = ["agent", "wait", "human", "connector"] as const;

/** Wait-emit fact names that `factSourceVar` (deliveryGraphCompiler.ts) sources from their OWN dedicated
 * probe output ahead of the declared type — the ONE list both the validator and the compiler read, so a
 * new reserved name cannot be sourced by name yet slip through the `pr`-typed-emit guard (#1887 review). */
export const WAIT_RESERVED_FACT_NAMES = ["mergedSha", "prCount", "releasedTag"] as const;
export type WaitReservedFactName = (typeof WAIT_RESERVED_FACT_NAMES)[number];
export function isWaitReservedFactName(name: string): name is WaitReservedFactName {
  return WAIT_RESERVED_FACT_NAMES.some((n) => n === name);
}

/** A node's `kind`, narrowed to the closed allowlist. */
export type DeliveryNodeKind = (typeof DELIVERY_NODE_KINDS)[number];

/** The CLOSED emitted-fact type allowlist (ADR 0005 Decision 3/4) — mirrors the `DeliveryFact.type`
 * enum in `openapi.yaml`. Kept as the single source of truth so the semantic validator rejects an
 * untyped/unknown fact type even when the OpenAPI shape validator is bypassed (a directly-invoked
 * delegate), since later compilation/execution steps rely on this allowlist. `pr` (issue #548) is the
 * PR-reference type an `agent` node emits for the PR it opened (`owner/repo#N`), so a downstream
 * `connector[converge*]` / `wait[pr]` node LATE-BINDS its target PR from that fact instead of a
 * hardcoded literal (the canonical `agent → connector[converge-merge] → wait[pr, merged]` shape). */
export const DELIVERY_FACT_TYPES = ["string", "number", "boolean", "artifact", "version", "url", "pr"] as const;

/** An emitted fact's declared `type`, narrowed to the closed allowlist. */
export type DeliveryFactType = (typeof DELIVERY_FACT_TYPES)[number];

/** The SCALAR emitted-fact types a guarded edge's `when` may reference (ADR 0005 S7). A guard is an
 * equality test `fact == literal`, so only a scalar (single-valued, comparable) fact can be guarded —
 * `artifact`/`version`/`url` are compound/opaque handles and are rejected as guard subjects. Kept as
 * the single source of truth so the validator and the compiler agree on what is guardable. */
export const DELIVERY_GUARD_SCALAR_TYPES = ["string", "number", "boolean"] as const;

/** A guardable scalar fact type, narrowed from the closed emitted-fact allowlist. */
export type DeliveryGuardScalarType = (typeof DELIVERY_GUARD_SCALAR_TYPES)[number];

/** True when `type` is a guardable SCALAR (`string`/`number`/`boolean`) — the closed set a `when`
 * guard may reference. */
export function isDeliveryGuardScalarType(type: unknown): type is DeliveryGuardScalarType {
  if (typeof type !== "string") return false;
  for (const t of DELIVERY_GUARD_SCALAR_TYPES) if (t === type) return true;
  return false;
}

/** A machine-readable classification of a semantic failure, so a caller can branch on the error
 * class (unknown-kind / dangling / cycle / bad-`from`) without string-matching the message. */
export type DeliveryGraphErrorCode =
  | "empty-graph"
  | "invalid-graph-name"
  | "too-many-nodes"
  | "too-many-edges"
  | "too-many-emits"
  | "missing-id"
  | "invalid-id"
  | "duplicate-id"
  | "unknown-kind"
  | "missing-config"
  | "missing-required-field"
  | "duplicate-fact"
  | "invalid-fact-name"
  | "invalid-fact-type"
  | "invalid-edges"
  | "dangling-edge"
  | "bad-from"
  | "self-edge"
  | "cycle"
  | "guard-missing-equals"
  | "guard-missing-when"
  | "guard-default-conflict"
  | "bad-when"
  | "guard-type-mismatch"
  | "guard-invalid-equals"
  | "mixed-fan-out"
  | "multiple-defaults"
  | "non-exhaustive-split"
  | "exclusive-merge-parity"
  | "unsupported-on-timeout"
  | "raw-converge-node"
  | "merge-requires-converge"
  | "merge-edge-unguarded"
  | "converge-merge-type"
  | "land-policy-type"
  | "land-policy-conflict"
  | "missing-completion-policy"
  | "invalid-node-repository"
  | "invalid-node-base-branch"
  | "invalid-job-type"
  | "url-shaped-job-type"
  | "credential-in-job-type"
  | "embedded-url-in-job-type"
  | "scheme-relative-url-in-job-type"
  | "invalid-form-key"
  | "credential-in-form-key"
  | "invalid-credential-env"
  | "invalid-backoff"
  | "unbound-pr"
  | "partial-scope-close"
  | "human-unroutable-emits";

/** A single semantic validation failure. `path` is a JSON-path-qualified pointer at the offending
 * input (`nodes[2].kind`, `edges[1].from`, `nodes[0].emits[1].name`), `message` is human-actionable,
 * and `code` is the stable error class. Shaped so the S1 compiler can forward it verbatim as one of
 * its `{ ok:false, errors:[{ path, message }] }` entries. */
export interface DeliveryGraphError {
  readonly path: string;
  readonly message: string;
  readonly code: DeliveryGraphErrorCode;
}

/** Narrow an untyped value to a plain object so its fields can be read as `unknown`. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strip the characters XML 1.0's `Char` production forbids anywhere in a document: the C0 control
 * characters (except tab `#x9`, LF `#xA`, CR `#xD`), the noncharacters U+FFFE/U+FFFF, and unpaired
 * UTF-16 surrogates — none can be represented by an entity, so any of them in an element
 * `name`/`documentation` makes `layoutBpmn`/deployment reject the whole semantic BPMN. VALID astral
 * pairs are preserved; dropping an unrepresentable character is the only well-formed rendering.
 * Canonical here (the low-level graph module) so both the validator (which must REJECT such a
 * character in executable FEEL — see {@link hasXmlInvalidChars}) and the compiler (which strips it
 * from DISPLAY text) share ONE character-class definition — no drift surface. Deterministic and
 * total. */
export function stripXmlInvalidChars(value: string): string {
  return (
    value
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional — this IS the XML-1.0 control filter.
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
      // Unpaired surrogates (a high not followed by a low, or a low not preceded by a high); valid pairs stay.
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
      // XML-1.0 noncharacters just past the BMP `Char` range end (#xFFFD).
      .replace(/[\uFFFE\uFFFF]/g, "")
  );
}

/** True when `value` contains any XML-1.0-forbidden character (see {@link stripXmlInvalidChars}).
 * Defined in terms of the strip so detection and stripping can never disagree — a single source of
 * truth for the character class. Used to REJECT such a character in an executable FEEL guard literal
 * at validation time (rather than let the compiler's display-text sanitiser silently rewrite the
 * guard and route the process down the wrong edge). Deterministic and total. */
export function hasXmlInvalidChars(value: string): boolean {
  return stripXmlInvalidChars(value) !== value;
}

/** Credential redaction for a free-form connector value (`target`, `dedupeKey`, a bound
 * `payload.pr`) or an `agent.jobType` descriptor. Such a value is frequently an OPAQUE identifier —
 * `slack:#releases`, `owner/repo#42`, a `<node>.pr` ref, `pkg@version` — in which `#`/`?`/`@` are
 * MEANINGFUL, so blind {@link redactString} would mangle it (e.g. `slack:#releases` → `slack:#***`,
 * `owner/repo#42` → `owner/repo#***`). Only a value that is actually a URL — a `scheme://authority` OR a
 * scheme-relative `//authority` form ({@link isUrlShaped}), either of which can hide a credential in
 * userinfo/query/fragment (`redactString` redacts both) — is redacted in FULL (userinfo AND
 * `?query`/`#fragment`). But an embedded `//<userinfo>@` credential can also ride AFTER a non-URL
 * prefix in a free-form value that keeps a meaningful `#<digits>` PR-number handle (any prefix before
 * `#<digits>`, so `prefix //user:pass@host#42`), which the anchored {@link isUrlShaped} check misses.
 * Because a `//<userinfo>@` span is UNAMBIGUOUSLY a credential wherever it sits (an opaque id never
 * contains one), a scheme-relative `//<userinfo>@authority…` run is treated as an embedded URL and
 * redacted in FULL — userinfo AND its `?query`/`#fragment` — via {@link redactEmbeddedCredentialUrl},
 * since userinfo marks the run a URL whose `?`/`#` ARE URL syntax rather than a meaningful opaque token
 * character; an opaque `//host#42` (no userinfo) keeps its `#42` (issue #778 review — threads
 * deliveryGraph.ts:162/566, :188). An embedded ABSOLUTE URL
 * (an explicit `scheme://…` token) after a non-URL prefix (`prefix https://host/path?token=secret`)
 * likewise hides a `?query`/`#fragment` token the anchored whole-value {@link isUrlShaped} check
 * misses; its `?`/`#` ARE URL syntax (explicit scheme), so redact that token in full via
 * {@link redactEmbeddedUrl}, while a scheme-relative `//host#42` keeps its meaningful opaque `#42`
 * (issue #778 review — thread deliveryGraph.ts:181). Canonical HERE (the low-level
 * graph module, alongside {@link stripXmlInvalidChars} and the URL classifier it shares) so the
 * compiler's DISPLAY path AND `validateDeliveryGraph`'s reject/error path use ONE redactor — no drift
 * surface (issue #778 review — thread deliveryGraphCompiler.ts:1606). Deterministic and total. */
export function redactConnectorValue(value: string): string {
  // Strip XML-invalid display characters BEFORE classifying/redacting: the anchored `^(scheme:)?//`
  // check and the redaction both run on the exact string the renderer will emit. Otherwise a target
  // prefixed by an unrepresentable control char (e.g. `\x01//user:pass@host/?token=…`) fails the
  // anchored check, escapes redaction, then loses that prefix during `escapeXml`/`stripXmlInvalidChars`
  // — surfacing the credential verbatim in the BPMN name/documentation and connector escalation FEEL.
  const cleaned = stripXmlInvalidChars(value);
  // A whole-value URL gets the full redact (userinfo + query/fragment) — EXCEPT a whole-value opaque
  // scheme-relative PR ref (`//host#42`: no explicit scheme, no `//…@` credential, no `?query`), whose
  // only URL-ish payload is a MEANINGFUL `#<digits>` fragment (a PR-number handle). `isUrlShaped`
  // matches such a ref (scheme-relative `//authority`), so the whole-value branch would `redactString`
  // its `#42` → `#***` — yet the EMBEDDED contract deliberately PRESERVES the same `//host#42` (the
  // embedded redactors leave a userinfo-/query-less `//host#42` untouched). Route it through the embedded
  // path so a whole-value `//host#42` keeps its `#42` exactly like `prefix //host#42`, closing that
  // whole-value/embedded inconsistency (issue #778 review — thread deliveryGraph.ts:198). Only a
  // NUMERIC `#<digits>` fragment is a valid PR-number handle — `//host#access-token` is an
  // ordinary URL fragment that can hide a secret, so the exception REQUIRES the `//host#<digits>` shape to match
  // the whole (trimmed) value; a non-numeric fragment falls to the full whole-value redact like any
  // other URL fragment (issue #778 review — thread deliveryGraph.ts:206). An explicit
  // `scheme://host#42`, a `//user:pass@host#…` credential, or a userinfo-less `//host?token=…` query all
  // still fall to the full whole-value redact.
  // Any non-URL value keeps its meaningful `#`/`?` opaque-token characters, but still has (a) each
  // embedded ABSOLUTE-URL (`scheme://…`) token redacted in full — its `?query`/`#fragment` IS URL syntax
  // — and (b) each embedded scheme-relative `//<userinfo>@authority…` credential-URL redacted in full
  // (userinfo AND `?query`/`#fragment`), and (c) each embedded userinfo-LESS scheme-relative URL that
  // carries a `?query` (`//host?token=secret`) redacted (its `?` is unambiguously URL syntax — an opaque
  // PR ref uses a `#<digits>` fragment, never a `//…?…` query), while a userinfo-less opaque `//host#42`
  // (no `?`) keeps its `#42` (issue #778 review — thread deliveryGraph.ts:633).
  const isOpaqueSchemeRelativePrRef =
    cleaned.trim().startsWith("//") &&
    !hasEmbeddedCredential(cleaned) &&
    !cleaned.includes("?") &&
    // A NUMERIC `#<digits>` fragment after a non-empty authority (`//host#42`). Deliberately a local
    // fragment-shape test, not the PR parser: this is a redaction exemption over a free-form value,
    // and `parsePrTarget` now follows the canonical `parsePr` grammar (#856), which has no `//host` form.
    /^\/\/[^#]+#\d+$/.test(cleaned.trim());
  return isUrlShaped(cleaned) && !isOpaqueSchemeRelativePrRef
    ? redactString(cleaned)
    : redactEmbeddedSchemeRelativeUrl(redactEmbeddedCredentialUrl(redactEmbeddedUrl(cleaned)));
}

/** True when `value` contains a whitespace character that XML **attribute-value normalization**
 * rewrites to a space (literal TAB `#x9`, LF `#xA`, or CR `#xD`). Such characters are perfectly
 * valid XML `Char`s — so {@link hasXmlInvalidChars} does NOT flag them — yet when a value is emitted
 * verbatim into a raw XML attribute (`<zeebe:taskDefinition type="…">`), a conforming parser folds
 * each of them to a single space at deploy time. An executable value carrying one (e.g.
 * `senior:\nfeature`) is therefore silently deployed as a DIFFERENT worker type (`senior: feature`),
 * routing the cell to the wrong worker. Rejected — not normalized — for the same reason as
 * {@link hasXmlInvalidChars}: an executable value must never be silently mutated. Deterministic and
 * total. */
export function hasAttrNormalizedWhitespace(value: string): boolean {
  return /[\t\n\r]/.test(value);
}

/** True when `kind` is a member of the closed allowlist. */
function isDeliveryNodeKind(kind: unknown): kind is DeliveryNodeKind {
  if (typeof kind !== "string") return false;
  for (const k of DELIVERY_NODE_KINDS) if (k === kind) return true;
  return false;
}

/** True when `type` is a member of the closed emitted-fact type allowlist. */
function isDeliveryFactType(type: unknown): type is DeliveryFactType {
  if (typeof type !== "string") return false;
  for (const t of DELIVERY_FACT_TYPES) if (t === type) return true;
  return false;
}

/** A fact `name` must be a bare identifier (no dots) — mirrors openapi's `DeliveryFact.name`
 * `^[A-Za-z_][A-Za-z0-9_]*$`. `resolveFrom` RELIES on fact names being dot-free (a node id MAY
 * contain dots) to disambiguate a qualified edge `from`, so the semantic validator re-enforces the
 * pattern INDEPENDENTLY of the OpenAPI shape gate: if that gate is bypassed (a direct delegate call,
 * a test, a future internal use), a dotted fact name could otherwise make `<nodeId>.<fact>` resolution
 * ambiguous and quietly build the wrong DAG — undermining the trust boundary this validator exists to
 * hold. */
export const FACT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const FACT_NAME_MAX_LENGTH = 128;

/** The flat result variables a fleet agent worker returns on job completion — the CANONICAL node-local
 * agent result contract. Every field a `resources/prompts/*.md` output contract tells an agent to
 * return is listed here: the blocked-outcome fallback `{status, summary, question}`, the free-form
 * result fields agents commonly emit, the optional structured `delta` an implementer reports
 * (resources/prompts/feature.md), the PR identity fields, and the review/audit contract fields
 * (`plan-review.md` returns `approved`/`findings`; `conformance.md` returns `commentUrl`,
 * `hasDeviations`, and the per-slice/deviation counts). Nano propagates job-completion variables to the
 * NEAREST scope that defines each name, else the ROOT — so the compiler declares each `null` on the
 * node's subProcess (and the retry reset clears it) to keep a node's report node-local; a field omitted
 * here leaks to the shared root, where a parallel node overwrites it and a retry leaves it stale
 * (issue #863 "Previously missed"). Defined HERE, not in the compiler, so the validator's
 * reserved-fact-name set can derive from it without an import cycle.
 *
 * NOTE: these are NOT reserved as emit names — an agent MAY legitimately emit a fact named `pr` (the
 * canonical `agent → connector[converge] → wait[pr]` shape emits the PR it opened under `pr`). The
 * worker's result write and the emit publish the SAME node-local value, so they agree; the retry reset
 * clearing both is correct (the retry must re-produce the fact). Only the escalation controls and the
 * config variables the reset would wrongly null are reserved — see {@link reservedDeliveryFactNames}. */
export const AGENT_RESULT_LOCAL_VARS = [
  "status",
  "summary",
  "question",
  "output",
  "error",
  "pr",
  "prUrl",
  "pullRequest",
  "branch",
  "commits",
  "exitCode",
  "next_steps",
  "issue",
  "completed",
  "pushed",
  "truncated",
  "agentCheckpoint",
  "transcriptUrl",
  "delta",
  "approved",
  "findings",
  "commentUrl",
  "hasDeviations",
  "slicesMet",
  "slicesReduced",
  "slicesNotVerified",
  "deviationsRaised",
  "deviationsUnraised",
  // The remaining built-in prompt result contracts (issue #863 review — thread r4181321969). Each is a
  // documented output of a `resources/prompts/*.md` agent that a delivery node may run; omitted here it
  // would write at the shared ROOT, where a parallel node overwrites it and a retry retains a stale
  // value:
  //   • `dependsOn` — fix-ci.md / rebase.md: the PR(s) that must merge first (`waiting-on-pr`).
  //   • `adversarialFindings` / `adversarialSummary` / `adversarialMinor` — adversarial-review.md.
  //   • `scopeBlocked` / `scopeBlockReason` — scope-classify.md.
  //   • `tasks` — plan.md (the decomposed task list).
  //   • `result` / `conflicts` / `failing` — trial-merge.md.
  //   • `adopted` / `goalMet` — the delivery-graph idempotency preflight (#1014): an agent that adopts
  //     an existing PR reports whether that PR already meets the node's goal; the producer gate reads
  //     both, so they must stay node-local (a sibling's `goalMet` must never gate this node).
  "adopted",
  "goalMet",
  "dependsOn",
  "adversarialFindings",
  "adversarialSummary",
  "adversarialMinor",
  "scopeBlocked",
  "scopeBlockReason",
  "tasks",
  "result",
  "conflicts",
  "failing",
  // `note` — plan.md's free-text operator note (returned alongside `{ tasks: [] }`). It MUST be
  // node-local: left at the shared root, a parallel node's `note` overwrites it. The escalation
  // retry-guidance control is the DISTINCT `escalationNote` (ESCALATION_LOCAL_VARS) precisely so this
  // worker result can never be read back as operator input (PR #863 "Previously missed").
  "note",
  // `friction` — the OPTIONAL self-reported friction notes every `senior:*` agent may return (issue
  // #1101, `AgentFrictionNote[]` in app/friction.ts). Node-local so the in-body `pr.capture-friction`
  // step (issue #1104) captures THIS node's notes, never a parallel sibling's, and a retry clears them.
  "friction",
] as const;

/** The fixed result metadata the delivery-connector worker returns on every job completion
 * (`connectorOutcome`/`connectorDedupeKey`/`connectorDetail` — see `dispatchConnector` in
 * app/deliveryConnector.ts). Like the agent result set, these are declared node-local and cleared on
 * retry so two parallel connectors never overwrite one shared root result. Defined HERE so the
 * validator's reserved set can derive from it without a cycle. */
export const CONNECTOR_RESULT_LOCAL_VARS = [
  "connectorOutcome",
  "connectorDedupeKey",
  "connectorDetail",
] as const;

/** The human-node scratch a `human` subProcess writes/reads while the operator completes (or times out
 * of) its user task — the emit scratch the task output mapping captures (`humanEmitValue`/
 * `humanEmitArtifact`), the task's fixed outcome/note (`humanOutcome`/`humanNote`), and the form
 * controls the output mapping SELECTS from (`value`/`resolvedArtifact`/`note`). None of these is
 * node-unique, so left at the shared ROOT they cross-publish between parallel human nodes exactly as an
 * un-localised agent/connector result once did (PR #863 review, thread r4199949849 "Isolate human
 * subprocess scratch state"): if human A completes while human B times out WITHOUT producing a value,
 * B's subProcess output reads A's root `humanEmitValue`/`humanEmitArtifact` and publishes it as B's own
 * `<el>_<fact>`; likewise a B that completes on a blank form reads A's root `value`/`resolvedArtifact`.
 * Declared node-local on each human subProcess (seeded `=null`, like the agent/connector result sets)
 * so Nano's nearest-scope propagation lands each human's capture inside its OWN subProcess. The
 * node's explicit fact-named control (`<factName>`, read first by a bespoke single-emit form) is
 * localised ALONGSIDE this set from the node's declared emits, since it is dynamic per node. Defined
 * HERE (the validator's home) so the reserved set stays derivable without a cycle. */
export const HUMAN_RESULT_LOCAL_VARS = [
  "humanEmitValue",
  "humanEmitArtifact",
  "humanOutcome",
  "humanNote",
  "value",
  "resolvedArtifact",
  "note",
] as const;

/** The escalation-completion variable that chooses how a parked `agent`/`connector` node resumes
 * (retry-node resolution): completing a `__esc` / `__contract` escalation with `{ decision: "retry" }`
 * re-runs the node's job; any other value — or none — continues past it. Defined HERE (the validator's
 * home) so {@link ESCALATION_LOCAL_VARS} derives from it and the compiler imports the ONE source —
 * never a second hardcoded `"decision"` that could drift. */
export const ESCALATION_DECISION_VAR = "decision";
export const ESCALATION_DECISION_RETRY = "retry";

/** The escalation-completion variable that carries the operator's optional retry-guidance note
 * (retry-node resolution): on `decision: "retry"` the retry reset appends it to the agent's prompt as
 * "Operator guidance for this retry: …". Named `escalationNote` — NOT the plain `note` — because the
 * escalation form's controls live in the SAME node-local subProcess scope a worker's job-completion
 * result propagates into, and `note` is a documented WORKER RESULT field (`resources/prompts/plan.md`
 * returns one): an operator who retries WITHOUT a note (the form permits omitting it) would otherwise
 * have the previous attempt's worker-produced `note` fed back to the agent as if it were operator
 * guidance (PR #863 Copilot "Previously missed", deliveryGraphCompiler.ts:2156). The plain `note`
 * name is instead a node-local WORKER RESULT field ({@link AGENT_RESULT_LOCAL_VARS}), so no emit or
 * escalation control can alias it. Defined HERE (the validator's home) so {@link ESCALATION_LOCAL_VARS}
 * derives from it and the compiler imports the ONE source — never a second hardcoded `"escalationNote"`
 * that could drift. */
export const ESCALATION_NOTE_VAR = "escalationNote";

/** The variables an escalation completion writes (the {@link ESCALATION_DECISION_VAR}, plus the
 * escalation form's `value` + {@link ESCALATION_NOTE_VAR}). They are declared node-LOCAL on the node's
 * subProcess so a completion never leaks into the shared root scope, where a sibling node's escalation
 * would read a stale value. Defined HERE so the validator's reserved set can derive from it without a
 * cycle. */
export const ESCALATION_LOCAL_VARS = [ESCALATION_DECISION_VAR, "value", ESCALATION_NOTE_VAR] as const;

/** The subProcess **config** variable names an `agent` node's compiled `ioMappingLines` seeds from the
 * runner's `nodeInputs.<el>`. These live in the SAME node-local subProcess scope the emit's source
 * variable occupies (a service-node fact's source is the fact's own name), so an emit named after one
 * collides with the node's own configuration. */
export const AGENT_CONFIG_VARS = ["jobType", "appendPrompt", "nodeTimeout", "slaCheckEvery", "queueWait", TRANSCRIPT_URL_BASE_VAR] as const;

/** Issue #1016: the result variables the agent work-SLA check (`pr.agent-sla-check`, inside the agent
 * node's `<el>_work` scope) returns. The engine propagates worker results verbatim, so they land in the
 * SAME node-local scope as an agent emit's source var — an agent emit with one of these names would be
 * satisfied (and published) by the SLA check's facts instead of the agent's output. Reserved for `agent`. */
export const AGENT_SLA_CHECK_RESULT_VARS = ["agentSlaExpired", "agentSlaReason", "agentSlaCheckpoint"] as const;

/** Issue #891: the compiler-owned task input that hands a retried agent its WIP checkpoint ref. It lives
 * in the same node-local scope, so an agent emit of that name would be satisfied by checkpoint plumbing. */
export const AGENT_RESUME_CHECKPOINT_VAR = "resumeFromCheckpoint";

/** Issue #1020: the result variables the same check returns in QUEUE-WAIT mode (`<el>_qChk`), reserved
 * for `agent` emits for the same reason as {@link AGENT_SLA_CHECK_RESULT_VARS}. */
export const AGENT_QUEUE_WAIT_RESULT_VARS = ["agentQueueStarved", "agentQueueReason"] as const;

/** The subProcess **config** variables a `connector` node seeds (see {@link AGENT_CONFIG_VARS}). */
export const CONNECTOR_CONFIG_VARS = ["target", "dedupeKey", "payload", "handoffLocks", "nodeTimeout"] as const;

/** The subProcess **config** variables a `wait` node seeds. A `wait` emit's source is NOT the fact's own
 * name ({@link factSourceVar} maps it to `mergedSha`/`prCount`/`resolvedArtifact`/`detail`), so these do
 * NOT collide with a wait emit — listed for completeness/derivation, not reserved against a wait emit. */
export const WAIT_CONFIG_VARS = ["gateKey", "probe", "probeTimeout", "probePollEvery"] as const;

/** The subProcess **config** variables a `human` node seeds. A `human` emit's source is NOT the fact's
 * own name ({@link factSourceVar} maps it to `humanEmitValue`/`humanEmitArtifact`), so these do NOT
 * collide with a human emit — listed for completeness/derivation, not reserved against a human emit. */
export const HUMAN_CONFIG_VARS = [
  "escalationSlaTimeout",
  "escalationAssignee",
  "prompt",
  "nodeId",
  "emitMode",
  "emitLabel",
] as const;

/** The `<el>_prr` reconcile task's node-local inputs (issue #1201; seeded by `prReconcileLines`). */
export const PR_RECONCILE_INPUT_VARS = ["prReconcileRepo", "prReconcileBase", "prReconcileBranch", "prReconcileNode", "prReconcileContinued", "prReconcileAttempt"] as const;

/** The shared late-binding/preflight scaffolding variables every node's subProcess occupies. An emit
 * named after one collides with the node's own wiring regardless of kind, so it is reserved for ALL
 * kinds. */
/** Issue #1815: the compiler-generated inputs a connector node hands the shared `delivery-connector`
 * cell (`connectorMode`/`callerElement`/`nodeElement`). They live in the call's scope, so a connector
 * emit of one of these names would publish the compiler's value as the worker's fact — reserved. */
export const CONNECTOR_CELL_INPUT_VARS = ["connectorMode", "callerElement", "nodeElement"] as const;

/** Issue #1916: the compiler-generated inputs a human node hands the shared `delivery-human` cell. They
 * live in the call's scope, where the callActivity's output mapping selects a fact-named answer first,
 * so a human emit of one of these names would publish the compiler's value (and satisfy the
 * required-fact gate on an empty answer) — reserved. The compiler derives its cell inputs from this. */
export const HUMAN_CELL_INPUT_VARS = ["nodeId", "nodeElement", "formKey", "prompt", "emits", "escalationAssignee", "escalationCandidateGroup", "escalationSlaTimeout"] as const;

/** Issue #1916: the variables the shared `delivery-human` cell itself WRITES into its child scope
 * (`mark-completed`/`mark-escalated` set `humanOutcome`). The caller's output mapping reads the child
 * scope fact-name-first, so a human emit of one of these would publish the cell's own value (e.g.
 * `"completed"`, satisfying the required-fact gate on an empty answer) — reserved. A test derives this
 * from every `zeebe:output` target in resources/processes/delivery-human.bpmn so it cannot drift. */
export const HUMAN_CELL_WRITTEN_VARS = ["humanOutcome"] as const;

/** PR #1908 review: the escalation routing variables (`escalationAssignee`/`escalationCandidateGroup`)
 * decide WHO an escalation is assigned to. An `agent`/`connector` emit's source IS the fact's own name,
 * so an emit of one of these would let an agent- or connector-produced value pick the escalation's
 * assignee — reserved for those kinds (a `human` reserves them via {@link HUMAN_CELL_INPUT_VARS}). */
export const ESCALATION_ROUTING_VARS = ["escalationAssignee", "escalationCandidateGroup"] as const;

export const DELIVERY_SCAFFOLDING_VARS = ["boundFacts", "nodeInputs", "nodeInputsPresent", "priority"] as const;

/** The RESERVED variable names an emitted-fact name must not collide with, **kind-aware** (issue #863
 * review — threads r4181027093 / r4181027147 / r4181322008). A reserved name is one a colliding emit
 * would genuinely break, and what breaks depends on the node kind:
 *
 *   • **Escalation controls** ({@link ESCALATION_LOCAL_VARS} — `decision`/`value`/`escalationNote`) and the shared
 *     **scaffolding** ({@link DELIVERY_SCAFFOLDING_VARS}) are reserved for EVERY kind: they occupy the
 *     node's subProcess scope and an escalation Continue / the late-binding wiring writes them no matter
 *     how the emit's source is mapped.
 *
 *   • **Config variables** are reserved ONLY for the kind whose own config they are — and only for
 *     `agent`/`connector`, the kinds whose emit source IS the fact's own name ({@link factSourceVar}).
 *     The retry reset clears every declared emit source var, so an `agent` emitting `appendPrompt`/
 *     `jobType`/`nodeTimeout`/`transcriptUrlBase`, or a `connector` emitting `target`/`payload`/
 *     `dedupeKey`/`nodeTimeout`, has its CONFIG nulled without re-entering the input mappings — the
 *     retried node activates unconfigured. An `agent` emitting `target` (a connector-only config var) is
 *     NOT a collision: an agent seeds no `target`. A cross-kind name is therefore allowed.
 *
 *   • A `wait`/`human` emit's source is a FIXED intermediate (`detail`/`mergedSha`/`prCount`/
 *     `resolvedArtifact`, `humanEmitValue`/`humanEmitArtifact`), never the fact's own name, so its config
 *     vars cannot collide with an emit source — a `wait` emitting `target` is fine. (A `human`'s shared-cell inputs ARE in its call scope —
 *     {@link HUMAN_CELL_INPUT_VARS} — and the cell's own writes, {@link HUMAN_CELL_WRITTEN_VARS} — so those are reserved.)
 *     (`decision`/`value`/`escalationNote` stay reserved for these kinds via the escalation controls.)
 *
 * The node-local RESULT sets ({@link AGENT_RESULT_LOCAL_VARS} / {@link CONNECTOR_RESULT_LOCAL_VARS})
 * are deliberately NOT reserved — with ONE exception. An agent emitting `pr` (the canonical converge
 * shape) writes the same node-local value the result field holds, so they agree, and the retry reset
 * correctly clears both. Reserving the whole set would forbid the flagship
 * `agent → connector[converge] → wait[pr]` pattern. The exception is the agent completion-control
 * `status`: the producer status gate reads that SAME node-local field as the node's completion status
 * and accepts only the terminal-success vocabulary (`AGENT_TERMINAL_SUCCESS_STATUSES` — the canonical
 * `done`/`opened`/`skipped` plus the #932 affirmative-completion aliases), so an agent emit named
 * `status` whose routing value is
 * anything else (`approved`, …) ALWAYS escalates, and `status="done"` can never take an `approved`
 * branch — the emit contract and the gate conflict. `status` is therefore reserved for an `agent`
 * (a connector has no producer status gate, so its `status` emit collides with nothing and stays
 * allowed). The #1014 adopt-guard controls `adopted`/`goalMet`/`pushed` are reserved for an agent for the same
 * reason; the rest of the result set (`pr`, `summary`, …) remains unreserved.
 * {@link validateDeliveryGraph} rejects a reserved name (fail-closed at authoring time); derived from
 * the same source-of-truth sets so it can never drift from them. */
export function reservedDeliveryFactNames(kind: DeliveryNodeKind): readonly string[] {
  const config =
    kind === "agent" ? [...AGENT_CONFIG_VARS, ...ESCALATION_ROUTING_VARS] : kind === "connector"
        ? [...CONNECTOR_CONFIG_VARS, ...CONNECTOR_CELL_INPUT_VARS, ...ESCALATION_ROUTING_VARS]
        : kind === "human"
          ? [...HUMAN_CELL_INPUT_VARS, ...HUMAN_CELL_WRITTEN_VARS]
          : [];
  // `status` is reserved ONLY for an agent (the producer-gate completion control — see the doc above),
  // as are the #1014 adopt-guard controls `adopted`/`goalMet`/`pushed`: the gate reads those same node-local
  // fields, so a routing emit of either name (`goalMet:false` to pick a branch, `adopted:true`, `pushed:true` faking an update) would
  // escalate instead of routing.
  // The #1201 post-push PR-reconcile task's inputs (`prReconcile*`) are node-local too: an emit of one
  // would be satisfied by the compiler-seeded input while the published fact stays null. So is the #1323
  // compiler-owned `pushEvidenceAttempt` tag: an emit of it would be satisfied by the attempt id.
  const completionControl =
    kind === "agent" ? ["status", "adopted", "goalMet", "pushed", ...AGENT_SLA_CHECK_RESULT_VARS, AGENT_RESUME_CHECKPOINT_VAR, ...AGENT_QUEUE_WAIT_RESULT_VARS, ...PR_RECONCILE_INPUT_VARS, PUSH_EVIDENCE_ATTEMPT_VAR] : [];
  return [...new Set<string>([...ESCALATION_LOCAL_VARS, ...DELIVERY_SCAFFOLDING_VARS, ...config, ...completionControl])];
}

/** A node `id` must match openapi's `DeliveryNodeCommon.id` `^[A-Za-z_][A-Za-z0-9_.-]*$` and stay
 * within its 128-char cap. Re-enforced here INDEPENDENTLY of the OpenAPI shape gate because later
 * compile/render steps trust these ids: an id with whitespace, a leading digit, or an over-long value
 * could otherwise pass semantic validation (a bypassed shape gate — a direct delegate call, a test)
 * and then break id-based compilation/rendering downstream. Unlike a fact name, an id MAY contain
 * dots/hyphens — `resolveFrom` splits a qualified `from` on the LAST dot, so a dotted id stays
 * resolvable while dot-free fact names keep `<nodeId>.<fact>` unambiguous. */
const NODE_ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const NODE_ID_MAX_LENGTH = 128;

/** Issue #858: a delivery-graph `agent` node's `prompt` is PLANNER/authored free text — no code path
 * injects a `Closes #N` for it (unlike the single-issue `feature.ts` path, which owns its whole
 * issue). The field case (delivery graph `5e36636255ab`, node `i12`) paired a brief scoped to ONE of
 * an issue's three acceptance criteria with "…and open a PR that closes it", so the agent wrote
 * `Closes #N` and the remainder was silently dropped. The planner/feature/scope-gate prompt contracts
 * (resources/prompts/{plan,feature,scope-classify}.md) carry the prose rule; THIS is the deterministic
 * compile/lint-time guard the issue asks for ("validate this at graph compile/lint time: an agent
 * prompt that says 'close(s) #N' must cover all of #N's checkboxes, or carry an explicit partial-scope
 * marker"). The validator is pure — it cannot read the GitHub issue to count its checkboxes — so the
 * enforceable, self-contained form is: a prompt that closes an issue must ALSO carry an explicit
 * full-scope acknowledgement marker (the exact phrase the planner is told to write when a slice
 * legitimately closes, e.g. "full stated scope" / "every acceptance criterion"). A closing keyword
 * with NO such marker is the defect class — a partial brief told to close — and is rejected.
 *
 * `ISSUE_REF_PATTERN` is the "the prompt references an issue SOMEWHERE" guard (so a bare prose "close
 * the door" / "closes it" with no `#N` never matches). It is NOT a closing-language grammar — closing
 * detection AND targeting are done by the SINGLE authoritative, negation-aware grammar
 * `CLOSING_TARGET_PATTERN` (via `closingTargets`). There used to be a second `CLOSING_ACTION_PATTERN`
 * pre-filter here that duplicated that whole active+passive grammar; it was removed (issue #858
 * round-16 review) because the duplication was a DRIFT SURFACE that violated the one-canonical rule
 * (AGENTS.md "derivation over duplication"): any syntax added only to `CLOSING_TARGET_PATTERN` was
 * silently unreachable through the prefilter and failed OPEN, and the review history repeatedly forced
 * the two regexes to be edited in lock-step. `closingTargets` already answers "is there an active,
 * non-negated close?" (it returns no target when there is none), so `partialScopeClosePhrase` derives that
 * answer from the one grammar instead of gating it behind a divergent copy. */
const ISSUE_REF_PATTERN =
  /(?:#[0-9]+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9]+|https?:\/\/[^\s)]*\/issues\/[0-9]+)/i;

/** A repo-qualified issue IDENTITY key (issue #858 round-4 review). The accepted issue syntax includes
 * `owner/repo#N` and issue URLs, and this validator supports cross-repository graphs, so collapsing an
 * issue to its bare number `N` would let an acknowledgement of `owner/alpha#12`'s scope licence closing
 * a DIFFERENT issue `owner/beta#12` — both become `12`. The key preserves repository identity: an
 * EXPLICIT `owner/repo` (from `owner/repo#N` or an issue URL) keys as `owner/repo#N` (lowercased); a
 * BARE `#N` keys as `#N` (the implicit node/run repository). Two keys name the same issue only when
 * equal, so `owner/alpha#12`, `owner/beta#12`, and bare `#12` are three distinct issues. This is
 * fail-closed: a bare acknowledgement never credits an explicitly-qualified close of a different repo
 * (and vice-versa), so a cross-repo number collision can no longer bypass the guard. */
function issueKey(repo: string | null | undefined, num: string | number): string {
  const r = (repo ?? "").trim().toLowerCase();
  return `${r}#${num}`;
}

/** Every issue referenced in `text`, as a repo-qualified identity key (see `issueKey`), in any accepted
 * form (`#N`, `owner/repo#N`, or an issue URL `…/owner/repo/issues/N`). Used to (a) anchor a full-scope
 * acknowledgement to the issue it names and (b) decide whether a prompt is single-issue (so a generic,
 * un-numbered marker is unambiguous).
 *
 * The `owner/repo#N` and issue-URL shapes are NOT re-declared here as a local capture regex — that
 * duplicate grammar is exactly what the single-grammar guard (`app/prShapeSingleGrammar.test.ts`,
 * #856/#857) bans. Instead each candidate token is classified by the CANONICAL `parseIssue`
 * (`app/prParse.ts`), the one source of the issue-shape grammar. `ISSUE_REF_TOKEN` only finds the
 * candidate tokens (a bare `#N`, an `owner/repo#N`, or an `http(s)` URL); it carries NO digit-capture
 * group, so it is not a parser. A token that merely LOOKS like a reference but is not the canonical
 * shape (a non-`github.com` issue URL, a multi-slash `a/b/c#9`) is rejected by `parseIssue` and
 * contributes nothing — fail-closed, matching the canonical grammar exactly. */
const ISSUE_REF_TOKEN = /#[0-9]+\b|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9]+\b|https?:\/\/[^\s)]+/gi;
function issueRefsIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(ISSUE_REF_TOKEN)) {
    // ONE classifier (`issueRefKey`): it keys a bare `#N` and strips a URL token's trailing prose
    // punctuation/possessive before the anchored canonical parser (PR #1844 review).
    const key = issueRefKey(m[0]);
    if (key) out.push(key);
  }
  return out;
}

/** The closing TARGETS of a prompt: which issue the closing verb actually acts on, as repo-qualified
 * identity keys (see `issueKey`). A numbered target (`closes #N`, `fixes owner/repo#N`, `resolves
 * <url>/.../issues/N`, or the `issue #N` / `GitHub issue #N` noun-phrase form) yields its key; a pronoun
 * target (`closes it` / `close the issue`) can't name an issue, so it is reported via `pronoun` and the
 * caller falls back to "the sole issue referenced". `it`/`them` counts only when an issue reference is its
 * nearby antecedent (`pronounMeansIssue`), and no unnumbered close counts in a prompt that forbids closing
 * keywords (`closingKeywordForbidden`, issue #2086). This is the SINGLE authoritative closing grammar —
 * both "is there a close?" (detection) and "which issue?" (targeting) derive from it, with no separate
 * pre-filter to drift from (issue #858 round-16 review removed the duplicate `CLOSING_ACTION_PATTERN`).
 * It recognises the verb+object forms (`close/closes/closed`, `fix/fixes/fixed`,
 * `resolve/resolves/resolved` applied to `#N`, `owner/repo#N`, an issue URL, the `issue #N` /
 * `GitHub issue #N` noun phrase, or a pronoun), the optional colon (`Closes: #12`), and the
 * quantifier/determiner on either side of `issues?` (`close both issues #12 and #13`); it
 * preserves the `owner/repo` prefix (or URL repo) so a close of `owner/beta#12` is
 * NOT satisfied by an acknowledgement anchored to `owner/alpha#12`.
 *
 * A DIRECTLY-NEGATED close is NOT a closing target (issue #858 round-7 review). A brief that explicitly
 * forbids the close (`Do not close #12; use Part of #12.`, `never close #12`, `don't resolve #12`) is a
 * SAFE partial-slice brief following the partial-slice contract — the OPPOSITE of the defect (a
 * part-scope node told TO close) — so flagging it blocks a legitimate graph. Each match is dropped when
 * the text immediately before its verb ends in a negator (`NEGATED_CLOSE_PREFIX`), so a negated close
 * no longer contributes a target. The negator→verb gap admits only ADVERBS (`do not simply close`), not
 * arbitrary words, so a meaning-flipping idiom (`do not forget to close #12` — "forget to" is a verb,
 * not an adverb) stays an ACTIVE close and is still flagged; and negating ONE close never masks a
 * DIFFERENT active close in the same prompt (`do not close #12, but close #34` still targets #34).
 *
 * The SECOND alternative is the ISSUE-FIRST / PASSIVE mirror of the verb-first grammar (issue #858
 * round-10 review): `<issue-ref> [auxiliaries] closed|fixed|resolved` — `ensure issue #12 is closed by
 * the PR`, `#12 will be closed by the PR`, `see #12 closed`, `mark #12 as resolved`, `the issue gets
 * fixed`. It captures the SAME target shapes (groups 5/6 = repo/number for `#N`, 7/8 for a URL, a
 * bare pronoun subject otherwise) so a passive close is attributed to its issue exactly like the
 * active form, and captures the auxiliary window (group 19) so a negator INSIDE it (`#12 is NOT
 * closed`) can drop the match — see `NEGATED_PASSIVE_WINDOW`. The passive subject carries the SAME
 * coordination tail as the active arm (group 14, re-scanned in `closingTargets`), so a coordinated
 * passive close (`issues #12 and #13 are closed`) attributes the close to EVERY subject, not just the
 * first (issue #858 round-18 review). This passive arm lives ONLY here, in the
 * one authoritative grammar — there is no duplicate pre-filter carrying a second copy of it.
 *
 * The issue-REFERENCE shape inside this grammar is NOT a local capture regex. The single-grammar guard
 * (`app/prShapeSingleGrammar.test.ts`, #856/#857) bans any module but `app/prParse.ts`/`app/plan.ts`
 * from carrying a `#(<digits>` or `/issues/(<digits>` capture group, so this pattern matches the
 * reference with the CAPTURE-FREE {@link ISSUE_REF_SRC} fragment (no digit-capture group) and
 * `closingTargets` then classifies the matched reference substring through the CANONICAL `parseIssue`
 * — the one source of the issue-shape grammar. The grammar's structure (which target shapes exist, the
 * coordination tails, the passive auxiliary window) stays here; only the reference *lexing* delegates
 * to the canonical parser. */
const ISSUE_REF_SRC = "(?:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[0-9]+|https?://[^\\s)]+|#[0-9]+)";
const CLOSING_TARGET_PATTERN = new RegExp(
  String.raw`(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b\s*(?::\s*){0,2}(?:(?:both|all|each|every|the)\s+)?(?:(?:github\s+)?issues?\s+)?(?:(?:both|all|each|every|the)\s+)?(${ISSUE_REF_SRC}|it\b|its\s+issue\b|the issue\b|that issue\b|this issue\b|them\b)((?:\s*(?:,|and\b|&|\+|along\s+with|as\s+well\s+as|plus)\s*(?:(?:(?:both|all|each|every|the)\s+)?(?:(?:github\s+)?issues?\s+)?(?:(?:both|all|each|every|the)\s+)?${ISSUE_REF_SRC})*)*)|(?:(?<![A-Za-z0-9_.-])(?:(?:github\s+)?issues?\s+)?(${ISSUE_REF_SRC})\b|\b(?:the|that|this|its)\s+issue\b|\bit\b|\bthem\b)((?:\s*(?:,|and\b|&|\+|along\s+with|as\s+well\s+as|plus)\s*(?:(?:(?:both|all|each|every|the)\s+)?(?:(?:github\s+)?issues?\s+)?(?:(?:both|all|each|every|the)\s+)?${ISSUE_REF_SRC})*)*)\s+((?:\w+\s+){0,4}(?:gets?\s+|get\s+)?(?:closed|fixed|resolved)\b)`,
  "gi",
);
/** A negator DIRECTLY governing a closing verb, anchored (`$`) to the text ending right before the verb.
 * Covers auxiliary+not (`do/does/did/will/would/shall/should/must/may/might not`), the common
 * contractions, bare `not`/`never`/`cannot`, and `no need to`. Between the negator and the verb only
 * ADVERBS and the infinitive marker `to` are admitted (`(?:\w+ly|ever|just|simply|only|then|also|now|
 * yet|…|to)\s+){0,3}`) — NOT arbitrary words — so a verb between them (`do not forget to close` /
 * `do not hesitate to close` — "forget"/"hesitate" is a verb, not an adverb or `to`) does not bridge
 * and the close stays active, and an earlier unrelated negation blocked by punctuation/a verb (`do not
 * introduce regressions; close #12`) never reaches the verb. Admitting `to` covers the `not to close`
 * INFINITIVE (`Remember not to close #12.`, `Be sure not to close #12.`) — a brief that forbids the
 * close that way is a safe partial-slice brief, not a partial-scope-close (issue #858 round-8
 * adversarial review). */
const NEGATED_CLOSE_PREFIX =
  /(?:\b(?:do|does|did|will|would|shall|should|must|may|might)\s+not|\b(?:don|doesn|didn|won|wouldn|shouldn|mustn|mightn|shan|can)['’]t|\bcannot|\bnever|\bnot|\bno\s+need\s+to)\s+(?:(?:\w+ly|ever|just|simply|only|then|also|now|yet|automatically|silently|blindly|actually|really|to|use|using|write|writing|include|including|add|adding)\s+){0,3}(?:(?:a|an|the)\s+)?$/i;
/** The CORRELATIVE additive negation `not <adverb> …` is ADDITIVE, not prohibitive, when paired with an
 * additive continuation: `Do not just close #12; also add a release note` still INSTRUCTS the close
 * (`not only X but/also Y` keeps X), so treating it as a negated close drops a real close and lets the
 * partial brief validate (issue #858 round-8 review). This prefix matches a negator whose gap is
 * governed by a correlative/manner adverb immediately before the verb; paired with a following additive
 * continuation (`ADDITIVE_CONTINUATION`) it RE-ACTIVATES the close in `closingTargets`. The class spans
 * the correlative `just`/`only` AND any `-ly` manner adverb (`merely`/`simply`/`basically`/`hardly`/…) —
 * the additive signal is the `also`/`as well` CONTINUATION, not the specific adverb, so `Do not merely
 * close #12; also …` is the same additive construction (issue #858 round-8 adversarial review). A manner
 * adverb with NO additive continuation (`do not simply close it; leave the parent open`) genuinely
 * forbids the close and stays a safe negated close — the continuation, not the adverb, is what
 * re-activates. */
const CORRELATIVE_NEGATED_CLOSE_PREFIX =
  /(?:\b(?:do|does|did|will|would|shall|should|must|may|might)\s+not|\b(?:don|doesn|didn|won|wouldn|shouldn|mustn|mightn|shan|can)['’]t|\bcannot|\bnever|\bnot|\bno\s+need\s+to)\s+(?:(?:\w+ly|ever|then|also|now|yet|automatically|silently|blindly|actually|really|to)\s+){0,2}(?:just|only|\w+ly)\s+(?:(?:\w+ly|ever|then|now|yet|automatically|silently|blindly|actually|really|to)\s+){0,2}$/i;
/** The additive continuation that reinstates a `not <adverb>` close: an additive marker — `also` or
 * `as well` — within the SAME sentence after the close (bounded at `.`/newline so an unrelated later
 * sentence never re-activates the close). The signal is the ADDITIVE word, never a bare `but`: a bare
 * contrastive `but` (`Do not just close it; but leave the parent open`) introduces a CONTRAST, not an
 * added action, so it is a SAFE negated close — admitting it was a false-positive REGRESSION vs. round-7
 * (issue #858 round-8 adversarial review). The correlative `not only X but ALSO Y` still carries `also`,
 * so it is caught here without the bare-`but` false positive. `as well` is matched as a phrase (it never
 * leads a clause, so a word-boundary false positive is not a concern). A bare `too` is deliberately NOT
 * an additive trigger: it is also the INTENSIFIER (`too risky`/`too early`), so matching it over-fired on
 * a safe negated close followed by a `too <adj>` constraint — a fail-closed tradeoff that keeps `too` a
 * safe negation. Tested on the text immediately AFTER the matched close. */
const ADDITIVE_CONTINUATION = /^[^.\n]*?\b(?:also|as\s+well)\b/i;
/** A negator inside the AUXILIARY WINDOW of an issue-first/passive close (`issue #12 is NOT closed by
 * the PR`, `#12 will NEVER be fixed by the PR`, `the issue is not getting resolved`) — the passive
 * mirror of `NEGATED_CLOSE_PREFIX` (issue #858 round-10 review). A brief that explicitly forbids the
 * passive close (`Implement criterion 1 of #12; issue #12 is NOT closed by this PR`) is a SAFE
 * partial-slice brief, exactly like its active-voice sibling (`do not close #12`), so the match is
 * dropped. The negator is searched only inside the match's own captured auxiliary window (group 19 of
 * `CLOSING_TARGET_PATTERN`) — never across the whole prompt — so an unrelated earlier negation
 * (`do not introduce regressions; issue #12 is closed by the PR`) cannot mask an ACTIVE passive close,
 * and a `not` AFTER the participle (`#12 is closed, not merely referenced`) is not read as negating
 * the close. The window is at most four words plus an optional `get(s)`, so a plain substring test
 * suffices — no anchoring needed. */
const NEGATED_PASSIVE_WINDOW = /\b(?:not|never|cannot)\b|\b\w+n['’]t\b/i;
/** Classify a matched issue-REFERENCE substring (from {@link ISSUE_REF_SRC}) into its repo-qualified
 * identity key via the CANONICAL `parseIssue`, or null when the substring is not the canonical shape
 * (a non-`github.com` issue URL, a multi-slash `a/b/c#9`). A bare `#N` (no repo) keys as the implicit
 * node/run repository — `parseIssue` rejects a repo-less ref, so it is keyed directly. Returning null
 * (rather than a key) for a non-canonical reference keeps the close UN-attributed, so the validator
 * fails closed exactly as the canonical grammar does. */
function issueRefKey(ref: string | undefined): string | null {
  if (!ref) return null;
  if (ref.startsWith("#")) return issueKey(null, ref.slice(1));
  // A URL token is lexed as a maximal `[^\s)]+` run, so it can carry a trailing possessive (`'s`) or
  // prose punctuation (`;`, `,`, `.`, `:`, `!`, `?`) that is not part of the reference (`…/issues/12's
  // full scope`, `…/issues/12; note …`). The canonical parser is anchored, so strip the trailing
  // possessive/punctuation before classifying — a bare `#N` token ends in a digit and never needs this.
  const cleaned = ref.replace(/(?:['’]s|s['’]|['’])?[;.,:!?]*$/, "");
  const parsed = parseIssue(cleaned);
  return parsed ? issueKey(parsed.repo, parsed.number) : null;
}
/** Issue #1668/#1795: EVERY distinct issue an agent step's instruction CLOSES, resolved to `{repo, number}`
 * in prompt order — the ONE closing grammar (`closingTargets`), so the claims the compiled step takes can
 * never drift from the closes the validator reasons about. A bare `#N` resolves against `defaultRepo`; a
 * pronoun close (`… #12 and close it`) resolves to the prompt's sole referenced issue. Empty when the
 * prompt closes no numbered issue, or a bare `#N` has no repository to resolve against. */
export function closingIssuesOf(prompt: string, defaultRepo: string | null | undefined): { repo: string; number: number }[] {
  const { numbered, pronoun, forbidden } = closingTargets(prompt);
  // A pronoun close names no issue itself: resolve it against the SOLE issue the prompt references — the
  // same resolution the full-scope validator licenses it under (PR #1792 review).
  const distinct = [...new Set(issueRefsIn(prompt))].filter((key) => !forbidden.has(key));
  const keys = numbered.length > 0 ? numbered : pronoun && distinct.length === 1 ? distinct : [];
  const out: { repo: string; number: number }[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const cut = key.lastIndexOf("#");
    const number = Number(key.slice(cut + 1));
    const repo = key.slice(0, cut) || (defaultRepo ?? "").trim();
    if (!repo || !Number.isInteger(number) || number <= 0) continue;
    const id = `${repo.toLowerCase()}#${number}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ repo, number });
  }
  return out;
}

/** The FIRST issue {@link closingIssuesOf} resolves, or null when the prompt closes none. */
export function closingIssueOf(prompt: string, defaultRepo: string | null | undefined): { repo: string; number: number } | null {
  return closingIssuesOf(prompt, defaultRepo)[0] ?? null;
}

/** How far back (characters) a pronoun close may look for the issue it refers to. */
const ANTECEDENT_WINDOW = 240;
const UI_NOUN_SRC =
  "previews?|panels?|buttons?|modals?|dialogs?|drawers?|menus?|popovers?|pop-?ups?|tooltips?|banners?|toasts?|cards?|tabs?|pages?|views?|screens?|lists?|rows?|pickers?|widgets?|overlays?|sidebars?";
/** A delivery noun followed by one of these only modifies it: `a PR preview`, `the issue details panel`. */
const NOT_UI_MODIFIER = String.raw`(?!(?:[\s-]+[\w-]+)?[\s-]+(?:${UI_NOUN_SRC})\b)`;
/** What can close an issue: the closer in `open a PR that closes it`. */
const CLOSER_NOUN_SRC =
  "prs?|pull[\\s-]+requests?|branch(?:es)?|commits?|changes?|patch|merg(?:e|ing)|slices?|parts?|portion|work|tasks?|descriptions?|body";
const CLOSER_NOUN = new RegExp(String.raw`\b(?:${CLOSER_NOUN_SRC})\b${NOT_UI_MODIFIER}`, "i");
/** What else can close an issue as the subject of the verb: whoever does the work, or finishing it. */
const DELIVERER = new RegExp(
  String.raw`\b(?:you|we|i|agents?|implement(?:er|ation|ing)s?|authors?|maintainers?|fix(?:es)?|solution|refactor(?:ing)?|migration|rewrite|deliver(?:y|ing|ables?)|merged|land(?:ing|ed)|ship(?:ping|ped)|complet(?:ing|ion)|finishing|criteri(?:on|a))\b${NOT_UI_MODIFIER}`,
  "i",
);
/** Delivery vocabulary: nouns that sit between an issue and its pronoun close without being a competing
 * referent (`#12 and open a PR that closes it`, `another slice owns #12; implement part and close it`). */
const DELIVERY_NOUN = new RegExp(
  String.raw`\b(?:${CLOSER_NOUN_SRC}|issues?|tickets?|epic|scope|half|remainder|rest|criteri(?:on|a)|checkbox(?:es)?|tests?|docs)\b${NOT_UI_MODIFIER}`,
  "i",
);
/** A noun phrase led by a determiner. The phrase is captured in a lookahead, so phrases overlap and every
 * determiner is visited (`a test and a modal`). Prepositional objects are filtered by `NP_PREPOSITION`. */
const DETERMINED_NP = /\b(?:an?|the|any|each|every|this|its|another|one)\s+(?=((?:[\w`'"/-]+[ \t]*\n?[ \t]*){1,4}))/gi;
const NP_STOP = /\s(?:and|or|but|then|that|which|who|is|are|was|to|of|for|in|on|at|with|by|from|so|when|if|after|before)\b[\s\S]*$/i;
/** A noun governed by one of these is a modifier (`#12 in the parser and close it`), not what a later
 * pronoun picks up. `with` is absent on purpose (`a panel with a back button that closes it`), and so is
 * the object of a search (`look for a leak and fix it`). */
const NP_PREPOSITION =
  /(?:\b(?:from|than|except|excluding|including|omitting|without|not|minus|against|into|onto|on|to|in|at|of|per|via|through|under|after|before)|(?<!\b(?:look|looks|looking|search|searching|check|hunt)\s)\bfor|\bby\s+\w+ing)\s+$/i;
/** `this`, `each`, `another`, `one` standing alone as a pronoun rather than leading a noun phrase: a verb
 * follows (`this is covered`, `this works`), or nothing but an adverb or a state (`get this done`). */
const PRONOUN_USE = (() => {
  const adverb = String.raw`(?:also|still|now|first|again|too|\w+ly)`;
  const aux =
    "(?:is|was|has|had|does|did|will|would|can|could|should|shall|must|may|might|cannot|(?:is|was|has|had|does|did|would|could|should|must)n['’]t|won['’]t|can['’]t)";
  const state = String.raw`(?:\w+ed|\w+ing|done|ready|right|green|complete|pass|work|compile|build|run)`;
  return new RegExp(
    String.raw`^(?:${adverb}\s+)*(?:${aux}\b|(?:and|or|but|then|when|if|after|before|so|to|in|on|for|with|from|by|at)\b|(?:${adverb}|${state})$|(?!\w*(?:ss|us|is)\b)\w+s\b(?!\s+(?:${UI_NOUN_SRC})\b))`,
    "i",
  );
})();
const PRONOUN_DETERMINER = /^(?:this|each|another|one)\s/i;
const AUXILIARY_SRC =
  "(?:will|would|shall|should|can|could|must|may|might|do|does|did|has|have|had|(?:needs?|has|have|had|ought|(?:is|are) (?:going|supposed|expected|meant)) to)";
const VERB_ADVERB_SRC = String.raw`(?:also|then|always|both|\w+ly)`;
/** The subject of a relative clause governing the verb: `a button that closes it`. */
const RELATIVE_SUBJECT = new RegExp(
  String.raw`([A-Za-z#][\w-]*)\s+(?:that|which|who)\s+(?:(?:${AUXILIARY_SRC}|${VERB_ADVERB_SRC})\s+)*$`,
  "i",
);
/** The word directly before a finite verb: `Escape closes it`, `Escape closed it`, `Escape has closed it`. */
const DIRECT_SUBJECT = new RegExp(String.raw`([A-Za-z][\w-]*)\s+(?:(?:${AUXILIARY_SRC}|${VERB_ADVERB_SRC})\s+)*$`, "i");
/** A bare `close it` is an instruction unless an auxiliary (`Escape should close it`) or a causative (`let
 * Escape close it`) gives it a subject. */
const AUXILIARY_SUBJECT = new RegExp(
  String.raw`([A-Za-z][\w-]*)\s+(?:${VERB_ADVERB_SRC}\s+)*${AUXILIARY_SRC}\s+(?:(?:${AUXILIARY_SRC}|${VERB_ADVERB_SRC})\s+)*$`,
  "i",
);
const CAUSATIVE_SUBJECT = /(?<=\b(?:let|lets|make|makes|have)\s+(?:[\w-]+\s+){0,2})([A-Za-z][\w-]*)\s+$/i;
const SUBJECT_CONNECTIVE = new RegExp(
  String.raw`^(?:and|or|but|then|also|so|it|this|that|these|those|which|who|please|to|let|make|have|${AUXILIARY_SRC}|\w+ly)$`,
  "i",
);
/** An aside between a subject and its verb: `the PR once merged closes it`, `the PR when it lands …`. */
const INTERPOSED_CONDITION =
  /\s(?:once|when|after|if|as soon as)\s+(?:(?:it|they)\s+(?:(?:is|are|has|have)\s+)?\w+|merged|landed|approved|done|complete)$/i;
/** Who a passive close is done by: `it is closed by Escape`. */
const PASSIVE_AGENT = /^\s+by\s+([^\n]{1,120})/i;
/** Where the clause holding a closer's subject starts (`… issue #12 so | Escape closes it`). */
const SUBJECT_BOUNDARY =
  /[.;:,!?]\s|[()[\]—–"]|\s-+\s|\n\s*(?:\n|[-*]\s)|\b(?:so|and|or|but|then|when|while|because|if|until|once|where)\s/i;
/** A complete aside inside a subject (`a PR (against main)`); an unclosed one starts a clause of its own. */
const BALANCED_ASIDE = /\([^()]*\)|\[[^[\]]*\]|"[^"\n]*"/g;
/** Splits a subject at its prepositions. `with` attaches a new noun that can be the closer itself (`a
 * modal with a button that closes it`); any other one only modifies the noun before it (`a PR against main`). */
const SUBJECT_PREPOSITION = /\b(with|from|against|into|onto|on|to|in|at|of|per|via|through|under|for)\s/i;
/** Singular nouns that merely end in `s`: `the canvas`, `focus`, `the axis`. */
const SINGULAR_S = /(?:ss|canvas|alias|atlas|bias|gas|lens|chaos|news|series|(?<!men|pu)us|[sx]is)$/i;
const SINGULAR_DETERMINER = /^(?:an?|each|every|this|another|one)\s/i;
const isPlural = (word: string): boolean => /s$/i.test(word) && !SINGULAR_S.test(word);

interface IssueRefSpan {
  key: string;
  start: number;
  end: number;
}
function issueRefSpans(text: string): IssueRefSpan[] {
  const out: IssueRefSpan[] = [];
  for (const m of text.matchAll(ISSUE_REF_TOKEN)) {
    const key = issueRefKey(m[0]);
    if (key) out.push({ key, start: m.index, end: m.index + m[0].replace(URL_TRAILING_PUNCT, "").length });
  }
  return out;
}

/** Whether the subject ending `text` (`open a PR against main`, `… so Escape`) is something that can close
 * an issue. Only the subject's own words count, never the rest of the sentence. */
function subjectDelivers(text: string): boolean {
  const parts = (text.replace(BALANCED_ASIDE, " ").replace(INTERPOSED_CONDITION, "").split(SUBJECT_BOUNDARY).at(-1) ?? "").split(SUBJECT_PREPOSITION);
  for (let i = parts.length - 1; i >= 0; i -= 2) {
    if (CLOSER_NOUN.test(parts[i]) || DELIVERER.test(parts[i])) return true;
    // `a PR with a test that closes it`: the test is not the closer, so look at what it modifies.
    if (parts[i - 1]?.toLowerCase() === "with" && !DELIVERY_NOUN.test(parts[i])) return false;
  }
  return false;
}

/** Issue references joined by commas or coordinators (`#12, #13 and #14`). A URL swallows its own comma. */
const ISSUE_REF_LIST_SRC = String.raw`${ISSUE_REF_SRC}(?:(?:\s*(?:,|&|\+|\b(?:and|or|nor)\b)|(?<=,)(?=\s))+\s*(?:issues?\s+)?${ISSUE_REF_SRC})*`;
/** References right after a pronoun name its issues: `close it (#12)`. */
const REFS_AFTER_PRONOUN = new RegExp(String.raw`^\s*[(\[:—–-]+\s*(?:issues?\s+)?(${ISSUE_REF_LIST_SRC})`, "i");
const REF_COORDINATOR = /^[\s,&+]*(?:(?:and|or|as\s+well\s+as|along\s+with|plus)\s+)?(?:issues?\s+)?$/i;

/** The issues an unnumbered close can refer to. `refs` are the references before it, `named` the ones right
 * after it. `them` reaches every reference in the window; anything else the nearest one and those
 * coordinated with it. */
function unnumberedTargets(prompt: string, start: number, plural: boolean, refs: IssueRefSpan[], named: string[]): string[] {
  if (named.length > 0) return named;
  const out: string[] = [];
  for (let i = refs.length - 1; i >= 0; i--) {
    const next = refs[i + 1];
    const joined = next !== undefined && REF_COORDINATOR.test(prompt.slice(refs[i].end, next.start));
    if (next !== undefined && !joined && !(plural && start - refs[i].end <= ANTECEDENT_WINDOW)) break;
    out.push(refs[i].key);
  }
  return out;
}

/** Issue #2086: whether an `it`/`them` close at `[start,end)` refers to an ISSUE, i.e. an issue reference
 * is its nearby antecedent. `ref` is the last issue reference before the pronoun close. Not the issue when
 * the reference is out of `ANTECEDENT_WINDOW`, when the closer is some other thing (`a button that closes
 * it`, `Escape closes it`), or when a nearer noun competes (`#12: find the leak and fix it`). Lexical, so
 * an ambiguous nearer noun reads as the referent; the PR-time scope-classify gate backstops that. */
function pronounMeansIssue(prompt: string, start: number, end: number, ref: IssueRefSpan | null): boolean {
  if (!ref || start - ref.end > ANTECEDENT_WINDOW) return false;
  const phrase = prompt.slice(start, end);
  const before = prompt.slice(Math.max(0, start - ANTECEDENT_WINDOW), start);
  const finite = /^(?:closes|fixes|resolves|closed|fixed|resolved)\b/i.test(phrase);
  const passive = /^(?:it|them)\b/i.test(phrase);
  const agent = passive ? PASSIVE_AGENT.exec(prompt.slice(end, end + 200)) : null;
  if (agent && !subjectDelivers(agent[1].split(SUBJECT_BOUNDARY)[0].replace(/[.;:,!?]+$/, ""))) return false;
  const subject = finite ? DIRECT_SUBJECT.exec(before) : (AUXILIARY_SUBJECT.exec(before) ?? CAUSATIVE_SUBJECT.exec(before));
  const closer = passive ? null : (RELATIVE_SUBJECT.exec(before) ?? subject);
  let subjectEnd = -1;
  if (closer && !SUBJECT_CONNECTIVE.test(closer[1])) {
    const length = closer.index + closer[1].length;
    if (!subjectDelivers(before.slice(0, length))) return false;
    subjectEnd = start - before.length + length - ref.end;
  }
  const plural = /\bthem\b/i.test(phrase);
  const between = prompt.slice(ref.end, start);
  for (const m of between.matchAll(DETERMINED_NP)) {
    if (NP_PREPOSITION.test(between.slice(Math.max(0, m.index - 40), m.index))) continue;
    const noun = m[1].replace(NP_STOP, "").trim();
    // The closer itself (`the agent must close it`) is not what it closes.
    if (m.index < subjectEnd && !/[.;:,!?()]\s/.test(between.slice(m.index, subjectEnd)) && !NP_STOP.test(between.slice(m.index, subjectEnd))) continue;
    if (PRONOUN_DETERMINER.test(m[0]) && PRONOUN_USE.test(noun)) continue;
    if (DELIVERY_NOUN.test(noun)) continue;
    const nounIsPlural = !SINGULAR_DETERMINER.test(m[0]) && isPlural(noun.split(/\s+/).at(-1) ?? "");
    if (nounIsPlural === plural) return false;
  }
  return true;
}

const CLOSING_KEYWORD = /\b(?:issue-)?closing[\s-]+(?:keyword|reference)s?\b/gi;
/** Test material and code under change, as opposed to the PR the agent itself opens. */
const FIXTURE_SRC = String.raw`(?:(?:unit|e2e)-)?(?:tests?|fixtures?|cases?|examples?|samples?|mocks?|stubs?|scenarios?|snapshots?|specs?|assert\w*|rules?|checks?|validators?|parsers?|lint\w*)`;
const FIXTURE = new RegExp(String.raw`\b${FIXTURE_SRC}\b`, "i");
/** The agent's own PR, or a part of it: `your PR`, `the commit messages`. */
const PR_PART_SRC = "(?:pr|pull request|branch|commit|body|description|title|message)";
const OWN_PR_SRC = `(?:(?:the|your|this|its|an?|one|each|every|all|any) )?(?:(?:draft|new|single|separate|small|final|resulting) )?${PR_PART_SRC}s?(?:['’]s)?(?: ${PR_PART_SRC}s?)?`;
const OWN_PR_LIST_SRC = `${OWN_PR_SRC}(?:(?:,| and| or|, and|, or) ${OWN_PR_SRC})*`;
const PART_OF_SRC = `["'${"`"}]?(?:part of|refs?|references?) ${ISSUE_REF_SRC}["'${"`"}]?`;
const OUTPUT_VERB_SRC = "(?:open|create|submit|raise|write|publish|push|merge|make|keep|leave|use|prepare|send)";
/** Issue #2086: the closed grammar of instructions not to use a closing keyword, matched against a WHOLE
 * clause up to the keyword. It lists what IS an instruction about the agent's own PR; every other sentence
 * (a statement of fact, a fixture, a double negative) leaves the close active, so an unknown shape fails
 * closed. Extend it with a new alternative, never with an exception to a broader one. */
const KEYWORD_PROHIBITION = (() => {
  const any = `(?:(?:any|an?|the|github|issue) ){0,3}`;
  const use = "(?:use|write|include|add|put|contain|carry|have)";
  const using = "(?:(?:using|writing|including|adding) )?";
  const adverbs = "(?:(?:please|also|then|always|still|just|instead) )*";
  const subject = `(?:you|it|${OWN_PR_LIST_SRC})`;
  // A prepositional phrase after the PR in `open the PR against main without …` (so not `a PR list`): no
  // word may start another clause or noun that the `without` could belong to instead.
  const tail = String.raw`(?:(?=,? (?:against|to|for|in|on|from|into|as|with|using|titled)\b)(?:,? (?!(?:and|or|but|then|that|which|who|whose|when|if|not|never|prs|commits|bodies|descriptions|titles|messages|pull requests|${FIXTURE_SRC})\b)(?!an? ${PR_PART_SRC}\b)[^\s,]+){1,10})?`;
  const forms = [
    `(?:you )?(?:do not|don['’]t|never|must not|mustn['’]t|should not|shouldn['’]t)(?: ever)? ${use} ${any}`,
    `(?:you )?${use} no ${any}`,
    `(?:avoid|omit) ${using}${any}`,
    `(?:be (?:careful|sure)|take care|make sure|remember) (?:not|never) to ${use} ${any}`,
    `${subject} (?:must|should|shall|will|needs? to|ha(?:s|ve) to)(?: (?:not|never) ${use}| ${use} no| (?:avoid|omit)(?: (?:using|writing|including|adding))?| be without) ${any}`,
    `${subject} (?:mustn|shouldn|shan|can|won)['’]t ${use} ${any}`,
    `(?:ensure|make (?:sure|certain)|be sure|verify|check|confirm) (?:that )?${subject} (?:(?:does not|do not|doesn['’]t|don['’]t|never) ${use}s?|(?:uses?|writes?|includes?|contains?|carr(?:y|ies)|has|have) no|omits?|avoids?) ${any}`,
    `(?:${OUTPUT_VERB_SRC}(?: (?:and|or) ${OUTPUT_VERB_SRC})? (?:${OWN_PR_SRC}|it|them|${PART_OF_SRC})|${PART_OF_SRC})${tail},? (?:without|with no) ${using}${any}`,
  ];
  return new RegExp(`^${adverbs}(?:for (?:issues? )?${ISSUE_REF_SRC},? )?(?:${forms.join("|")})$`, "i");
})();
/** `Part of #12, no closing keyword`: verbless, so it needs a non-blocking reference or a sentence of its own. */
const BARE_PROHIBITION = /^no (?:(?:github|issue) ){0,2}$/i;
const PART_OF_REFERENCE = new RegExp(String.raw`\b(?:part of|refs?) ${ISSUE_REF_SRC}`, "i");
const SENTENCE_BREAK = /[.;!?][)"'`]*\s|\n\s*(?:\n|[-*+]\s|\d+[.)]\s)|(?:^|\n)#{1,6}\s[^\n]*\n/;
const CLAUSE_START = /^|[,:(] ?|\b(?:and|but|then|so) /gi;
const NEGATOR = /\b(?:not|never|cannot|nor|neither)\b|n['’]t\b/i;
/** A relative clause still open where a conjoined one starts: `flag PRs that say X and | use no …`. */
const OPEN_RELATIVE = /\b(?:that|which|who|whose)\b[^,:]*\b(?:and|but|then|so) $/i;
/** The issues an instruction is limited to, after it (`… for #11`) or before it (`For #11, use …`). */
const SCOPE_AFTER = new RegExp(
  String.raw`^\s+(?:for|on|against|to|in|with)\s(?:(?!\b(?:and|but|then)\b|[.;,]\s)[\s\S]){0,80}?(?<![\w./-])(${ISSUE_REF_LIST_SRC})`,
  "i",
);
const SCOPE_BEFORE = new RegExp(String.raw`\bfor\s+(?:issues?\s+)?(${ISSUE_REF_LIST_SRC})(?![\s\S]*\bfor\s+(?:issues?\s+)?${ISSUE_REF_SRC})`, "i");

/** What may follow the keyword up to the end of the sentence: where the instruction applies, then nothing,
 * a further instruction or a reason. Anything else can change what is forbidden (`… as the fixture title`,
 * `… requirement`, `… unless it is done`), so it leaves the close active. */
const PROHIBITION_END = (() => {
  const task = "(?:(?:the|this|that|its|either|any) )?(?:(?:parent|tracking|whole|umbrella) )?(?:issue|slice|task|epic)";
  const where = `(?: anywhere)?(?: (?:in|on|for|from|to|against|into|with) (?:${OWN_PR_LIST_SRC}|${task}|main|(?:issues? )?${ISSUE_REF_LIST_SRC}))*`;
  const verb =
    "(?:add|update|run|open|leave|keep|make|reference|refer|link|mention|note|state|include|implement|request|push|commit|do not|don['’]t|never)";
  const reason = `(?:because|since|as (?:this|it|that|other|more)|so (?:that )?(?:it|${task}|${ISSUE_REF_SRC}) (?:stays?|remains?|is not|isn['’]t|does not|doesn['’]t))`;
  return new RegExp(
    String.raw`^["'${"`"}]?\)?(?: \((?:(?:closes?|fix(?:es)?|resolves?)(?:, |/| or |, or )?)+\))?(?: at all| here| yet)?${where}["'${"`"}]?\)?(?:$|,? (?:and|then|and then) ${verb}\b|,? ${reason}\b)`,
    "i",
  );
})();
/** What may introduce an instruction from outside its clause (`PR body: …`, `Open a PR (…`, `In the PR, …`).
 * Any other context may be describing test material or UI copy. */
const OWN_CONTEXT = (() => {
  const label =
    "(?:note|important|reminder|remember|(?:do not|don['’]t) forget|scope|constraints?|delivery|deliverables?|requirements?|instructions?|output|git|github|for now)";
  const piece = "(?:part|half|one criterion|(?:criteri(?:on|a)|slice|step|phase|item)s? [\\w.-]+)";
  return new RegExp(
    `^(?:(?:please|also|then|finally) )*(?:${label}|(?:(?:in|on|for|when (?:you )?open(?:ing)?|${OUTPUT_VERB_SRC}) )?${OWN_PR_LIST_SRC}(?: (?:against|to|into) main)?|for (?:this|the|your) (?:issue|slice|task)|for (?:issues? )?${ISSUE_REF_LIST_SRC}|${PART_OF_SRC}|(?:implement|deliver|complete|do|build) (?:only )?${piece} of ${ISSUE_REF_SRC})$`,
    "i",
  );
})();
/** An adjunct in front of an instruction: `In the test fixture, use no …`, `When the modal opens, …`. */
const FRONTED_ADJUNCT =
  /(?:^|[:(,] ?|\b(?:and|but|then|so) )((?:in|for|on|when|while|if|unless|inside|within|during|as|under|at)\b(?:(?!, )[^:(])*)(?=, )/gi;
const DOUBLE_NEGATIVE_OK = /\bnot forget\b|n['’]t forget\b/i;

/** Where the last parenthesis still open at the end of `text` starts, or -1. */
function openParenIn(text: string): number {
  let depth = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] === ")") depth++;
    else if (text[i] === "(" && depth-- === 0) return i;
  }
  return -1;
}

interface Enclosure {
  start: number;
  /** Infinity when it is never closed, so what follows an unbalanced opener stays inside (fails closed). */
  end: number;
  quote: boolean;
}

/** Where the quotation opened by the mark at `start` ends. An apostrophe inside a word never closes one, and
 * a plural possessive (`the users' PR`) only when no mark in the next `POSSESSIVE_WINDOW` characters can. */
const POSSESSIVE_WINDOW = 2000;
function quotationEnd(text: string, start: number): number {
  const close = { "“": "”", "‘": "’" }[text[start]] ?? text[start];
  let depth = 1;
  let possessive = Number.POSITIVE_INFINITY;
  for (let i = start + 1; i < text.length && i < possessive + POSSESSIVE_WINDOW; i++) {
    if (text[i] !== close && text[i] !== text[start]) continue;
    const beforeWord = /\w/.test(text[i + 1] ?? "");
    if (beforeWord) {
      if (!/\w/.test(text[i - 1])) depth++;
      continue;
    }
    if (text[i] !== close) continue;
    if (/['’]/.test(close) && depth === 1 && /^s.\s+\w/i.test(text.slice(i - 1, i + 20))) {
      possessive = Math.min(possessive, i);
      continue;
    }
    if (--depth === 0) return i;
  }
  return possessive;
}

/** Every quotation, code span or fence, and parenthesis in `text`, over the WHOLE prompt: a sentence break
 * inside one does not end it. Marks inside a quotation are its text. */
function enclosuresIn(text: string): Enclosure[] {
  const out: Enclosure[] = [];
  const parens: Enclosure[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(") {
      const paren = { start: i, end: Number.POSITIVE_INFINITY, quote: false };
      parens.push(paren);
      out.push(paren);
    } else if (c === ")") {
      const paren = parens.pop();
      if (paren) paren.end = i;
    } else if (c === "`" || text.startsWith("~~~", i)) {
      let run = i;
      while (text[run] === c) run++;
      const fence = text.slice(i, run);
      let end = text.indexOf(fence, run);
      // A code span closes at a run of exactly the same length.
      while (end >= 0 && text[end + fence.length] === c) {
        while (text[end] === c) end++;
        end = text.indexOf(fence, end);
      }
      out.push({ start: i, end: end < 0 ? Number.POSITIVE_INFINITY : end, quote: true });
      if (end < 0) break;
      i = end + fence.length - 1;
    } else if (/["'“‘]/.test(c) && !/\w/.test(text[i - 1] ?? "") && /\S/.test(text[i + 1] ?? "")) {
      const end = quotationEnd(text, i);
      out.push({ start: i, end, quote: true });
      if (end === Number.POSITIVE_INFINITY) break;
      i = end;
    }
  }
  return out;
}

/** Whether the paragraph holding `index` is a Markdown block quote. */
function inBlockQuote(text: string, index: number): boolean {
  return /^[ \t]*>/m.test(text.slice(0, index).split(/\n[ \t]*\n/).at(-1) ?? "");
}

/** Whether `context`, the text before a colon or an open parenthesis, speaks of the agent's own PR. */
function isOwnContext(context: string): boolean {
  if (FIXTURE.test(context) || NEGATOR.test(context.replace(DOUBLE_NEGATIVE_OK, ""))) return false;
  return [...context.matchAll(CLAUSE_START)].some((m) => OWN_CONTEXT.test(context.slice(m.index + m[0].length).trim()));
}

/** Whether everything that encloses or introduces the clause starting after `prior` is an own context. */
function introducedByOwnContext(prior: string): boolean {
  for (const m of prior.matchAll(/: /g)) if (!isOwnContext(prior.slice(0, m.index))) return false;
  for (let paren = openParenIn(prior); paren >= 0; paren = openParenIn(prior.slice(0, paren))) {
    if (!isOwnContext(prior.slice(0, paren))) return false;
  }
  // `Add a fixture, the PR must have …`: a comma alone does not start a new instruction.
  if (/, ?$/.test(prior) && FIXTURE.test(prior)) return false;
  return [...prior.matchAll(FRONTED_ADJUNCT)].every((m) => OWN_CONTEXT.test(m[1].trim()));
}

/** Whether `sentence`, which runs up to the words `closing keyword`, ends in a clause that forbids one.
 * `after` is the rest of the sentence following those words. */
function endsInKeywordProhibition(sentence: string, after: string): boolean {
  if (!PROHIBITION_END.test(after) || FIXTURE.test(after)) return false;
  for (const m of sentence.matchAll(CLAUSE_START)) {
    const start = m.index + m[0].length;
    const prior = sentence.slice(0, start);
    const clause = sentence.slice(start);
    if (OPEN_RELATIVE.test(prior) || !introducedByOwnContext(prior)) continue;
    if (BARE_PROHIBITION.test(clause)) {
      const stated = prior.trim() === "" || (PART_OF_REFERENCE.test(prior) && !FIXTURE.test(prior) && !NEGATOR.test(prior));
      if (stated) return true;
      continue;
    }
    if (!KEYWORD_PROHIBITION.test(clause)) continue;
    // `Never open the PR and merge it without …` REQUIRES a keyword. Whether an earlier negator reaches a
    // conjoined `without` is ambiguous, so it always counts as reaching it.
    if (/\b(?:without|with no) (?:\w+ )*$/i.test(clause) && NEGATOR.test(prior)) continue;
    return true;
  }
  return false;
}

/** The issues the prompt tells the agent not to use a closing keyword for (issue #2086), or `"all"` when an
 * instruction names none. */
function closingKeywordForbidden(prompt: string): Set<string> | "all" {
  const out = new Set<string>();
  const enclosures = enclosuresIn(prompt);
  for (const m of prompt.matchAll(CLOSING_KEYWORD)) {
    // Quoted text is something the agent writes or reads, not an instruction to it.
    if (enclosures.some((e) => e.quote && e.start < m.index && e.end > m.index) || inBlockQuote(prompt, m.index)) continue;
    const from = Math.max(0, m.index - 600);
    // A cut-off sentence has no known start, so the marker keeps its first words from reading as one.
    const window = (from > 0 ? "… " : "") + prompt.slice(from, m.index);
    const raw = window.split(SENTENCE_BREAK).at(-1) ?? "";
    // `Add a fixture (a body. Use no …)`: the enclosing sentence is out of view, so its context is unknown.
    const sentenceStart = m.index - raw.length;
    if (enclosures.some((e) => !e.quote && e.start < sentenceStart && e.end >= sentenceStart)) continue;
    const sentence = raw
      .replace(/\*+/g, "")
      .replace(/\s+/g, " ")
      .replace(/^ ?(?:[-+] )?/, "");
    const end = m.index + m[0].length;
    const after = (prompt.slice(end, end + 300).split(SENTENCE_BREAK)[0] ?? "")
      .replace(/\*+/g, "")
      .replace(/\s+/g, " ")
      .replace(/[\s.;!?]+$/, "");
    if (!endsInKeywordProhibition(sentence, after)) continue;
    const scope = SCOPE_AFTER.exec(after) ?? SCOPE_BEFORE.exec(sentence);
    if (!scope) return "all";
    for (const key of issueRefsIn(scope[1])) out.add(key);
  }
  return out;
}

interface ClosingTargets {
  numbered: string[];
  /** A close that names no issue (`closes it`, `close the issue`). */
  pronoun: boolean;
  /** The matched text per numbered target, and of the first unnumbered close, for the error message. */
  phraseOf: Map<string, string>;
  pronounPhrase: string | null;
  /** Issues the prompt forbids a closing keyword for: an unnumbered close does not reach them. */
  forbidden: ReadonlySet<string>;
}

function closingTargets(prompt: string): ClosingTargets {
  const numbered: string[] = [];
  const phraseOf = new Map<string, string>();
  let pronounPhrase: string | null = null;
  const refs = issueRefSpans(prompt);
  let nextRef = 0;
  const forbids = closingKeywordForbidden(prompt);
  for (const m of prompt.matchAll(CLOSING_TARGET_PATTERN)) {
    // A directly-negated close (`do not close #12`) is not a close TARGET — skip it. The negation never
    // masks a sibling ACTIVE close: each match is judged on the text before its OWN verb. EXCEPTION: an
    // additive `not just/only … ; also/but …` correlative still INSTRUCTS the close, so it stays a target
    // (issue #858 round-8 review).
    const before = prompt.slice(0, m.index);
    if (NEGATED_CLOSE_PREFIX.test(before)) {
      const additive =
        CORRELATIVE_NEGATED_CLOSE_PREFIX.test(before) &&
        ADDITIVE_CONTINUATION.test(prompt.slice(m.index + m[0].length));
      if (!additive) continue;
    }
    // The issue-first/passive arm carries its negation INSIDE the match's auxiliary window (`#12 is
    // NOT closed`), which the before-verb prefix check above cannot see — the negator sits AFTER the
    // arm's issue-ref start, so the text ending at `m.index` does not reach it. Drop a passive close
    // whose own window is negated (issue #858 round-10 review). The window is group 5.
    if (m[5] !== undefined && NEGATED_PASSIVE_WINDOW.test(m[5])) continue;
    // Group 1 is the ACTIVE arm's issue reference (or a pronoun); group 3 is the PASSIVE arm's subject
    // reference. Classify each through the canonical parser; a pronoun (`it`/`them`/`the issue`) is not
    // a reference, so it sets `pronoun` instead.
    const activeRef = m[1];
    const passiveRef = m[3];
    const activeKey = issueRefKey(activeRef);
    const passiveKey = issueRefKey(passiveRef);
    const phrase = m[0].replace(/\s+/g, " ").trim();
    const addNumbered = (key: string) => {
      numbered.push(key);
      if (!phraseOf.has(key)) phraseOf.set(key, phrase);
    };
    if (activeKey) addNumbered(activeKey);
    else if (passiveKey) addNumbered(passiveKey);
    else if (pronounPhrase === null && forbids !== "all") {
      // Matches ascend, so the last reference before each one is found in a single sweep.
      while (nextRef < refs.length && refs[nextRef].end <= m.index) nextRef++;
      const ref = nextRef > 0 ? refs[nextRef - 1] : null;
      const unnamed = activeRef === undefined && passiveRef === undefined ? m[0] : (activeRef ?? "");
      const isPronoun = /^(?:it|them)\b/i.test(unnamed);
      // The verb is a word of its own (`prefix it` is not `fix it`).
      const wholeVerb = !/\w/.test(prompt[m.index - 1] ?? "");
      const end = m.index + m[0].length;
      const named = issueRefsIn(REFS_AFTER_PRONOUN.exec(prompt.slice(end, end + 300))?.[1] ?? "");
      const isClose = wholeVerb && (!isPronoun || named.length > 0 || pronounMeansIssue(prompt, m.index, end, ref));
      if (isClose) {
        const targets = unnumberedTargets(prompt, m.index, /\bthem\b/i.test(unnamed), refs.slice(0, nextRef), named);
        // Closed unless EVERY issue it can refer to is forbidden; one forbidden issue never hides another.
        if (targets.length === 0 || targets.some((key) => !forbids.has(key))) pronounPhrase = phrase;
      }
    }
    // A COORDINATED close names every target (`close #12 and #13`, `close #12, #13, and #14`). The
    // active arm captures only the FIRST; group 2 is the whole coordinated tail, re-scanned for every
    // extra numbered target so each closed issue needs its own acknowledgement (issue #858 round-11
    // review — `close #12 and #13` previously validated with only #12 acknowledged, a fail-open bypass).
    if (m[2] !== undefined && m[2] !== "") {
      for (const key of issueRefsIn(m[2])) addNumbered(key);
    }
    // The issue-first/passive arm's subject is coordinated the same way (`issues #12 and #13 are
    // closed`); group 4 is ITS whole coordinated tail, re-scanned identically so a passive close of
    // several issues checks every one (issue #858 round-18 review — `issues #12 and #13 are closed`
    // previously checked only the first subject, the same fail-open bypass one arm over).
    if (m[4] !== undefined && m[4] !== "") {
      for (const key of issueRefsIn(m[4])) addNumbered(key);
    }
  }
  return { numbered, pronoun: pronounPhrase !== null, phraseOf, pronounPhrase, forbidden: forbids === "all" ? new Set() : forbids };
}

/** A whole-scope phrase ATTRIBUTED to someone other than this brief ("…is handled BY siblings",
 * "delivered BY the other slices", "owned BY another slice") does NOT acknowledge that THIS brief
 * owns the scope — it says the opposite. Such an occurrence is disqualified so it cannot licence a
 * close (issue #858 round-3: the full-scope marker must assert this node's ownership of the closing
 * target, not merely mention the scope). Matches a completion verb immediately followed by `by` SOME
 * OTHER agent, or a `by <sibling/other/peer/the rest>` agent phrase. Attribution to the CURRENT slice
 * is an AFFIRMATIVE ownership assertion, not a disclaimer, so the `<verb> by` alternative excludes a
 * self-reference agent (`by this slice` / `by the current slice` / `by me` / `by us` / `by me here`)
 * via a negative lookahead — only attribution to a non-self agent disqualifies (issue #858 round-5
 * review: "allow current-slice ownership in passive attribution"). The sibling/peer/other alternative
 * allows an optional POSSESSIVE (`our`/`their`/`the`) before the noun — `delivered by OUR siblings` is
 * still attribution to OTHERS even though `our` is a self word (the round-5 self-exclusion lookahead
 * added `our`/`us`/`my`, which let `by our siblings` slip through both alternatives; issue #858
 * round-5 adversarial review). A possessive before a SELF noun (`by our team` / `by our slice`) is
 * unaffected — those nouns are not in the others list, so they still fail the lookahead-excluded self
 * branch and do NOT disqualify.
 *
 * The `<verb> by` branch ALSO excludes an implementation METHOD — a `by <gerund>` means-clause that
 * says HOW this slice delivers the scope (`implemented by updating the parser`, `satisfied by adding
 * the migration`, `delivered by carefully refactoring`), NOT attribution to another owner (issue #858
 * round-7 review). A negative lookahead right after `by\s+` skips a (optionally adverb-prefixed)
 * gerund, so an "implemented by doing X" acknowledgement stays valid. The gerund is excluded only
 * when it GOVERNS an object — i.e. it is followed by whitespace plus a continuation that is not a
 * coordinator (`and`/`or`/`then`) or a relative pronoun (`that`/`which`/`who`): `by updating the
 * parser` / `by doing it` / `by filing tickets` are means-clauses. A BARE terminal `-ing` word (end
 * of the assertion, or punctuation next) is an ACTOR noun, not a method — `owned by engineering`,
 * `handled by marketing`, `covered by staffing`, `provided by consulting` all still disqualify
 * (issue #858 round-8 adversarial review: the round-7 lookahead excluded ANY bare `-ing` word after
 * `by`, a fail-OPEN regression vs. round-6 that let an `-ing`-named actor slip past attribution).
 * The coordinator/relative-pronoun guard keeps an `-ing` noun CONJUNCT or noun+relative-clause an
 * actor (`by engineering and product`, `by engineering that reports to product`). A DETERMINER before
 * an `-ing` word (`by the training team`) makes it an actor noun phrase, not a bare gerund, so it is
 * NOT excluded and still disqualifies — attribution to a real actor is preserved. One accepted
 * tradeoff, fail-CLOSED: an intransitive or adverb-led gerund with no object (`by pairing`, `by
 * carefully refactoring` at assertion end) reads as an actor noun and still disqualifies — a rare
 * phrasing that errs toward flagging, never toward letting an attribution through.
 *
 * Tested against the marker's DELIVERY ASSERTION, not its whole comma-bounded clause (see
 * `deliveryAssertionAround`): an attribution governing an UNRELATED constraint coordinated onto the
 * clause by `and` (`Deliver the full scope of #12 AND the regression suite is handled by another team;
 * close #12.`) attributes that other constraint, not the marker's scope, so it must NOT disqualify the
 * close — the SAME false-positive class round-6 scoped the two negation disqualifiers for (issue #858
 * round-6 adversarial review). An attribution in the marker's OWN segment (`the full scope of #12 is
 * handled by siblings`) has no coordinator between it and the marker, so it stays in-segment and still
 * disqualifies. */
const SCOPE_ATTRIBUTED_TO_OTHERS =
  /(?:handled|delivered|covered|owned|done|provided|implemented|built|completed|satisfied|addressed|met)\s+by\s+(?!(?:the\s+)?(?:this|current|present|me|us|our|my|myself|ourselves|here)\b)(?!(?:\w+ly\s+)?\w+ing\s+(?:[^\w\s]|(?!and\b|or\b|then\b|that\b|which\b|who\b)\w))|\bby\s+(?:(?:the|our|their|its|his|her)\s+)?(?:siblings?|others?|another|peers?|other\s+slices?|sibling\s+slices?|the\s+rest|the\s+others?)\b/i;

/** ACTIVE-VOICE attribution to others: a sibling/other-slice SUBJECT performing a completion verb on the
 * scope (`Siblings deliver the full scope of #12`, `the other slices own every criterion`, `another
 * slice covers the whole issue`) credits OTHERS with the delivery exactly as the passive `delivered by
 * siblings` does, so it must disqualify the marker too (issue #858 round-8 review: the passive-only
 * `SCOPE_ATTRIBUTED_TO_OTHERS` let an active-voice sibling-ownership sentence restore the attribution
 * bypass, contradicting the per-node ownership invariant). Matches an OTHERS-noun subject (siblings /
 * peers / another slice / other slices / the rest / the others, optionally possessive) followed within a
 * couple of words by a completion verb — the active voice of `SCOPE_ATTRIBUTED_TO_OTHERS`'s verb list.
 * The subject allowlist is OTHERS only (never `this`/`current` slice, `I`, `we`), so active-voice SELF
 * ownership (`this slice delivers the full scope`) stays an affirmative assertion. A `our`-POSSESSIVE
 * self-reference (`our team delivers the full scope`) is likewise SELF-ownership — the passive equivalent
 * `delivered by our team` is already treated as valid self-ownership (the `SCOPE_ATTRIBUTED_TO_OTHERS`
 * self-exclusion) — so the possessive before a `team` noun excludes `our` specifically while staying
 * OPTIONAL: a BARE `team`/`teams` (`Team delivers the full scope`) is still OTHERS-attribution exactly
 * as the round-entry code flagged it — requiring a determiner there was a fail-open regression (issue
 * #858 round-9 adversarial review). Tested against the
 * marker's DELIVERY ASSERTION (like the passive check), so a sibling clause coordinated onto an
 * UNRELATED constraint by `and`, or sitting in a different comma/`;`-bounded clause, does not over-fire.
 *
 * The subject-to-verb window spans up to four words AND tolerates a coordinator (`and`/`or`/`then`)
 * inside it: the compound-predicate subject retention (see `deliveryAssertionAround`) deliberately keeps
 * the subject for `Siblings plan AND deliver the full scope` — including its ADVERB-LED form
 * (`COMPOUND_PREDICATE_LEAD` admits `(?:\w+ly\s+)?`, e.g. `Siblings plan and CAREFULLY deliver …`) — so
 * this check must reach the verb across the coordinator gap, or the very attribution bypass the
 * retention exists to close re-opens the moment one adverb is inserted (issue #858 round-9 adversarial
 * review). Widening the window cannot over-fire onto a SELF assertion (`this slice plans and carefully
 * delivers …`): the subject allowlist is OTHERS-only, so a self-subject never matches regardless of how
 * many words precede the verb. */
const SCOPE_ACTIVE_VOICE_OTHERS =
  /\b(?:(?:(?:the|their)\s+)?(?:siblings?|other\s+slices?|sibling\s+slices?|peers?|another\s+slice|the\s+rest|the\s+others?|others|upstream\s+slice|upstream\s+slices?)|(?:(?:(?!our\b)(?:the|their|another|other)\s+)?(?<!\bour )teams?))\s+(?:(?:(?:\w+ly|and|or|then|\w+)\s+)){0,4}?(?:handle|deliver|cover|own|provide|implement|build|complete|satisfy|address|meet|do|finish|ship)(?:s|es|ed|ing)?\b/i;

/** A whole-scope phrase whose CLAUSE explicitly NEGATES or DISCLAIMS it ("this slice does NOT deliver
 * the full scope of #12", "we won't cover every acceptance criterion", "the full scope of #12 is NOT
 * delivered here") does NOT acknowledge that this brief owns the scope — it asserts the opposite, yet
 * the bare substring `full scope` is still present (issue #858 round-4 review). Such an occurrence is
 * disqualified so a negated clause cannot licence a close and re-open the partial-close bypass.
 *
 * Negation comes in TWO grammatical shapes, handled separately so an UNRELATED trailing constraint is
 * not mistaken for scope negation (issue #858 round-5 review — `Deliver the full scope of #12 without
 * regressions; close #12.` must validate):
 *  - `SCOPE_NEGATED_CORE` — core negators (`not`/`never`/`cannot`/`n't`) and the delivery-failure
 *    idioms (`fails to`/`unable to`) that negate the assertion when they sit in the marker's OWN
 *    `and`-segment (`does not deliver the full scope`, `…full scope… is NOT delivered`). Tested against
 *    the marker's DELIVERY ASSERTION, not its whole comma-bounded clause (see
 *    `deliveryAssertionAround`): a core negator governing an UNRELATED constraint coordinated onto the
 *    clause by `and` (`Deliver the full scope of #12 AND do NOT introduce regressions; close #12.`)
 *    negates that other constraint, not the marker, so it must NOT disqualify the close (issue #858
 *    round-6 review). The assertion is the clause narrowed to the `and`-bounded segment the marker sits
 *    in, so a negator in a sibling coordinated segment is excluded while one in the marker's own segment
 *    (`does not deliver the full scope`) still disqualifies. The guarantee is therefore NARROWED from
 *    "wherever they sit": a negator split into a SIBLING `and`-segment no longer disqualifies via this
 *    pattern — unless it REFERENCES DELIVERY, which `SCOPE_NEGATED_AFTER_MARKER_DELIVERY` re-catches
 *    against the whole clause (issue #858 round-6 adversarial review).
 *  - `SCOPE_NEGATED_PREFIX` — exception/redirection PREFIXES (`without`, `other than`, `rather than`,
 *    `instead of`, `apart from`, `all but`, `excluding`, …) that negate only the phrase they GOVERN,
 *    i.e. the one that FOLLOWS them. They disqualify the marker only when they sit BEFORE it in the
 *    clause; a TRAILING occurrence governs some other phrase (`…full scope… WITHOUT regressions`,
 *    `…full scope… RATHER THAN a piecemeal split`) and is an affirmative closer.
 *
 * Conservative/fail-closed: the planner contract (plan.md) directs a genuine full-scope closer to
 * carry a plain AFFIRMATIVE acknowledgement, so negating the marker's assertion is a disclaimer, not an
 * assertion. The exception idiom covers `but` only in its narrow "except" phrases (`all but` /
 * `everything but` / `anything but` / `nothing but`) — a BARE `but` is left out deliberately: it is a
 * common affirmative conjunction ("the full scope of #12, but split across two commits"), so matching
 * it would over-fire on legitimate closers. The assertion-narrowing coordinator is `and`/`plus` ONLY
 * (NOT `but`/`or`): `but` is the exception idiom's own keyword (`but without covering X` must stay a
 * disclaimer of the marker, so its segment must still include the trailing negation), and `and` is the
 * unambiguous "independent additional constraint" conjunction the round-6 false positive turned on. */
const SCOPE_NEGATED_CORE = /\b(?:not|never|cannot|fail(?:s|ing|ed)?\s+to|unable\s+to)\b|n['’]t\b/i;
const SCOPE_NEGATED_PREFIX =
  /\b(?:without|exclud(?:e|es|ing|ed)|omit(?:s|ting|ted)?|aside\s+from|apart\s+from|other\s+than|rather\s+than|instead\s+of|short\s+of|all\s+but|everything\s+but|anything\s+but|nothing\s+but)\b/i;
/** Global-flag twin of `SCOPE_NEGATED_PREFIX`, derived from its `source` so the two never drift. Used by
 * `earliestNegatorEnd` to find, in ONE left-to-right scan of a clause, the earliest offset at which a
 * prefix negator completes (so each marker can be tested against its OWN before-marker prefix without
 * re-running the regex per marker — issue #858 round-14 review). */
const SCOPE_NEGATED_PREFIX_G = new RegExp(SCOPE_NEGATED_PREFIX.source, "gi");

/** A TRAILING `without <delivery gerund>` ("Deliver the full scope of #12 WITHOUT COVERING the edge
 * cases") still disclaims completeness — it is a negation, not the benign `without <noun>` constraint
 * ("without regressions") the before-marker-only split was carved out for. Restricting
 * `SCOPE_NEGATED_PREFIX` to the before-marker text (so a trailing "without regressions" stays
 * affirmative) was a fail-open regression for this trailing delivery-negating shape (issue #858
 * round-5 adversarial review): round-4's whole-clause check caught it, the split let it through. This
 * pattern distinguishes the two by what `without` GOVERNS: a delivery gerund (covering / delivering /
 * implementing / finishing / …) means part of the scope is left undelivered, so the marker is
 * disqualified; a plain noun (regressions / tests / breaking changes) is an unrelated trailing
 * constraint and stays affirmative. Tested against the marker's DELIVERY ASSERTION (the gerund sits
 * AFTER the marker; see `deliveryAssertionAround`) — like `SCOPE_NEGATED_CORE`, a `without <gerund>`
 * coordinated onto the clause by `and` (`Deliver the full scope of #12 AND refactor without breaking
 * the build; close #12.`) governs that other constraint, not the marker, and must NOT disqualify
 * (issue #858 round-6 review). A `but without covering X` stays IN the marker's assertion (`but` is not
 * an assertion-splitting coordinator), so that trailing disclaimer still disqualifies. Two guards keep
 * it from over-firing on a benign noun that merely LOOKS like a gerund:
 *  - an article/determiner between `without` and the word ("without A covering letter", "without THE
 *    building blocks") makes the word a NOUN, so the lookbehinds exclude it; and
 *  - `meeting` is deliberately left OUT of the gerund list — "without meeting notes" (a benign noun)
 *    is more common in a brief than "without meeting every criterion", and the core-negator /
 *    scope-classify layers backstop that phrasing.
 * The gerund list is the delivery vocabulary; a `without <noun>` never matches it. */
const SCOPE_NEGATED_WITHOUT_DELIVERY =
  /\bwithout\s+(?:\w+\s+){0,2}(?<!the\s)(?<!a\s)(?<!an\s)(?<!any\s)(?<!its\s)(?<!their\s)(?<!our\s)(?<!my\s)(?<!your\s)(?<!his\s)(?<!her\s)(?:covering|delivering|implementing|finishing|completing|building|satisfying|addressing|providing|handling|doing|shipping|including)\b/i;

/** A core negator (`not`/`never`/`cannot`/`n't`/`fails to`/`unable to`) that sits AFTER the marker and
 * REFERENCES DELIVERY still disclaims the marker's scope — `Deliver the full scope of #12 AND it is not
 * fully delivered; close #12.` asserts the scope is NOT delivered, yet the `and`-coordinator splits that
 * trailing disclaimer into a sibling segment the assertion-scoped `SCOPE_NEGATED_CORE` never sees, so
 * round-6's narrowing let it VALIDATE (a fail-open regression vs. the pre-round whole-clause test; issue
 * #858 round-6 adversarial review). Tested against the marker's whole comma-bounded CLAUSE (not the
 * `and`-segment): the negator may sit in a trailing coordinated segment, and the DELIVERY reference is
 * what ties it back to the marker. The delivery reference is EITHER a delivery noun/verb
 * (`delivered`/`cover`/`implement`/`scope`/`criterion`…) OR the anaphoric `it`/`that` referring back to
 * the just-named scope. An after-marker negation with NO delivery reference (`…AND do not introduce
 * regressions`, `…AND never break the build`) governs an UNRELATED constraint and stays affirmative —
 * this pattern does NOT match it, so the round-6 false-positive fix is preserved. The delivery
 * vocabulary mirrors the attribution/gerund lists (deliver/cover/implement/complete/scope/criterion/
 * checkbox/…) plus the anaphoric `it`/`that`. */
const SCOPE_NEGATED_AFTER_MARKER_DELIVERY =
  /(?:\b(?:not|never|cannot|fail(?:s|ing|ed)?\s+to|unable\s+to)\b|\b\w+n['’]t\b)(?:\s+[\w'’-]+){0,4}?\s+(?:it|that|deliver(?:y|s|ed|ing)?|cover(?:s|ed|ing)?|implement(?:s|ed|ing)?|complet(?:e|es|ed|ing)|finish(?:es|ed|ing)?|satisf(?:y|ies|ied|ying)|acceptance\s+criteri\w+|checkbox\w*|scope|criteri\w+|done)\b/i;

/** The explicit full-scope acknowledgement markers that licence a closing keyword. These are the
 * phrases the planner contract (resources/prompts/plan.md) directs a full-scope slice to carry, so a
 * legitimately-closing brief already contains one and is NOT rejected. Matching is case-insensitive
 * substring (not a bareword regex) so inflections ("full stated scope", "the full scope", "every
 * acceptance criterion", "all acceptance criteria", "owns the whole issue") all count.
 *
 * Every marker is ISSUE-ANCHORED — it names the whole issue/scope as the thing delivered ("the whole
 * issue", "all of #N", "the entire issue", "every acceptance criterion"). A BARE adverb of
 * completeness (`fully` / `completely` / `end-to-end` / `in full` / `in its entirety`) is
 * deliberately NOT a marker: it can modify a PARTIAL deliverable ("implement one criterion of #12
 * fully, then close #12"), so accepting it would silently disable the guard for exactly the partial
 * brief it exists to catch. The contract (plan.md) tells the planner to anchor the acknowledgement
 * to the issue's whole scope, so a legitimate closer always has an anchored form available.
 *
 * These phrases are whole-scope LANGUAGE only; `partialScopeClosePhrase` decides, per closing target,
 * whether a phrase occurrence is actually TIED to the issue being closed (same clause / sole issue)
 * and not attributed to others — a phrase alone, anywhere in the prompt, is NOT sufficient. */
const FULL_SCOPE_MARKERS: readonly string[] = [
  "full stated scope",
  "full scope",
  "every acceptance criterion",
  "all acceptance criteria",
  "every checkbox",
  "all checkboxes",
  "owns the whole",
  "own the whole",
  "complete stated scope",
  "entire scope",
  // Issue-anchored whole-scope paraphrases — the natural phrasings a planner uses when it genuinely
  // scopes a slice to the whole issue (the under-inclusive-marker false positive this widens for).
  "the whole issue",
  "whole issue",
  "the entire issue",
  "entire issue",
  "the complete issue",
  "complete issue",
  "all of #",
  "all of the issue",
  "the whole of #",
  "the whole of the issue",
];

/** True when `prompt` pairs a GitHub closing action with NO full-scope acknowledgement TIED to the
 * issue it closes — the partial-scope-close defect class (issue #858). Requires BOTH a closing action
 * and an issue reference (so a bare prose "close the door" or "Part of #12" never matches).
 *
 * The acknowledgement is TARGET-ASSOCIATED, not a global substring (issue #858 round-3): a whole-scope
 * phrase is credited to issue `N` only when `#N` is ANCHORED to that phrase (immediately adjacent —
 * "all of #N", "the whole issue #N", "full scope of #N", "#N's full scope"), or — when the whole
 * prompt references exactly one issue — to that sole issue (unambiguous). A marker anchored to a
 * DIFFERENT issue than the one closed (acknowledge #11's scope, close #12), or one ATTRIBUTED to
 * others ("the full scope of #12 is handled by siblings; … close #12"), does NOT licence the close.
 * Every numbered closing target must be acknowledged; a pronoun close ("close it") requires every
 * referenced issue to be acknowledged (we can't tell which "it" means, so fail closed).
 *
 * This is a lexical lint that cannot read the issue body, so it is the first of a two-layer guard:
 * the scope-classify gate (resources/prompts/scope-classify.md) reads each closed issue's checkboxes
 * at PR time and catches an under-delivery that is semantically — not lexically — a partial close. */
const CLAUSE_DELIMITERS = new Set([".", ";", ":", ",", "\n", "—"]);

/** An `http(s)://…` URL span. The body runs to whitespace or `)`; trailing clause-delimiter punctuation
 * (`.`/`,`/`;`/`:`/`!`/`?`) is trimmed because it is sentence punctuation, not URL structure (a URL
 * written at the end of a clause must not swallow that clause's boundary). Delimiters INSIDE the trimmed
 * span (the `.` in `github.com`, the `:` in `https:`) are part of the URL, not clause boundaries. */
const URL_SPAN = /https?:\/\/[^\s)]+/gi;
const URL_TRAILING_PUNCT = /[.;:,!?]+$/;

/** The `[start,end)` spans of every URL in `prompt`, with trailing sentence punctuation excluded. */
function urlSpans(prompt: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const re = new RegExp(URL_SPAN.source, "gi");
  let m = re.exec(prompt);
  while (m !== null) {
    let end = m.index + m[0].length;
    const trailing = m[0].match(URL_TRAILING_PUNCT);
    if (trailing) end -= trailing[0].length;
    out.push([m.index, end]);
    m = re.exec(prompt);
  }
  return out;
}

/** The sorted clause-delimiter POSITIONS in `prompt`, computed once in a single O(n) pass. The
 * full-scope acknowledgement scan tests each marker occurrence against its surrounding clause; locating
 * that clause by scanning back/forward per occurrence makes the whole scan QUADRATIC in prompt length
 * when a prompt repeats a marker (issue #858 round-11 review — a valid 20,000-char prompt with repeated
 * `full scope` markers was rescanned thousands of times, monopolising the event loop across the
 * allowed 256 nodes). Precomputing the boundaries once and binary-searching them per occurrence keeps
 * the aggregate scan O(n log n) regardless of marker count.
 *
 * A delimiter INSIDE a URL is NOT a boundary (issue #858 round-12 review): treating the `:` in `https:`
 * or the `.` in `github.com` as a boundary split an issue URL, so the attribution/negation checks saw
 * only the fragment before the URL (`The full scope of https`) and missed the assertion that followed it
 * (`… is handled by siblings`). URL spans are detected once and their interior delimiters skipped. */
function clauseBoundaries(prompt: string): number[] {
  const spans = urlSpans(prompt);
  let spanIdx = 0;
  const out: number[] = [];
  for (let i = 0; i < prompt.length; i++) {
    // Advance past any span that ends at/before i (spans are non-overlapping and in order).
    while (spanIdx < spans.length && spans[spanIdx][1] <= i) spanIdx++;
    const inUrl = spanIdx < spans.length && i >= spans[spanIdx][0] && i < spans[spanIdx][1];
    if (inUrl) continue;
    if (CLAUSE_DELIMITERS.has(prompt.charAt(i))) out.push(i);
  }
  return out;
}

/** The start of the clause containing `idx`: one past the last delimiter strictly before `idx`. */
function clauseStartAt(b: number[], idx: number): number {
  let lo = 0;
  let hi = b.length; // first index with b[i] >= idx
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (b[mid] < idx) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? 0 : b[lo - 1] + 1;
}

/** The end of the clause containing `idx`: the first delimiter at or after `idx` (exclusive). */
function clauseEndAt(b: number[], idx: number, len: number): number {
  let lo = 0;
  let hi = b.length; // first index with b[i] >= idx
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (b[mid] < idx) lo = mid + 1;
    else hi = mid;
  }
  return lo === b.length ? len : b[lo];
}

/** The earliest absolute offset in `[start, end)` at which a `SCOPE_NEGATED_PREFIX` exception/redirection
 * negator COMPLETES, or `+Infinity` when the span holds none. `SCOPE_NEGATED_PREFIX` disqualifies a
 * marker only when a negator sits fully BEFORE it, and it is an UNANCHORED "contains" test monotonic in
 * the marker offset `i` (once a negator is inside `slice(start, i)` it stays inside as `i` grows). So a
 * marker at offset `i` in this clause is prefix-negated iff this value is `<= i` — computing it ONCE per
 * clause (via a single global-regex scan, taking the minimum match-END over every match) lets each of
 * the clause's markers be judged against its OWN prefix, instead of reusing one clause-wide boolean that
 * let the first (shortest-prefix) marker decide every later one (issue #858 round-14 review). The single
 * scan keeps the per-clause cost linear — no O(markers · clause-length) quadratic on a long
 * delimiter-free clause. */
function earliestNegatorEnd(prompt: string, start: number, end: number): number {
  const clause = prompt.slice(start, end);
  SCOPE_NEGATED_PREFIX_G.lastIndex = 0;
  let min = Number.POSITIVE_INFINITY;
  let m: RegExpExecArray | null = SCOPE_NEGATED_PREFIX_G.exec(clause);
  while (m !== null) {
    const matchEnd = start + m.index + m[0].length;
    if (matchEnd < min) min = matchEnd;
    if (m[0].length === 0) SCOPE_NEGATED_PREFIX_G.lastIndex++; // defensive: never loop on a zero-width match
    m = SCOPE_NEGATED_PREFIX_G.exec(clause);
  }
  return min;
}

/** The bounded text of the marker's own clause that lies BEFORE the marker occurrence at `idx`, used to
 * test the part-qualifier `PART_QUALIFIER_BEFORE_MARKER` — which narrows only the phrase that FOLLOWS it,
 * so it disqualifies the marker only when it precedes it (issue #858 round-5 review).
 *
 * `PART_QUALIFIER_BEFORE_MARKER` is a `$`-anchored SUFFIX pattern matching a bounded handful of words (a
 * partitive plus `of` and a determiner), so only the trailing few words can match: return at most the
 * last `PREFIX_WINDOW` chars — cut at a word boundary so the leading `\b` never sees a spliced token.
 * Testing the WHOLE growing before-clause per marker made the `$`-anchored regex scan O(clause-length)
 * per marker — O(markers · clause) overall, quadratic on a long delimiter-free clause (issue #858
 * round-12 review).
 *
 * This window is sound ONLY for a `$`-anchored suffix pattern. The OTHER before-marker consumer,
 * `SCOPE_NEGATED_PREFIX`, is an UNANCHORED "contains" test (a negator anywhere in the before-clause
 * disqualifies), so capping it to this window silently drops a negator sitting more than `PREFIX_WINDOW`
 * chars before the marker — a fail-open regression (issue #858 round-12 adversarial review). That
 * consumer therefore tests the WHOLE before-marker text, with the earliest negator offset cached per
 * clause start (see `negatedPrefixEndByClause` / `earliestNegatorEnd` in `partialScopeClosePhrase`); it does
 * NOT use this bounded window. */
const PREFIX_WINDOW = 96;
function clauseBeforeMarker(prompt: string, idx: number, b: number[]): string {
  const start = clauseStartAt(b, idx);
  if (idx - start <= PREFIX_WINDOW) return prompt.slice(start, idx);
  // Cut at a whitespace boundary at/after `idx - PREFIX_WINDOW` so no token is spliced (a mid-token cut
  // could create a spurious `\b` for the consumer's leading anchor).
  let cut = idx - PREFIX_WINDOW;
  while (cut < idx && !/\s/.test(prompt.charAt(cut))) cut++;
  return prompt.slice(cut, idx);
}

/** A coordinating conjunction that joins an INDEPENDENT additional constraint onto a clause. Only `and`
 * (and its `plus`/`&` kin) qualifies: it is the unambiguous "and also do X" additive conjunction, so a
 * negation in the segment it introduces (`…full scope of #12 AND do not introduce regressions`) governs
 * that other constraint, not the marker. `but`/`or`/`nor` are deliberately EXCLUDED — `but` is the
 * exception idiom's own keyword (`but without covering X` must keep the trailing negation inside the
 * marker's assertion so it still disqualifies), and `or` rarely coordinates an independent constraint in
 * a planner brief. (issue #858 round-6 review) */
const ASSERTION_COORDINATOR = /\b(?:and|plus)\b|&&?/gi;

/** Test-only instrumentation: the number of clause-scan steps (coordinator-threshold sweep iterations +
 * per-marker coordinator examinations) performed by the full-scope acknowledgement scan since the last
 * `resetClauseScanSteps()`. This lets the complexity regression test assert the scan is LINEAR in clause
 * size with a deterministic operation count instead of a nondeterministic wall-clock threshold (issue
 * #858 round-12 review). Not read in production logic. */
let clauseScanSteps = 0;

/** Test-only: read and reset the clause-scan step counter. Returns the count since the previous reset. */
export function drainClauseScanSteps(): number {
  const n = clauseScanSteps;
  clauseScanSteps = 0;
  return n;
}

/** Precomputed, per-clause data that lets each marker's delivery-assertion segment be located WITHOUT
 * re-scanning the clause. Round-11 precomputed the delimiter boundaries once and binary-searched them,
 * but `deliveryAssertionAround` still re-ran the coordinator regex over the whole clause and re-derived
 * every coordinator's compound-predicate status for EACH marker — so a long delimiter-free clause with M
 * markers and C coordinators cost O(M·C) slice+scan work, and the old O(tokens²)
 * `isCompoundPredicateContinuation` made it worse (issue #858 round-12 review: a valid 20,000-char
 * `full scope … and …` prompt took minutes across the 256 allowed nodes). This precompute is built ONCE
 * per clause in a single forward pass; each marker then costs O(number of coordinators in its clause)
 * with O(1) compound lookups and no re-slicing. */
interface ClauseAssertionData {
  /** The clause text (delimiter-bounded). */
  clause: string;
  /** Coordinator occurrences in order: `[bStart, bEnd]` char offsets within `clause`. */
  coords: Array<[number, number]>;
  /** Per coordinator, the minimal MARKER token index at which the text it introduces (`bEnd` up to the
   * marker) becomes a compound-predicate continuation — i.e. the coordinator stops splitting. `Infinity`
   * when the introduced text never leads with a verb. Lets the per-marker compound test be O(1). */
  compoundAtToken: number[];
  /** Token start offsets within `clause` (for mapping a marker char offset to its token index). */
  tokenStarts: number[];
  /** Per token `t`, the smallest token index `s` such that every token in `[s, t)` is an
   * adverb/coordinator (`isSkip`). The "near window" before a marker at token `t` is `[s, t)`; a
   * coordinator ending inside it has an empty/adverbs-only `introduced`, which is exactly when the
   * marker-lead compound test applies. */
  nearStart: number[];
  /** Per coordinator, `tokenIndexAt(bEnd)` — the first token at/after the coordinator's end. */
  coordTok: number[];
  /** Whether each token is an adverb/coordinator (`quickly`/`and`/`or`/`then`/`-ly`). */
  isSkip: boolean[];
  /** The first token index at/after a char offset (binary search over `tokenStarts`). */
  tokenIndexAt: (pos: number) => number;
  // --- Mutable ascending-sweep state (reset per clause; markers are fed in ascending position order) ---
  /** Index into `coords` of the next coordinator not yet pushed onto the far heap. */
  farPtr: number;
  /** Max-heap (by `bEnd`) of far coordinators' `[bEnd, compoundAtToken]`, with lazy expiry. */
  farHeap: Array<[number, number]>;
}

/** A token that can lead a compound predicate's adverb/coordinator run (`quickly`, `and`, `or`, `then`). */
const COMPOUND_SKIP_TOKEN = /^(?:\w+ly|and|or|then)$/i;
/** A token that is a delivery/completion verb lead (the compound predicate's head). Mirrors the verb
 * alternation in `COMPOUND_PREDICATE_LEAD`; matched against a whole token so a trailing `\b` inside the
 * token (e.g. `handle-bar`) still counts, exactly as the sticky lead pattern does. */
const COMPOUND_VERB_TOKEN =
  /^(?:handle|deliver|cover|own|provide|implement|build|complete|satisfy|address|meet|do|finish|ship|plan|design|scope|close|fix|resolve|add|update|open|write|create|land|merge|test|verify|document)(?:s|es|ed|ing)?\b/i;

/** Build the per-clause precompute in ONE forward pass (see `ClauseAssertionData`). Pure string/regex
 * tokenisation plus a monotonic sweep — O(tokens + coordinators) per clause. */
function buildClauseAssertionData(clause: string): ClauseAssertionData {
  // Tokenise once (whitespace-separated runs), recording each token's start offset.
  const tokenStarts: number[] = [];
  const isSkip: boolean[] = [];
  const isVerb: boolean[] = [];
  {
    const re = /\S+/g;
    let m = re.exec(clause);
    while (m !== null) {
      tokenStarts.push(m.index);
      isSkip.push(COMPOUND_SKIP_TOKEN.test(m[0]));
      isVerb.push(COMPOUND_VERB_TOKEN.test(m[0]));
      m = re.exec(clause);
    }
  }
  const T = tokenStarts.length;
  // nextContent[k] = smallest token index >= k that is NOT an adverb/coordinator (the lead candidate of
  // the suffix starting at k); T when the rest is all adverbs/coordinators.
  const nextContent = new Array<number>(T + 1).fill(T);
  for (let k = T - 1; k >= 0; k--) nextContent[k] = isSkip[k] ? nextContent[k + 1] : k;
  // leadVerbReach[k] = the verb's token index when the suffix starting at k leads with a verb, else Infinity.
  const leadVerbReach = new Array<number>(T).fill(Number.POSITIVE_INFINITY);
  for (let k = 0; k < T; k++) {
    const nc = nextContent[k];
    if (nc < T && isVerb[nc]) leadVerbReach[k] = nc;
  }
  // Coordinator occurrences in order.
  const coords: Array<[number, number]> = [];
  {
    const re = new RegExp(ASSERTION_COORDINATOR.source, "gi");
    let m = re.exec(clause);
    while (m !== null) {
      coords.push([m.index, m.index + m[0].length]);
      m = re.exec(clause);
    }
  }
  // The first token index at/after a char offset (binary search over tokenStarts).
  const tokenIndexAt = (pos: number): number => {
    let lo = 0;
    let hi = T;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tokenStarts[mid] < pos) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  // Per coordinator, the marker token index at which it stops splitting when its introduced text is a
  // compound-predicate continuation. The introduced text must be VERB-LED — its FIRST content token,
  // after skipping a leading adverb/coordinator run, is a completion verb (`and deliver …`, `and quickly
  // own …`). `leadVerbReach[te]` answers exactly that lead question for the suffix starting at the
  // coordinator's first introduced token `te`: it is the verb's token index (finite) iff the introduced
  // text leads with a verb, else `Infinity`.
  //
  // Testing only the LEAD (not any later suffix) is the correct semantics (issue #858 round-13 review):
  // scanning every later token until SOME suffix reaches a verb misclassifies an INDEPENDENT clause whose
  // verb merely sits later (`… and this slice delivers the full scope of #12`) as a compound predicate,
  // retaining an unrelated earlier negation/attribution; and that nested scan was itself O(coords ·
  // tokens) on a clause whose introduced text never leads with a verb. When the introduced text leads
  // with a verb the coordinator shares the prior subject for EVERY marker at/after the first introduced
  // token, so the threshold is the constant `te + 1` (the marker sits at/after token `te`); when it does
  // not, the coordinator always splits (`Infinity`). This is O(1) per coordinator — no sweep.
  const compoundAtToken = coords.map(([, bEnd]) => {
    const te = tokenIndexAt(bEnd);
    return te < T && leadVerbReach[te] !== Number.POSITIVE_INFINITY ? te + 1 : Number.POSITIVE_INFINITY;
  });
  // nearStart[t] = smallest token index `s` such that tokens [s, t) are all adverb/coordinator (`isSkip`).
  // Computed in one forward pass: as t advances, the window's left edge resets to t whenever token t-1 is
  // NOT a skip token, and otherwise extends.
  const nearStart = new Array<number>(T + 1).fill(0);
  {
    let left = 0;
    for (let t = 0; t <= T; t++) {
      if (t > 0 && !isSkip[t - 1]) left = t;
      nearStart[t] = left;
    }
  }
  const coordTok = coords.map(([, bEnd]) => tokenIndexAt(bEnd));
  return {
    clause,
    coords,
    compoundAtToken,
    tokenStarts,
    nearStart,
    coordTok,
    isSkip,
    tokenIndexAt,
    farPtr: 0,
    farHeap: [],
  };
}

/** Max-heap (by element `[0]`, the coordinator `bEnd`) operations for the far-coordinator sweep. A tiny
 * binary heap; expiry of compound coordinators is LAZY (skipped at the top on read), so a coordinator is
 * pushed/popped at most once per clause — keeping the ascending marker sweep O((markers + coordinators)
 * log coordinators) per clause instead of O(markers · coordinators). */
function heapPush(heap: Array<[number, number]>, item: [number, number]): void {
  heap.push(item);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (heap[parent][0] >= heap[i][0]) break;
    [heap[parent], heap[i]] = [heap[i], heap[parent]];
    i = parent;
  }
}

function heapPop(heap: Array<[number, number]>): void {
  const last = heap.pop();
  if (heap.length === 0 || last === undefined) return;
  heap[0] = last;
  let i = 0;
  for (;;) {
    const l = 2 * i + 1;
    const r = 2 * i + 2;
    let m = i;
    if (l < heap.length && heap[l][0] > heap[m][0]) m = l;
    if (r < heap.length && heap[r][0] > heap[m][0]) m = r;
    if (m === i) break;
    [heap[m], heap[i]] = [heap[i], heap[m]];
    i = m;
  }
}

/** The marker's DELIVERY ASSERTION: its own comma-bounded clause, further narrowed to the
 * `and`-coordinated segment the marker occurrence at `[markerStart,markerEnd)` sits in. Used by the
 * whole-assertion negation disqualifiers (`SCOPE_NEGATED_CORE`, `SCOPE_NEGATED_WITHOUT_DELIVERY`) so a
 * negator governing an UNRELATED constraint coordinated onto the clause by `and` does not disqualify the
 * marker, while a negator in the marker's own segment still does (issue #858 round-6 review). A negator
 * directly on the marker (`does not deliver the full scope`) has no coordinator between it and the
 * marker, so it stays in-segment and still disqualifies; the fail-closed default is the whole clause
 * when no coordinator splits it.
 *
 * `cache` memoises `buildClauseAssertionData` per clause start so the many markers sharing one clause do
 * not each rebuild it (issue #858 round-12 review).
 *
 * Returns the segment text AND its absolute (`prompt`-relative) `[absStart, absEnd)` bounds. The bounds
 * let the caller group occurrences that share a segment start: those segments are nested prefixes
 * (same start, growing end), so a "contains" disqualifier regex over them is MONOTONIC in the end offset
 * — the basis for the per-group memoisation in `partialScopeClosePhrase` (issue #858 round-12 review). */
function deliveryAssertionAround(
  prompt: string,
  markerStart: number,
  markerEnd: number,
  b: number[],
  cache: Map<number, ClauseAssertionData>,
): { text: string; absStart: number; absEnd: number } {
  const cStart = clauseStartAt(b, markerStart);
  let data = cache.get(cStart);
  if (data === undefined) {
    data = buildClauseAssertionData(prompt.slice(cStart, clauseEndAt(b, markerStart, prompt.length)));
    cache.set(cStart, data);
  }
  const { clause, coords, compoundAtToken, nearStart, coordTok, tokenIndexAt } = data;
  // The clause spans the marker; locate the marker's offset within it (the clause start is the first
  // delimiter boundary at or before markerStart).
  const relStart = markerStart - cStart;
  const relEnd = markerEnd - cStart;
  // The marker's token index: the first token starting at/after relStart. Markers are whole words found
  // by substring scan, so relStart is always a token start.
  const markerToken = tokenIndexAt(relStart);

  // The marker's assertion segment is `[segStart, segEnd)`: segStart is the end of the LAST coordinator
  // before the marker that genuinely SPLITS (is not a compound-predicate continuation), segEnd the start
  // of the first coordinator at/after the marker. A coordinator BEFORE the marker normally splits, but a
  // coordinator introducing a COMPOUND PREDICATE — a bare verb phrase with no new subject — shares the
  // prior segment's subject, so it must NOT split (else the active-voice attribution check loses the
  // subject; issue #858 round-9 review).
  //
  // Markers are fed in ASCENDING position order, so this is a single forward sweep per clause (issue
  // #858 round-12 review). Coordinators split into two sets relative to the marker:
  //  - FAR coordinators end before the marker's "near window" (the trailing adverb/coordinator run), so
  //    their introduced text contains a real (non-adverb) token and the marker-lead test canNOT apply —
  //    their compound status is purely the precomputed threshold. The max valid far `bEnd` is tracked on
  //    a max-heap, advanced and expired monotonically.
  //  - NEAR coordinators end inside the near window (empty/adverbs-only introduced), so the marker-lead
  //    test (mlc) CAN apply; there are only as many as the adverb run is long, so they are checked
  //    individually.
  const nStart = nearStart[markerToken];

  // FAR set: coordinators with coordTok <= nStart-1 (they end at/before the near window's start, so a
  // non-skip token lies between them and the marker). Push newly-in-range coordinators; expire those whose
  // compound threshold the marker has passed (they no longer split). The heap top is the max valid bEnd.
  while (data.farPtr < coords.length && coordTok[data.farPtr] <= nStart - 1) {
    heapPush(data.farHeap, [coords[data.farPtr][1], compoundAtToken[data.farPtr]]);
    data.farPtr++;
  }
  while (data.farHeap.length > 0 && data.farHeap[0][1] <= markerToken) heapPop(data.farHeap);
  const far = data.farHeap.length > 0 ? data.farHeap[0][0] : 0;

  // NEAR set: coordinators from farPtr onward whose bEnd <= relStart (they end inside the near window or
  // right at the marker). These are few (the adverb run is short); test each with the full compound rule.
  let near = 0;
  for (let ci = data.farPtr; ci < coords.length; ci++) {
    clauseScanSteps++; // test instrumentation: one near-coordinator examined per marker
    const bEnd = coords[ci][1];
    if (bEnd > relStart) break; // coords are ordered; past the marker
    // The marker's OWN lead is the continuation when the coordinator sits right at the marker
    // (`… and OWN the whole`, `introduced` empty) OR when only adverbs/coordinators intervene
    // (`… and QUICKLY own the whole`). In both the predicate's head verb is inside the marker, so test
    // the marker's lead.
    const introduced = clause.slice(bEnd, relStart);
    const markerLeadIsCompound =
      (introduced.trim() === "" || /^(?:\s*(?:\w+ly|and|or|then))*\s*$/.test(introduced)) &&
      isCompoundPredicateContinuation(clause.slice(relStart, relEnd));
    const compound = markerToken >= compoundAtToken[ci] || markerLeadIsCompound;
    if (bEnd > near && !compound) {
      near = bEnd;
    }
  }
  const segStart = Math.max(far, near);

  // segEnd: the start of the first coordinator at/after the marker's end (binary search — coords are
  // ordered by bStart).
  let segEnd = clause.length;
  {
    let lo = 0;
    let hi = coords.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (coords[mid][0] < relEnd) lo = mid + 1;
      else hi = mid;
    }
    if (lo < coords.length) segEnd = coords[lo][0];
  }
  // Return ABSOLUTE (prompt-relative) bounds so the caller can group occurrences sharing a segment start.
  return { text: clause.slice(segStart, segEnd), absStart: cStart + segStart, absEnd: cStart + segEnd };
}

/** True when the text between a coordinator and the marker is a COMPOUND PREDICATE continuation — a bare
 * verb phrase (optionally adverb-led) with NO subject noun of its own. `Siblings plan and DELIVER the
 * full scope` has `deliver` right after `and` (a verb, no new subject), so the `and` shares the prior
 * subject `Siblings`. By contrast `… and THE REGRESSION SUITE is handled …` leads with a determiner/noun
 * (a new subject), so it is an independent constraint, not a compound predicate. The heuristic: the
 * continuation leads with an optional adverb then a VERB (a delivery/completion verb or a generic
 * `-ing`/`-s`/base verb), never a determiner/pronoun/noun. Conservative — it only suppresses the split
 * when the lead word is clearly verb-like, so an independent constraint with a nominal subject still
 * splits (issue #858 round-9 review). */
const COMPOUND_PREDICATE_LEAD =
  /^\s*(?:(?:\w+ly|and|or|then)\s+)*(?:handle|deliver|cover|own|provide|implement|build|complete|satisfy|address|meet|do|finish|ship|plan|design|scope|close|fix|resolve|add|update|open|write|create|land|merge|test|verify|document)(?:s|es|ed|ing)?\b/i;
/** Sticky (anchored at `lastIndex`) form of the lead test, WITHOUT the leading `^\s*` — the caller
 * positions `lastIndex` at a token start. Derived from `COMPOUND_PREDICATE_LEAD.source` (single source of
 * truth — no divergent copy of the verb list) by stripping the leading `^\s*` anchor and adding the
 * sticky flag. Used by the linear token scan in `isCompoundPredicateContinuation` so testing every
 * token-suffix of a segment is O(tokens), not the O(tokens²) of re-joining and re-matching each suffix
 * (`tokens.slice(k).join(" ")` rebuilt a fresh string per suffix — issue #858 round-12 review: on a long
 * delimiter-free clause that per-suffix re-join made the whole full-scope scan superlinear). */
const COMPOUND_PREDICATE_LEAD_STICKY = new RegExp(
  // Strip the leading `^` anchor and the `\s*` run (the caller positions lastIndex at a token start).
  COMPOUND_PREDICATE_LEAD.source.replace(/^\^/, "").replace(/^\\s\*/, ""),
  "iy",
);
// Reference the anchored form so the canonical pattern stays a live symbol (the sticky derivative is the
// one used in the hot scan); this also guards the derivation above against a source drift that drops the
// anchor the `.replace` expects.
void COMPOUND_PREDICATE_LEAD;
function isCompoundPredicateContinuation(between: string): boolean {
  // A compound predicate is a bare VERB PHRASE with no subject of its own. It can be verb-led
  // (`and deliver …`), adverb-led (`and carefully deliver …`), or a coordinator+adverb chain whose
  // LAST token is the verb (`and quickly own …`, `and then handle …`) — the verb need not be the FIRST
  // word, only the predicate's head. So test the lead at the start AND after each adverb/coordinator
  // boundary: if any suffix leads with a completion verb, the segment is a compound continuation and
  // the coordinator shares the prior subject (issue #858 round-9 adversarial review — requiring the
  // verb first dropped the subject for `design and quickly own`, re-opening the attribution bypass).
  //
  // Test each token start with the STICKY lead pattern (O(1) per position, O(tokens) total) instead of
  // rebuilding every suffix string (O(tokens²)). Behaviour-identical to the suffix-join form: the lead
  // pattern only inspects a leading run of adverb/coordinator tokens then one verb, so anchoring it at
  // each token start matches exactly the suffixes the old loop re-joined (verified by differential fuzz).
  const n = between.length;
  let i = 0;
  while (i < n) {
    while (i < n && /\s/.test(between.charAt(i))) i++; // skip whitespace to the next token start
    if (i >= n) break;
    COMPOUND_PREDICATE_LEAD_STICKY.lastIndex = i;
    if (COMPOUND_PREDICATE_LEAD_STICKY.test(between)) return true;
    while (i < n && !/\s/.test(between.charAt(i))) i++; // advance past this token
  }
  return false;
}

/** A whole-scope marker narrowed by a PREFIX PARTITIVE ("half of every acceptance criterion", "part of
 * the whole issue", "a subset of the full scope") scopes the acknowledgement DOWN to a part, so it must
 * NOT licence a close — the mirror of `PART_QUALIFIER_AFTER_MARKER` on the LEADING side (issue #858
 * round-5 review: "detect partial-scope qualifiers before the issue marker"). Matches a partitive
 * quantifier at the END of the marker's before-clause text, so it is adjacent to the marker. The `of`
 * is OPTIONAL: the most common English partitive drops it ("half the full scope", "part the whole
 * issue", "half my scope"), so requiring a literal `of` let exactly those siblings bypass the guard
 * (issue #858 round-5 adversarial review). An optional determiner/possessive (`the`/`its`/`my`/`our`/…)
 * may sit between the partitive and the marker. Whole quantifiers (`all of`, `the whole of`) are
 * deliberately excluded — they denote the WHOLE, not a part — and an unrelated earlier "… of …" ("as
 * part of the milestone, deliver the full scope …") is not adjacent to the marker, so it does not
 * disqualify. */
const PART_QUALIFIER_BEFORE_MARKER =
  /\b(?:(?:a|one|two|three|four|five)\s+)?(?:half|part|portion|some|subset|fraction|piece|bit|chunk|segment|slice|section|fragment|sliver|handful|couple|number|few|several|most|many|much|majority|minority|remainder|rest)\s+(?:of\s+)?(?:(?:the|its|this|that|each|every|all|a|my|our|your|their|his|her)\s+)?$/i;

/** A whole-scope marker immediately followed by a PART-QUALIFIER scopes the acknowledgement DOWN to a
 * part, so it must NOT licence a close (issue #858 round-3 adversarial review). Matching is a bare
 * substring, so "the whole issue's parser slice", "all of #12's backend", and "every acceptance
 * criterion's auth half" all credit the marker even though each describes a PARTIAL deliverable — the
 * exact defect class the guard exists to catch. This pattern matches the text IMMEDIATELY after a
 * marker occurrence when that text is a possessive (`'s <part>`) or partitive (`of <part>` / `of the
 * <part>`) that narrows the whole to one slice. The marker is anchored at its end (`end`), so the
 * qualifier must be adjacent — a part-word appearing LATER in the clause ("the whole issue #12,
 * including the parser slice") does NOT disqualify. The part-word list is the vocabulary a planner
 * uses to name a sub-scope; it is deliberately broad (any of these words right after the marker means
 * the acknowledgement is not whole-scope). */
const PART_QUALIFIER_AFTER_MARKER =
  /^(?:['’]s|of)\s+(?:(?:the|a|an|one|first|second|third|single|only|just)\s+){0,2}(?:parser|slice|part|portion|half|backend|frontend|auth|criteri(?:on|a)|checkbox|front|back|ui|api|db|database|server|client|component|module|piece|section|stage|step|phase|bit|chunk|segment|subset|subpart|aspect|layer|tier|side|edge|corner|fragment|shard|sliver|remnant|rest|remainder)\b/i;

/** True when the text immediately after a whole-scope marker occurrence (at `[start,end)`) is a
 * part-qualifier that scopes the acknowledgement DOWN to a part — disqualifying the occurrence so it
 * cannot licence a close. The qualifier can follow the marker directly ("the whole issue's parser
 * slice"), follow a connective word the marker is a prefix of ("own the whole issue's backend" — the
 * marker "own the whole" ends before "issue"), or follow the `#N` anchor the marker attaches to ("all
 * of #12's backend"). So we first consume any run of connective/anchor tokens (whitespace, `issue`,
 * `scope`, `of`, `the`, `#N`) and then test for the part-qualifier at each step. */
function isPartQualified(prompt: string, end: number): boolean {
  const rest = prompt.slice(end, end + 64);
  if (PART_QUALIFIER_AFTER_MARKER.test(rest)) return true;
  // Walk past one connective/anchor token at a time, re-testing for the qualifier after each, so a
  // qualifier that follows "issue" / "scope" / "#N" (etc.) right after the marker still disqualifies.
  const step = /^(\s+|issue\b|scope\b|of\b|the\b|#[0-9]+|[0-9]+)/i;
  let offset = 0;
  for (let n = 0; n < 4; n++) {
    const m = rest.slice(offset).match(step);
    if (!m) break;
    offset += m[0].length;
    if (PART_QUALIFIER_AFTER_MARKER.test(rest.slice(offset))) return true;
  }
  return false;
}

/** A TRAILING scope-EXCLUSION connective (`except`/`excluding`/`excluded`/`omitting`/`other than`/
 * `apart from`/`aside from`/`but not`/`save for`/`with the exception of`/`minus`) that narrows a whole-scope marker DOWN to "the
 * whole MINUS a named part" — so it must NOT licence a close (issue #858 round-15 review). This is the
 * AFTER-anchor mirror of the before-marker `SCOPE_NEGATED_PREFIX` exception vocabulary: in `Deliver the
 * full scope of #12, excluding the parser; close #12.` the exclusion sits AFTER the marker's `#12`
 * anchor and the comma ends the marker's clause before it, so neither the clause-bounded
 * `SCOPE_NEGATED_AFTER_MARKER_DELIVERY` re-catch nor the before-marker `SCOPE_NEGATED_PREFIX` ever sees
 * it, and the explicitly-partial brief validated. Keyed `^\s*,?\s*…` so it may cross at most ONE comma
 * (the clause boundary the exclusion typically follows); the negative lookahead keeps an EXCLUSION OF
 * NOTHING (`excluding nothing`, `except none`, `other than no part`) affirmative — that still delivers
 * the whole scope. A BARE trailing `but` (`…, but split across two commits`) is deliberately NOT here —
 * only the `but not` exception idiom is — mirroring `SCOPE_NEGATED_PREFIX`, which leaves bare `but` out
 * as a common affirmative conjunction. Trailing `without`/`rather than`/`instead of` are likewise
 * excluded: those govern a manner/constraint and stay affirmative (the `without <delivery gerund>` case
 * is already caught by `SCOPE_NEGATED_WITHOUT_DELIVERY`). */
const SCOPE_EXCLUSION_LEAD =
  /^\s*,?\s*\b(?:except(?:ing|\s+for)?|exclud(?:e|es|ed|ing)|omit(?:s|ted|ting)?|other\s+than|apart\s+from|aside\s+from|save\s+for|but\s+not|with\s+the\s+exception\s+of|minus)\b\s+(?!nothing\b|none\b|no\b|any\s+other\b)\S/i;

/** True when a whole-scope marker ending at `end` is narrowed by a TRAILING exclusion phrase that sits
 * after the marker's issue anchor (and at most one comma). We walk past the anchor run — whitespace,
 * `of`/`the`/`issue`/`scope`/`'s`, a bare or repo-qualified `#N`, or an issue URL — re-testing for the
 * exclusion connective after each token, so `full scope of #12, excluding the parser` disqualifies even
 * though the exclusion is several anchor tokens and a comma past the marker. The walk is bounded (at
 * most 8 anchor tokens) and `SCOPE_EXCLUSION_LEAD` crosses at most one comma, so a distant `excluding`
 * governing an unrelated later phrase cannot reach back and disqualify this marker. */
function isExclusionQualified(prompt: string, end: number): boolean {
  const rest = prompt.slice(end, end + 96);
  const step = /^(?:\s+|['’]s|of\b|the\b|issue\b|scope\b|#?\s*[0-9]+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|https?:\/\/[^\s)]+)/i;
  let offset = 0;
  for (let n = 0; n < 8; n++) {
    if (SCOPE_EXCLUSION_LEAD.test(rest.slice(offset))) return true;
    const m = rest.slice(offset).match(step);
    if (!m || m[0].length === 0) break;
    offset += m[0].length;
  }
  return false;
}

/** The repo-qualified issue KEY (see `issueKey`) ANCHORED to a whole-scope phrase occupying
 * `[start,end)` in `prompt`, or null if none is adjacent. Checks, in order: a `#N` (optionally
 * `owner/repo#N`) or an issue URL (`…/owner/repo/issues/N`) immediately AFTER the phrase (through at
 * most a few connective words — "of", "the", "issue"; or directly, for markers that already end in
 * `#`), then a possessive/adjacent `owner/repo#N`, bare `#N`, or issue URL immediately BEFORE it.
 * Issue URLs are a first-class issue reference (parsed by `issueRefsIn`/`closingTargets`), so the
 * anchor must recognise them too — otherwise a prompt whose only full-scope acknowledgement is
 * URL-anchored, and which references a second issue (so the sole-issue fallback is unavailable), is
 * wrongly rejected (issue #858 round-5 review). Proximity is what ties the acknowledgement to a
 * specific issue, so a phrase next to `owner/alpha#12` (or its URL) cannot license closing
 * `owner/beta#12` (or a bare `#12`) in the same clause — the repository prefix is preserved, not
 * collapsed to the bare number. */
function anchoredIssueKey(prompt: string, start: number, end: number): string | null {
  const after = prompt.slice(end, end + 96);
  // Lex the candidate reference that immediately FOLLOWS the marker (through at most a few connective
  // words — "of", "the", "issue"), with NO digit-capture group (the single-grammar guard bans a local
  // `#(<digits>`/`/issues/(<digits>` capture), then classify it through the canonical parser
  // (`issueRefKey`). A marker that already ends in `#` is anchored to the bare number that follows.
  if (prompt[end - 1] === "#") {
    const num = after.match(/^[0-9]+/);
    if (num) return issueKey(null, num[0]);
  } else {
    const afterRef = after.match(/^\s*(?:(?:of|the|issue)\s+){0,3}(https?:\/\/[^\s)]+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9]+|#[0-9]+)/i);
    if (afterRef) {
      const key = issueRefKey(afterRef[1]);
      if (key) return key;
    }
  }
  const before = prompt.slice(Math.max(0, start - 96), start);
  // The reference immediately BEFORE the marker (a possessive/adjacent `owner/repo#N`, bare `#N`, or an
  // issue URL), optionally followed by `'s`/`of`. Lexed capture-free, classified via `issueRefKey`.
  const beforeRef = before.match(/(https?:\/\/[^\s)]+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9]+|#[0-9]+)(?:['’]s|s['’]|['’])?\s*(?:of\s+)?$/i);
  if (beforeRef) {
    const key = issueRefKey(beforeRef[1]);
    if (key) return key;
  }
  return null;
}

/** The ONE explanation of the partial-scope-close rule, shared by the delivery-graph validator and
 *  `pr.record-plan` (issue #1951) so the two enforcement points cannot drift. */
export function partialScopeCloseMessage(phrase: string): string {
  return (
    `\`agent.prompt\` closes an issue (matched ${JSON.stringify(phrase)}) but carries no full-scope ` +
    "acknowledgement TIED to that issue — a brief scoped to PART of an issue must not be " +
    "told to close it (issue #858). Anchor the acknowledgement to the SAME issue you close " +
    "(e.g. \"delivers #N's full stated scope\" / \"every acceptance criterion of #N\"); a " +
    "marker for a different issue, or one attributed to siblings, does not count. Otherwise " +
    "reference the issue non-blockingly (`Part of #N` / `Refs #N`) and leave it open. If the matched " +
    "phrase is not about an issue, reword it to name what it closes."
  );
}

/** Issue #1951: the canonical partial-scope-close predicate, exported so `pr.record-plan` enforces the
 *  SAME rule on planner tasks instead of re-implementing it. Returns the matched closing phrase, or null
 *  when the prompt is fine. */
export function partialScopeClosePhrase(prompt: string): string | null {
  if (!ISSUE_REF_PATTERN.test(prompt)) return null;

  // The AUTHORITATIVE closing targets (negation-aware): a directly-negated close (`do not close #12`)
  // is not a target. If every close in the prompt is negated — or there is no closing LANGUAGE at all —
  // there is no ACTIVE close to guard, so the brief is a safe partial-slice brief, not a
  // partial-scope-close (issue #858 round-7 review). `closingTargets` is the SINGLE source of the
  // closing grammar (`CLOSING_TARGET_PATTERN`); there is no separate pre-filter to drift from it
  // (issue #858 round-16 review removed the duplicate `CLOSING_ACTION_PATTERN`).
  const { numbered, phraseOf, pronounPhrase, forbidden } = closingTargets(prompt);
  if (numbered.length === 0 && pronounPhrase === null) return null;

  const distinct = new Set(issueRefsIn(prompt));
  const sole = distinct.size === 1 ? [...distinct][0] : null;

  // Which issues does the brief genuinely acknowledge owning the FULL scope of? Scan each whole-scope
  // phrase occurrence, anchor it to the issue immediately adjacent to it (or the sole issue), and skip
  // any occurrence whose clause attributes the scope to others, NEGATES/disclaims it ("does not deliver
  // the full scope of #12"), or that is immediately qualified DOWN to a part ("the whole issue's parser
  // slice") — each is a non-assertion, not a whole-scope acknowledgement.
  const lower = prompt.toLowerCase();
  const acknowledged = new Set<string>();
  // Clause-delimiter positions, computed ONCE (issue #858 round-11 review): the per-occurrence
  // disqualifiers below each locate the marker's clause, and doing that by scanning back/forward per
  // occurrence makes the whole scan quadratic in prompt length when a marker repeats. Binary-searching
  // the precomputed boundaries keeps it O(n log n).
  const bounds = clauseBoundaries(prompt);
  // Per-clause coordinator/segment precompute, built lazily ONCE per clause and shared across every
  // marker occurrence in that clause (issue #858 round-12 review): without it, a long delimiter-free
  // clause with many markers re-derives each coordinator's compound-predicate status per marker, which is
  // quadratic in clause length.
  const assertionCache = new Map<number, ClauseAssertionData>();
  // Collect every whole-scope marker occurrence across all marker phrases, then process them in
  // ASCENDING position order. The per-clause sweeper (`deliveryAssertionAround`) advances a coordinator
  // pointer and a far/near split monotonically as the marker position advances, so feeding occurrences
  // in ascending order keeps the whole scan LINEAR in clause size (issue #858 round-12 review); feeding
  // them phrase-by-phrase (all of one marker, then the next) would revisit earlier positions and break
  // the monotonic sweep.
  const occurrences: Array<[number, number]> = [];
  for (const marker of FULL_SCOPE_MARKERS) {
    for (let i = lower.indexOf(marker); i >= 0; i = lower.indexOf(marker, i + marker.length)) {
      occurrences.push([i, i + marker.length]);
    }
  }
  occurrences.sort((a, b) => a[0] - b[0]);
  // `SCOPE_NEGATED_AFTER_MARKER_DELIVERY` re-catches a negator that sits AFTER the marker yet still
  // disclaims its scope (`…full scope of #12 AND it is not fully delivered`). It must therefore run
  // against the MARKER-RELATIVE SUFFIX — the text from the marker to the clause end — NOT the whole
  // clause: scanning the text BEFORE the marker matched a negator that PRECEDES it (`The tests must not
  // regress and this slice delivers the full scope of #12` matches `not … delivers`), rejecting a
  // legitimate acknowledgement for a negation that governs an unrelated earlier constraint (issue #858
  // round-13 review). The suffix differs per marker, so memoise the boolean keyed by the marker's own
  // offset `i` — re-running the backtracking regex per marker over a long clause would be O(markers ·
  // clause-length), quadratic on a long delimiter-free clause (issue #858 round-12 review).
  const negatedAfterMarkerByMarker = new Map<number, boolean>();
  // `SCOPE_NEGATED_PREFIX` is an UNANCHORED "contains" test over the marker's BEFORE-MARKER text
  // (`slice(clauseStart, i)`, a negator anywhere before the marker disqualifies it), so it must NOT be
  // capped to the bounded `clauseBeforeMarker` window — that window is sound only for the `$`-anchored
  // `PART_QUALIFIER_BEFORE_MARKER`, and capping the contains test to it silently dropped a negator
  // sitting more than `PREFIX_WINDOW` chars before the marker, failing the guard open (issue #858
  // round-12 adversarial review). The before-marker text is NOT identical across a clause's markers — it
  // GROWS with each marker's offset `i` — so a single boolean keyed by clause start let the first
  // (shortest-prefix) marker decide every later one, crediting a disclaimed trailing marker whose own
  // prefix DOES hold a negator (issue #858 round-14 review). Because the test is monotonic in `i`, cache
  // instead the earliest absolute offset at which a negator completes (one O(clause-length) scan per
  // clause, via `earliestNegatorEnd`); a marker at `i` is negated iff that offset `<= i`.
  const negatedPrefixEndByClause = new Map<number, number>();
  // The four assertion disqualifiers (`SCOPE_ATTRIBUTED_TO_OTHERS`, `SCOPE_ACTIVE_VOICE_OTHERS`,
  // `SCOPE_NEGATED_CORE`, `SCOPE_NEGATED_WITHOUT_DELIVERY`) are "contains" tests over the marker's
  // assertion segment. Occurrences that share a segment START sit in nested segments (same start, growing
  // end — e.g. a delimiter-free clause where every coordinator is a compound predicate), so each such test
  // is MONOTONIC in the segment end: a prefix that matches stays matching as it grows, and a prefix that
  // does NOT match means no shorter prefix in the group matches either. So, per absStart-group, test each
  // regex ONCE against the group's LONGEST segment: if it does not match, no occurrence in the group is
  // disqualified by it; if it does match, only the occurrences at/past the minimal matching end are
  // disqualified (found by a binary search over the group's sorted ends). This collapses the per-marker
  // regex work on a pathological clause from O(markers · segment) to O(segment) per group (issue #858
  // round-12 review).
  const ASSERTION_DISQUALIFIERS: ReadonlyArray<RegExp> = [
    SCOPE_ATTRIBUTED_TO_OTHERS,
    SCOPE_ACTIVE_VOICE_OTHERS,
    SCOPE_NEGATED_CORE,
    SCOPE_NEGATED_WITHOUT_DELIVERY,
  ];

  // First pass: compute each surviving occurrence's assertion segment and group occurrences by segment
  // start (occurrences are already in ascending position order, so each group's ends come out sorted).
  interface Occurrence {
    i: number;
    markerEnd: number;
    absStart: number;
    absEnd: number;
    text: string;
  }
  const groups = new Map<number, Occurrence[]>();
  for (const [i, markerEnd] of occurrences) {
    if (isPartQualified(prompt, markerEnd)) continue;
    if (isExclusionQualified(prompt, markerEnd)) continue;
    const assertion = deliveryAssertionAround(prompt, i, markerEnd, bounds, assertionCache);
    const occ: Occurrence = { i, markerEnd, absStart: assertion.absStart, absEnd: assertion.absEnd, text: assertion.text };
    const g = groups.get(assertion.absStart);
    if (g === undefined) groups.set(assertion.absStart, [occ]);
    else g.push(occ);
  }

  // Per group + per regex, the minimal segment-end that matches (Infinity if the longest segment is
  // clean). Computed once per group against the longest segment, refined by binary search only on a hit.
  const groupMinMatch = new Map<number, number[]>();
  for (const [absStart, group] of groups) {
    const longest = group[group.length - 1]; // ascending ends ⇒ last is longest
    const minMatch = ASSERTION_DISQUALIFIERS.map((re) => {
      if (!re.test(longest.text)) return Number.POSITIVE_INFINITY; // clean for the whole group
      // The regex matches somewhere in the longest segment. Find the minimal group-end that still matches
      // (monotonic ⇒ binary search over the group's sorted absEnd values).
      let lo = 0;
      let hi = group.length - 1; // invariant: group[hi] matches, group[lo-1] (virtual) does not
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (re.test(group[mid].text)) hi = mid;
        else lo = mid + 1;
      }
      return group[lo].absEnd;
    });
    groupMinMatch.set(absStart, minMatch);
  }

  for (const [, group] of groups) {
    const minMatch = groupMinMatch.get(group[0].absStart);
    for (const occ of group) {
      const { i, markerEnd, absEnd } = occ;
      // Disqualified iff ANY assertion disqualifier matches at a segment-end <= this occurrence's end.
      let disqualified = false;
      if (minMatch !== undefined) {
        for (const m of minMatch) {
          if (m <= absEnd) {
            disqualified = true;
            break;
          }
        }
      }
      if (disqualified) continue;
      // …but a negator AFTER the marker that REFERENCES DELIVERY (`…full scope of #12 AND it is not
      // fully delivered`) still disclaims the marker even though the `and`-coordinator splits it into a
      // sibling segment the assertion above never sees — re-catch it against the marker-relative suffix
      // (the text from the marker to the clause end) so the assertion-scoping does not fail open, without
      // matching a negator that PRECEDES the marker (issue #858 round-6 + round-13 adversarial reviews).
      const clauseStart = clauseStartAt(bounds, i);
      let negatedAfterMarker = negatedAfterMarkerByMarker.get(i);
      if (negatedAfterMarker === undefined) {
        negatedAfterMarker = SCOPE_NEGATED_AFTER_MARKER_DELIVERY.test(prompt.slice(i, clauseEndAt(bounds, i, prompt.length)));
        negatedAfterMarkerByMarker.set(i, negatedAfterMarker);
      }
      if (negatedAfterMarker) continue;
      // `SCOPE_NEGATED_PREFIX` is an unanchored "contains" test, so it must run against the WHOLE
      // before-marker text — not the bounded window, which would drop a negator sitting more than
      // `PREFIX_WINDOW` chars before the marker (issue #858 round-12 adversarial review). The earliest
      // negator offset is cached per clause and compared with THIS marker's own `i` (issue #858 round-14
      // review): a clause-wide boolean let the first marker's clean prefix credit a later disclaimed one.
      // Only the genuinely `$`-anchored `PART_QUALIFIER_BEFORE_MARKER` may use the window.
      let negatedPrefixEnd = negatedPrefixEndByClause.get(clauseStart);
      if (negatedPrefixEnd === undefined) {
        negatedPrefixEnd = earliestNegatorEnd(prompt, clauseStart, clauseEndAt(bounds, i, prompt.length));
        negatedPrefixEndByClause.set(clauseStart, negatedPrefixEnd);
      }
      if (negatedPrefixEnd <= i) continue;
      if (PART_QUALIFIER_BEFORE_MARKER.test(clauseBeforeMarker(prompt, i, bounds))) continue;
      const anchored = anchoredIssueKey(prompt, i, markerEnd);
      if (anchored !== null) acknowledged.add(anchored);
      else if (sole !== null) acknowledged.add(sole);
    }
  }

  for (const n of numbered) {
    if (!acknowledged.has(n)) return phraseOf.get(n) ?? n;
  }
  // A pronoun close can't name its issue, so every referenced issue must be acknowledged for the close
  // to be licensed, except one the prompt forbids closing.
  if (pronounPhrase !== null) {
    for (const n of distinct) {
      if (!forbidden.has(n) && !acknowledged.has(n)) return pronounPhrase;
    }
  }
  return null;
}

/** The graph's optional top-level `name` must match openapi's `DeliveryGraph.name` `maxLength: 255`.
 * Re-enforced here INDEPENDENTLY of the OpenAPI shape gate because later steps trust it: the compiler
 * feeds `graph.name` straight into `escapeXml(processName)` / `escapeMermaid`, so a NON-STRING name
 * (`.replace` is not a function) THROWS out of the compiler — a bypassed shape gate (a direct delegate
 * call, or a JSON-string body like the library import door's `graphJson`, where the OpenAPI schema
 * never touches the parsed value) would otherwise surface as an unhandled fault mapped to a 400 with
 * NO path-qualified `errors`, and an over-long name would be persisted despite violating the contract.
 * Validating it here turns both into a clean, path-qualified `invalid-graph-name` failure. Length is
 * counted by Unicode CODE POINT (`[...name].length`), matching openapi/JSON-Schema `maxLength`
 * semantics — NOT JS `String.length`, which counts UTF-16 code units and would reject an in-contract
 * name of ≤255 astral characters (e.g. emoji) as over-long. */
const GRAPH_NAME_MAX_LENGTH = 255;

/** Whole-graph fan-out caps mirroring openapi's `DeliveryGraph` array bounds (`nodes.maxItems: 256`,
 * `edges.maxItems: 1024`) and `DeliveryNodeCommon.emits.maxItems: 32`. Re-enforced here INDEPENDENTLY
 * of the OpenAPI shape gate because a bypassed gate (a direct delegate call, or a JSON-string body
 * like the library import/save doors' `graphJson`, where the schema never touches the parsed value)
 * would otherwise let an oversized-but-compilable graph reach the layout/compiler and be persisted —
 * both violating the declared contract and exposing the import path to avoidable CPU/memory growth. */
export const GRAPH_MAX_NODES = 256;
export const GRAPH_MAX_EDGES = 1024;
const NODE_MAX_EMITS = 32;

/** The per-kind config key a node of the given kind must carry (`agent` → `agent`, etc.). */
const CONFIG_KEY: Record<DeliveryNodeKind, string> = {
  agent: "agent",
  wait: "wait",
  human: "human",
  connector: "connector",
};

/** The REQUIRED non-empty-string fields inside each kind's per-kind config object, mirroring the
 * `required` lists in openapi (`DeliveryNodeAgent.agent.jobType`, the `ReadinessProbe.kind`/`target`
 * a `wait` reuses, `DeliveryNodeConnector.connector.target`). Re-enforced here INDEPENDENTLY of the
 * OpenAPI shape gate so that, when that gate is bypassed (a direct delegate call, a test, a future
 * internal use), a config object present-but-missing its required fields (e.g. `{ kind:"agent",
 * agent:{} }`) is rejected with an actionable error rather than passing semantic validation and
 * crashing a downstream compiler/runner that assumes those fields exist. `human` has no required
 * config field (its config is optional). Kept as the single source of truth so this list and openapi
 * agree. NOTE: field PRESENCE + non-emptiness is enforced here, not the `ReadinessProbe.kind` enum —
 * that enum evolves per slice (S2 adds `pr`), so enumerating it here would drift; the enum stays
 * owned by the shape gate / `app/readiness.ts`. */
const REQUIRED_CONFIG_FIELDS: Record<DeliveryNodeKind, readonly string[]> = {
  agent: ["jobType"],
  wait: ["kind", "target"],
  human: [],
  connector: ["target"],
};

/** Resolve an edge `from` endpoint against the known node set. A node id MAY itself contain dots (the
 * openapi id pattern allows them) while a fact name (an identifier) cannot, so resolution is
 * disambiguated by the node set rather than by naive splitting: (1) if the WHOLE string is a node id
 * it is a bare completion-fact reference (`nodeId`, no fact); (2) else split at the LAST dot and, if
 * the prefix is a node id, it is a qualified `<nodeId>.<fact>` reference; (3) else it is dangling —
 * return the whole string as the (unresolvable) node id so the caller reports it against `from`.
 * When BOTH interpretations resolve — the whole string is a node id AND its last-dot prefix is a
 * node that emits the suffix as a fact — the reference is genuinely ambiguous; surface it via
 * `ambiguousWith` so the caller rejects it (`bad-from`) rather than silently choosing the whole-node
 * reading and producing an unintended DAG. */
function resolveFrom(
  from: string,
  nodeFacts: ReadonlyMap<string, ReadonlySet<string>>,
): { nodeId: string; fact?: string; ambiguousWith?: { nodeId: string; fact: string } } {
  const dot = from.lastIndexOf(".");
  const split =
    dot > 0 && dot < from.length - 1 ? { prefix: from.slice(0, dot), suffix: from.slice(dot + 1) } : undefined;
  if (nodeFacts.has(from)) {
    if (split !== undefined && nodeFacts.get(split.prefix)?.has(split.suffix)) {
      return { nodeId: from, ambiguousWith: { nodeId: split.prefix, fact: split.suffix } };
    }
    return { nodeId: from };
  }
  if (split !== undefined && nodeFacts.has(split.prefix)) return { nodeId: split.prefix, fact: split.suffix };
  return { nodeId: from };
}

/**
 * Pure, side-effect-free SEMANTIC validation of a delivery graph (ADR 0005 slice S0). Accepts the
 * graph as `unknown` because it arrives from an untyped request body — every field is read
 * defensively, so a malformed input maps to a clean {@link DeliveryGraphError} (never an uncaught
 * TypeError). Returns every error found (empty array ⇒ the graph is semantically valid), each
 * path-qualified — one entry per offending node/edge/fact, except cycle detection, which reports at
 * most ONE cycle per call to keep the output actionable (fix it and re-validate to surface the next).
 * Run this BEFORE any compile/deploy so a cycle, dangling edge, unknown kind, or unresolvable fact
 * reference is rejected with nothing started.
 */
export function validateDeliveryGraph(graph: unknown): DeliveryGraphError[] {
  const errors: DeliveryGraphError[] = [];

  if (!isRecord(graph) || !Array.isArray(graph.nodes)) {
    return [
      {
        path: "nodes",
        message: "delivery graph must be an object with a `nodes` array",
        code: "empty-graph",
      },
    ];
  }
  const nodes = graph.nodes;
  if (nodes.length === 0) {
    errors.push({
      path: "nodes",
      message: "delivery graph is empty — declare at least one node",
      code: "empty-graph",
    });
  } else if (nodes.length > GRAPH_MAX_NODES) {
    // Short-circuit on the cap BEFORE the per-node walk. Raw `graphJson` (the import/save doors)
    // bypasses openapi's `nodes.maxItems: 256`, so an arbitrarily large array would otherwise still
    // drive the full `nodes.forEach` — building the id→facts/types maps for every supplied node —
    // before returning the same 400. Rejecting on the cap ALONE keeps the advertised resource limit
    // effective (bounded validation work on an oversized untrusted import), rather than merely
    // reporting it after doing the unbounded walk.
    return [
      {
        path: "nodes",
        message: `delivery graph has too many nodes (${nodes.length}) — the limit is ${GRAPH_MAX_NODES}`,
        code: "too-many-nodes",
      },
    ];
  }

  // Top-level `name` (optional): mirror openapi's `DeliveryGraph.name` `maxLength: 255`, INDEPENDENTLY
  // of the shape gate — a non-string name would otherwise throw out of the compiler's `escapeXml`, and
  // an over-long one would be persisted despite violating the contract (see GRAPH_NAME_MAX_LENGTH).
  if (graph.name !== undefined) {
    if (typeof graph.name !== "string") {
      errors.push({
        path: "name",
        message: "delivery graph `name` must be a string",
        code: "invalid-graph-name",
      });
    } else if ([...graph.name].length > GRAPH_NAME_MAX_LENGTH) {
      errors.push({
        path: "name",
        message: `delivery graph \`name\` must be \u2264 ${GRAPH_NAME_MAX_LENGTH} characters`,
        code: "invalid-graph-name",
      });
    }
  }

  // Pass 1: node ids + kinds + per-kind config + declared facts. Build the id → declared-facts map
  // used to resolve edge `from` references in pass 2, plus the id → (fact → declared type) map guard
  // validation (pass 3) reads to enforce that a `when` references a SCALAR fact.
  const nodeFacts = new Map<string, Set<string>>();
  const nodeFactTypes = new Map<string, Map<string, DeliveryFactType>>();
  // #548 PR late-binding: the converge-connector / pr-wait nodes whose target PR must resolve to a
  // literal `owner/repo#N` OR a threaded upstream `pr` fact. Collected in pass 1, validated in pass 4
  // once the incoming fact edges are known — so an author who references a `pr` fact that isn't
  // actually threaded (or isn't `pr`-typed) is rejected at COMPILE, not left to fail closed at runtime.
  // #1031: `merge: true` agent nodes (id → node path) and the `wait[pr, merged]` gates. An edge OUT of a
  // merge node releases its consumer when the agent's job completes (the PR is OPENED and enrolled), NOT
  // when it lands — so pass 5 requires every such edge to target an explicit merged-PR gate, making
  // "B starts after A has landed" the only expressible ordering.
  const mergeAgentNodes = new Set<string>();
  // #1031: merged-PR gate id -> the trimmed `wait.target` it polls (pass 5 correlates it to the producer).
  const mergedPrWaitNodes = new Map<string, string>();
  const prBindConsumers: {
    path: string;
    field: "connector.payload.pr" | "wait.target";
    id: string;
    // What the reference must name: a PR (converge/wait[pr]) or an ISSUE (wait[issue], #997).
    expect: "pr" | "issue";
    // The authored PR ref: the connector's `payload.pr` or the wait's `target`. `undefined` when
    // absent (a connector may omit it and auto-bind the single incoming `pr` fact; a wait's `target`
    // is a required field reported missing elsewhere).
    authored: string | undefined;
  }[] = [];
  nodes.forEach((rawNode, i) => {
    const path = `nodes[${i}]`;
    if (!isRecord(rawNode)) {
      errors.push({ path, message: "each node must be an object", code: "missing-config" });
      return;
    }
    const id = rawNode.id;
    if (typeof id !== "string" || id.length === 0) {
      errors.push({ path: `${path}.id`, message: "node is missing a string `id`", code: "missing-id" });
    } else {
      if (id.length > NODE_ID_MAX_LENGTH || !NODE_ID_PATTERN.test(id)) {
        // Mirror openapi's `DeliveryNodeCommon.id` pattern/length so an invalid id can't slip past a
        // bypassed shape gate and break id-based compilation/rendering in a later slice.
        errors.push({
          path: `${path}.id`,
          message:
            `node id "${id}" must be a bare identifier (\`^[A-Za-z_][A-Za-z0-9_.-]*$\`, ` +
            `\u2264 ${NODE_ID_MAX_LENGTH} chars) so downstream id-based compilation stays safe`,
          code: "invalid-id",
        });
      }
      if (nodeFacts.has(id)) {
        errors.push({
          path: `${path}.id`,
          message: `duplicate node id "${id}" — every node id must be unique in the graph`,
          code: "duplicate-id",
        });
      }
    }

    const kind = rawNode.kind;
    if (!isDeliveryNodeKind(kind)) {
      errors.push({
        path: `${path}.kind`,
        message:
          `unknown node kind ${JSON.stringify(kind)} — must be one of ` +
          `${DELIVERY_NODE_KINDS.join(", ")} (the closed vocabulary is the trust boundary)`,
        code: "unknown-kind",
      });
    } else if (kind !== "human") {
      // Every kind but `human` REQUIRES its per-kind config object.
      const configKey = CONFIG_KEY[kind];
      const config = rawNode[configKey];
      if (!isRecord(config)) {
        errors.push({
          path: `${path}.${configKey}`,
          message: `${kind} node is missing its required \`${configKey}\` config`,
          code: "missing-config",
        });
      } else {
        // The config object is present — re-enforce the fields openapi marks REQUIRED (a bypassed
        // shape gate could otherwise let `{ kind:"agent", agent:{} }` through and crash a downstream
        // compiler/runner that trusts those fields exist).
        for (const field of REQUIRED_CONFIG_FIELDS[kind]) {
          const value = config[field];
          if (typeof value !== "string" || value.length === 0) {
            errors.push({
              path: `${path}.${configKey}.${field}`,
              message: `${kind} node's \`${configKey}.${field}\` is required and must be a non-empty string`,
              code: "missing-required-field",
            });
          }
        }
        // A `wait` node's `onTimeout: fail` cannot be honored yet: the compiler would emit a terminate
        // end on the not-ready-at-boundary path, but the engine treats terminate-end events as
        // parsed-not-executed (nanobpm/nano-bpm bpmn.rs), so `fail` would silently degrade to a plain
        // end — the "declared knob silently ignored" defect class. Reject it loudly (path-qualified)
        // until engine parity lands (Magikcraft/nano-bpm#978), rather than mis-compile it. `escalate`
        // (default) and `continue` ARE honored.
        if (kind === "wait" && typeof config.onTimeout === "string" && config.onTimeout.trim() === "fail") {
          errors.push({
            path: `${path}.${configKey}.onTimeout`,
            message:
              "`onTimeout: fail` on a `wait` node is not yet supported (blocked on engine terminate-end " +
              "execution, Magikcraft/nano-bpm#978); use `escalate` (default) or `continue`",
            code: "unsupported-on-timeout",
          });
        }
        // A `wait` node's `poll.backoff` names a policy `parseProbe`→`parsePoll` validates against the
        // closed `BACKOFFS` enum at DISPATCH: an unrecognised value (`"linear"`) THROWS there. But the
        // compiler's display/digest path calls `normalizePoll` on the RAW graph, which silently maps every
        // unrecognised backoff to `exponential` (the default). With the doc suppressing a default backoff
        // and `digestInvisibleRawValues` only fingerprinting XML-strip differences (`"linear"` is XML-
        // clean), a `backoff:"linear"` graph shares the omitted/default-poll graph's semantic digest+run
        // key — so keyless dispatch can short-circuit the malformed proposal onto a valid running instance
        // and mark it DISPATCHED instead of rejecting it. Enforce the SAME `isBackoff` contract here at the
        // semantic boundary — trimming first, exactly like `parsePoll` (`str(raw.backoff).trim()`), so a
        // padded-but-valid `" fixed "` the runtime accepts is not false-rejected — so a malformed backoff
        // fails loudly at the preview/stage door BEFORE defaulting can mask it (issue #778 review — thread
        // readiness.ts:432, same class as the `credentialEnv` semantic-boundary checks below).
        if (kind === "wait" && isRecord(config.poll) && config.poll.backoff !== undefined && config.poll.backoff !== null) {
          const backoff = typeof config.poll.backoff === "string" ? config.poll.backoff.trim() : String(config.poll.backoff).trim();
          if (backoff !== "" && !isBackoff(backoff)) {
            errors.push({
              path: `${path}.${configKey}.poll.backoff`,
              message:
                `\`wait.poll.backoff\` must be one of ${BACKOFFS.join(", ")} (got ${JSON.stringify(config.poll.backoff)}); ` +
                "`parsePoll` rejects an unrecognised backoff at dispatch while the compiler would silently default " +
                "it — colliding the malformed graph's digest with a valid default-poll graph — so reject it here " +
                "at the semantic boundary rather than letting a malformed proposal stage and be marked dispatched",
              code: "invalid-backoff",
            });
          }
        }
        // A wait probe's `credentialEnv` names a DECLARED env-contract KEY (the secret is read from the
        // ambient env at execution time, never carried here) — but `parseProbe` only enforces that
        // `isEnvKey` contract LATER, at dispatch. The compiler surfaces the `credentialEnv` value verbatim
        // into the probe's `<bpmn:documentation>`, so a text-ingress graph could stage
        // `credentialEnv: "an-actual-secret"` and expose it in the compiled BPMN the preview door returns
        // BEFORE dispatch rejects it. Enforce the SAME `isEnvKey` contract here at the semantic boundary so
        // a non-key value can never reach the compiler (issue #778 review — thread
        // deliveryGraphCompiler.ts:1249). `parseProbe` ALSO rejects a `credentialEnv` on any non-`http`
        // probe kind (the credential selects an HTTP Authorization header — no other kind reads it), but
        // only LATER, at dispatch: a shape-valid `command`/`npm`/`github-check`/`capability` graph
        // carrying a well-formed `credentialEnv` key stages successfully and then THROWS during dispatch
        // instead of returning a compile-time validation error. Enforce the SAME `http`-only contract here
        // at the semantic boundary so the mismatch surfaces as a 400 from the preview/stage door rather
        // than a dispatch-time incident (issue #778 review — thread deliveryGraph.ts:474).
        // A PRESENT `credentialEnv` that is neither null/undefined nor a string can never name an
        // env-contract key: `parseProbe` coerces + rejects it at DISPATCH, so a shape-valid graph carrying
        // e.g. `credentialEnv: 123` stages successfully and only fails later with an unlaunchable proposal.
        // Reject a non-string here at the semantic boundary so the mismatch surfaces as a 400 from the
        // preview/stage door (issue #778 review — suppressed advisory deliveryGraph.ts:473).
        if (kind === "wait" && config.credentialEnv !== undefined && config.credentialEnv !== null && typeof config.credentialEnv !== "string") {
          errors.push({
            path: `${path}.${configKey}.credentialEnv`,
            message:
              "`wait.credentialEnv` must be a STRING naming a declared env-contract key; a non-string value " +
              "can never resolve to a key and `parseProbe` rejects it at dispatch, so reject it here rather " +
              "than let a shape-invalid graph stage and then throw during dispatch",
            code: "invalid-credential-env",
          });
        }
        if (kind === "wait" && typeof config.credentialEnv === "string" && config.credentialEnv.trim().length > 0) {
          // Compare the TRIMMED value: `parseProbe` normalises `credentialEnv` with `.trim()` before its
          // own `isEnvKey`/kind checks (readiness.ts:287), so validating the raw value here would
          // false-reject a padded-but-valid `" GITHUB_TOKEN "` the runtime accepts — keep validation and
          // execution in agreement (issue #778 review — suppressed advisory deliveryGraph.ts:466).
          const credentialEnv = config.credentialEnv.trim();
          if (!isEnvKey(credentialEnv)) {
            errors.push({
              path: `${path}.${configKey}.credentialEnv`,
              message:
                "`wait.credentialEnv` must name a DECLARED env-contract key (never a secret value — the " +
                "credential is read from the ambient env at execution time); an undeclared key is rejected " +
                "so a secret can never be smuggled into the compiled BPMN the preview door returns",
              code: "invalid-credential-env",
            });
          } else if (typeof config.kind === "string" && config.kind.trim() !== "http") {
            errors.push({
              path: `${path}.${configKey}.credentialEnv`,
              message:
                `\`credentialEnv\` is only supported for the \`http\` wait kind (probe kind is ` +
                `${JSON.stringify(config.kind)}); \`parseProbe\` rejects this combination at dispatch, so ` +
                "reject it here at the semantic boundary rather than letting a shape-valid graph stage and " +
                "then throw during dispatch",
              code: "invalid-credential-env",
            });
          }
        }
        // S5 (ADR 0006 §3): converge/merge are first-class, edge-gated CELL POLICY, not raw nodes.
        // A raw converge/merge agent job (`senior:converge`, `senior:merge`, or a bare `converge`/
        // `merge` verb) is retired as user-facing vocabulary — reject it at compile so "a raw converge
        // node is not expressible" (issue #592). The author expresses convergence/landing via the
        // cell's `converge?`/`merge?` policy instead. `senior:trial-merge` (the merge-cell's internal
        // trial body) and every other verb are unaffected (exact-verb match).
        if (kind === "agent" && typeof config.jobType === "string" && isRawConvergeMergeJobType(config.jobType)) {
          errors.push({
            path: `${path}.${configKey}.jobType`,
            message:
              `raw converge/merge agent job "${config.jobType}" is not expressible — converge and merge ` +
              "are first-class cell policy (set `agent.converge`/`agent.merge`), not a raw agent node " +
              "(ADR 0006 §3 / S5)",
            code: "raw-converge-node",
          });
        }
        // `agent.jobType` is baked VERBATIM into the executable `<zeebe:taskDefinition type=…>` attribute
        // (and mirrored into `resolved.calledElement`), so — unlike a display string — the compiler must
        // NOT let its attribute sanitiser silently strip an XML-1.0-invalid character out of it, NOR may
        // it carry a whitespace character that XML attribute-value normalization folds to a space at
        // deploy time: either would deploy a worker type differing from the authored job type (e.g.
        // `senior:\u0001feature` → `senior:feature`, or `senior:\nfeature` → `senior: feature`), silently
        // routing the cell to the wrong worker. Reject it here rather than rewrite/normalize an executable
        // value (issue #778 review — same rationale as `guard-invalid-equals`).
        if (
          kind === "agent" &&
          typeof config.jobType === "string" &&
          (hasXmlInvalidChars(config.jobType) || hasAttrNormalizedWhitespace(config.jobType))
        ) {
          errors.push({
            path: `${path}.${configKey}.jobType`,
            message:
              `\`agent.jobType\` ${JSON.stringify(redactString(stripXmlInvalidChars(config.jobType)))} contains a character that would be silently ` +
              "rewritten when emitted as the executable `<zeebe:taskDefinition type=…>` attribute — an " +
              "XML-1.0-invalid character (control characters, U+FFFE/U+FFFF, or an unpaired surrogate) that " +
              "the sanitiser strips, or attribute whitespace (tab, LF, CR) that XML attribute-value " +
              "normalization folds to a space — so it must be rejected rather than silently rewritten into " +
              "a different (wrong) worker type",
            code: "invalid-job-type",
          });
        }
        // A URL-shaped `agent.jobType` (`//user:pass@host`, `https://…`) is baked VERBATIM into the
        // executable `<zeebe:taskDefinition type=…>` for worker routing, so — unlike a display string — it
        // CANNOT be redacted in place (that would change the routing target). The compiler's display path
        // redacts a URL-shaped jobType wherever it surfaces to an operator, but the raw executable value
        // still lands in the compiled BPMN returned by the preview door, defeating that guarantee, and a
        // URL is never a legitimate Zeebe routing key anyway. Reject it at the semantic boundary (the same
        // "reject rather than rewrite an executable value" rule as `invalid-job-type` above) so a
        // credential-bearing job type can never reach the compiler (issue #778 review — thread
        // deliveryGraphCompiler.ts:1606). The message shows the REDACTED form so the 400 never echoes a
        // credential.
        if (kind === "agent" && typeof config.jobType === "string" && isUrlShaped(config.jobType)) {
          errors.push({
            path: `${path}.${configKey}.jobType`,
            message:
              `\`agent.jobType\` ${JSON.stringify(redactConnectorValue(config.jobType))} is URL-shaped — a URL is ` +
              "never a valid worker-routing job type and, since the executable `<zeebe:taskDefinition type=…>` " +
              "must carry it verbatim, a credential embedded in it would leak into the compiled BPMN. Use a " +
              "plain job-type token (e.g. `senior:feature`) and carry any endpoint/credential as a runtime " +
              "job variable instead",
            code: "url-shaped-job-type",
          });
        }
        // The url-shaped check above is ANCHORED (a job type that STARTS with a URL). A credential-bearing
        // URL can also be EMBEDDED after an otherwise plausible token (`senior:feature //user:pass@host`),
        // separated by a plain space — which `hasAttrNormalizedWhitespace` (TAB/LF/CR only) and the anchored
        // `isUrlShaped` both miss — so the `//user:pass@host` substring still lands verbatim in the
        // executable `<zeebe:taskDefinition type=…>`. Reject ANY embedded `//…@` credential token (a
        // routing key never contains one) at the same trust boundary via {@link hasEmbeddedCredential} — the
        // SAME whitespace-tolerant `//…@` span the display redactor strips, so a userinfo carrying a literal
        // space (`//user:secret pass@host`) can neither slip past this reject nor escape the display redact
        // (issue #778 review — thread deliveryGraph.ts:550/570). Message redacted.
        if (kind === "agent" && typeof config.jobType === "string" && hasEmbeddedCredential(config.jobType)) {
          errors.push({
            path: `${path}.${configKey}.jobType`,
            message:
              `\`agent.jobType\` ${JSON.stringify(redactString(stripXmlInvalidChars(config.jobType)))} embeds a ` +
              "credential-bearing URL userinfo token (`//<userinfo>@host` — the userinfo need not contain a " +
              "colon; a passwordless `//token@host` bearer token counts) that a plain worker-routing job type " +
              "never contains and that would land verbatim in the executable `<zeebe:taskDefinition type=…>`, " +
              "leaking the credential into the compiled BPMN. Use a plain job-type token and carry any " +
              "endpoint/credential as a runtime job variable instead",
            code: "credential-in-job-type",
          });
        }
        // The two checks above catch a WHOLE-value URL (anchored `isUrlShaped`) and a `//<userinfo>@`
        // credential token, but a userinfo-LESS embedded absolute URL slips both: `senior:feature
        // https://host/path?token=secret` starts with a plausible token (so the anchored check misses it)
        // and has no `//…@` (so `hasEmbeddedCredential` misses it), yet its `?token=secret` query rides an
        // explicit-scheme URL and, since the executable `<zeebe:taskDefinition type=…>` carries `jobType`
        // VERBATIM, persists in the compiled BPMN even though `nodeDisplay` redacts the operator-visible
        // descriptor. Reject ANY embedded absolute-URL token (a routing key never contains one) at this
        // same trust boundary via {@link hasEmbeddedUrl} — the SAME `scheme://…` span the display redactor
        // ({@link redactEmbeddedUrl}) strips (issue #778 review — thread deliveryGraph.ts:602). Message
        // redacted.
        if (kind === "agent" && typeof config.jobType === "string" && hasEmbeddedUrl(config.jobType)) {
          errors.push({
            path: `${path}.${configKey}.jobType`,
            message:
              `\`agent.jobType\` ${JSON.stringify(redactConnectorValue(config.jobType))} embeds an absolute URL ` +
              "(`scheme://…`) whose `?query`/`#fragment` can hide a credential token that a plain " +
              "worker-routing job type never contains and that, since the executable " +
              "`<zeebe:taskDefinition type=…>` carries the job type verbatim, would land in the compiled BPMN. " +
              "Use a plain job-type token (e.g. `senior:feature`) and carry any endpoint/credential as a " +
              "runtime job variable instead",
            code: "embedded-url-in-job-type",
          });
        }
        // The three checks above catch a whole-value URL (anchored `isUrlShaped`), a `//<userinfo>@`
        // credential token, and an explicit-scheme `scheme://…` token — but a userinfo-LESS,
        // schemeless embedded scheme-relative URL slips all three: `senior:feature //host?token=secret`
        // starts with a plausible token (anchored `isUrlShaped` misses it), has no `//…@`
        // (`hasEmbeddedCredential` misses it), and no explicit `scheme:` before the `//`
        // (`hasEmbeddedUrl` misses it), yet its `?token=secret` query rides a `//host` authority and,
        // since the executable `<zeebe:taskDefinition type=…>` carries the job type VERBATIM, persists in
        // the compiled BPMN. A worker-routing job type has no legitimate need for `//` at all, so reject
        // ANY embedded scheme-relative `//` authority token via {@link hasSchemeRelativeAuthority} — the
        // residual gap the three checks above leave (issue #778 review — thread deliveryGraph.ts:633).
        // Message redacted via `redactString` (strips `//…@` userinfo AND `?query`/`#fragment`) so the
        // 400 never echoes a credential — `redactConnectorValue` also now redacts this token, but a
        // schemeless `//host` bare authority would still surface here, so use the total `redactString`.
        // Gated behind the three checks above (each of which already REJECTS its shape with a tailored
        // code) so a value they catch is not double-reported — this fires ONLY for the residual
        // userinfo-less, schemeless embedded scheme-relative URL they all miss.
        if (
          kind === "agent" &&
          typeof config.jobType === "string" &&
          !isUrlShaped(config.jobType) &&
          !hasEmbeddedCredential(config.jobType) &&
          !hasEmbeddedUrl(config.jobType) &&
          hasSchemeRelativeAuthority(config.jobType)
        ) {
          errors.push({
            path: `${path}.${configKey}.jobType`,
            message:
              `\`agent.jobType\` ${JSON.stringify(redactString(stripXmlInvalidChars(config.jobType)))} embeds a scheme-relative ` +
              "URL authority (`//…`) — a routing key never contains `//`, and its `?query`/`#fragment` can hide a credential " +
              "token that, since the executable `<zeebe:taskDefinition type=…>` carries the job type verbatim, would land in the " +
              "compiled BPMN. Use a plain job-type token (e.g. `senior:feature`) and carry any endpoint/credential as a runtime " +
              "job variable instead",
            code: "scheme-relative-url-in-job-type",
          });
        }
        // S5 trust boundary: `validateDeliveryGraph` is the gate before `dispatchDeliveryGraphRun`
        // narrows `graph: unknown` with `as DeliveryGraph`, so a graph that bypassed OpenAPI validation
        // must not smuggle a non-boolean `converge`/`merge` past the policy checks below (which compare
        // `=== true`). A truthy `"true"`/`1` would otherwise silently evade merge-requires-converge and
        // the S5 cell policy. Reject any present-but-non-boolean value path-qualified.
        if (kind === "agent") {
          for (const flag of NODE_COMPLETION_POLICIES) {
            const value = config[flag];
            if (value !== undefined && typeof value !== "boolean") {
              errors.push({
                path: `${path}.${configKey}.${flag}`,
                message:
                  `\`agent.${flag}\`, when present, must be a boolean — got ${JSON.stringify(value)} ` +
                  "(the S5 cell policy is edge-gated on strict `true`/`false`, not a truthy value)",
                code: "converge-merge-type",
              });
            }
          }
        }
        // S5 edge-gate: `merge` presupposes `converge`. Landing a PR you have not driven to green is
        // incoherent (the two are separable phases, but merge REQUIRES converge). Reject `merge: true`
        // without `converge: true` so the enforced policy can't express "land without converging".
        if (kind === "agent" && config.merge === true && config.converge !== true) {
          errors.push({
            path: `${path}.${configKey}.merge`,
            message:
              "`agent.merge` requires `agent.converge` — a PR cannot be landed before it is driven to " +
              "green (ADR 0006 §3 two separable-but-ordered phases / S5)",
            code: "merge-requires-converge",
          });
        }
        // Issue #553: `agent.land: "none"` is the explicit opt-out completion policy (the PR is
        // intentionally left for a human). A present value must be in the closed set, and it is
        // mutually exclusive with `converge`/`merge` — "leave it for a human" and "drive it" contradict.
        if (kind === "agent" && config.land !== undefined) {
          if (!isNodeLandValue(config.land)) {
            errors.push({
              path: `${path}.${configKey}.land`,
              message:
                `\`agent.land\`, when present, must be one of ${NODE_LAND_VALUES.map((v) => JSON.stringify(v)).join(", ")} — ` +
                `got ${JSON.stringify(config.land)} (issue #553)`,
              code: "land-policy-type",
            });
          } else if (config.converge === true || config.merge === true) {
            errors.push({
              path: `${path}.${configKey}.land`,
              message:
                "`agent.land: \"none\"` (leave the PR for a human) is mutually exclusive with `agent.converge`/" +
                "`agent.merge` (drive the PR) — declare exactly one completion policy (issue #553)",
              code: "land-policy-conflict",
            });
          }
        }
        // #739: an `agent` node may declare its OWN `repository` (`owner/repo`) + `baseBranch`, so a
        // cross-repo graph provisions each cell's isolation envelope from that node's own repo (no
        // uniform run-level repo, no `repoless`). Both are OPTIONAL (absent → the run-level fallback),
        // but a PRESENT value must pass the SAME allowlists the dispatch door / `repoEnvelopeVars` apply
        // — a plain `owner/repo` (no `.git`, no host/query chars) and a plausible git branch name — so a
        // graph that bypassed OpenAPI shape validation cannot smuggle a malformed clone URL / ref past
        // this gate into the per-node envelope. Rejected path-qualified rather than silently dropped.
        if (kind === "agent" && config.repository !== undefined && !isResolvableRepo(config.repository)) {
          errors.push({
            path: `${path}.${configKey}.repository`,
            message:
              "`agent.repository`, when present, must be an `owner/repo` reference (no trailing `.git`, no " +
              `host/query characters) — got ${JSON.stringify(config.repository)} (#739)`,
            code: "invalid-node-repository",
          });
        }
        if (kind === "agent" && config.baseBranch !== undefined && (typeof config.baseBranch !== "string" || !isPlausibleBranchName(config.baseBranch))) {
          errors.push({
            path: `${path}.${configKey}.baseBranch`,
            message:
              "`agent.baseBranch`, when present, must be a plausible git branch name (no whitespace, shell " +
              `metacharacters, leading \`-\`, \`..\`/\`//\`, etc.) — got ${JSON.stringify(config.baseBranch)} (#739)`,
            code: "invalid-node-base-branch",
          });
        }
        // Issue #858: the deterministic compile/lint-time guard for the partial-scope-close defect
        // class. An `agent` node's `prompt` is planner/authored free text; when it pairs a GitHub
        // closing keyword (`Closes/Fixes/Resolves #N`) with NO explicit full-scope acknowledgement
        // marker, it is the field-case defect (a brief scoped to PART of an issue told to close it).
        // Reject it path-qualified so the planner must either scope the brief to the issue's FULL
        // stated scope (and say so) or reference the issue non-blockingly (`Part of #N` / `Refs #N`).
        const closePhrase = kind === "agent" && typeof config.prompt === "string" ? partialScopeClosePhrase(config.prompt) : null;
        if (closePhrase !== null) {
          errors.push({
            path: `${path}.${configKey}.prompt`,
            message: partialScopeCloseMessage(closePhrase),
            code: "partial-scope-close",
          });
        }
        // #548: register a converge-connector / pr-wait as a PR-binding consumer (pass 4 validates the
        // binding once edges are resolved). Only when the id is usable so pass 4 can key by node id.
        if (typeof id === "string" && id.length > 0) {
          if (kind === "agent" && config.merge === true) mergeAgentNodes.add(id);
          if (kind === "wait" && isMergedPrWait(config)) {
            mergedPrWaitNodes.set(id, typeof config.target === "string" ? config.target.trim() : "");
          }
          if (kind === "connector" && typeof config.target === "string" && isConvergeTarget(config.target.trim())) {
            const payload = isRecord(config.payload) ? config.payload : undefined;
            prBindConsumers.push({
              path,
              field: "connector.payload.pr",
              id,
              expect: "pr",
              authored: payload !== undefined && typeof payload.pr === "string" ? payload.pr : undefined,
            });
          } else if (kind === "wait" && typeof config.kind === "string" && (config.kind.trim() === "pr" || config.kind.trim() === "issue")) {
            // Trim exactly as `parseProbe` does (#1033 review): a padded `" pr "` runs as a `pr` probe,
            // so it must be validated as a PR-binding consumer too.
            prBindConsumers.push({
              path,
              field: "wait.target",
              id,
              expect: config.kind.trim() === "issue" ? "issue" : "pr",
              authored: typeof config.target === "string" ? config.target : undefined,
            });
          }
        }
      }
    } else if (rawNode.human !== undefined && !isRecord(rawNode.human)) {
      // `human` config is OPTIONAL (formKey/prompt both resolve to a generic fallback in S3), but
      // when PRESENT it must be a plain object so later slices can safely read `human.formKey` /
      // `human.prompt` — a string/array/null `human` would crash them downstream.
      errors.push({
        path: `${path}.human`,
        message: "`human` config, when present, must be an object",
        code: "missing-config",
      });
    } else if (
      isRecord(rawNode.human) &&
      rawNode.human.formKey !== undefined &&
      typeof rawNode.human.formKey !== "string"
    ) {
      // A PRESENT-but-non-string `human.formKey` (`42`, `{}`, `[]`, `true`) is the fail-open sibling of
      // the string-gated checks below: text/JSON ingress can pass a non-string, the `typeof === "string"`
      // branch is skipped, the graph is ACCEPTED, and the compiler silently falls back to a generated form
      // instead of the author's declared executable `<zeebe:formDefinition formId=…>` key. Reject it
      // explicitly — fail CLOSED on a malformed executable config rather than silently dropping it (PR #863
      // review). The required-config loop above already rejects a non-string `agent.jobType`/`connector.target`
      // (both REQUIRED, so `typeof value !== "string"` is caught there); `human` config is optional, leaving
      // `formKey` the one baked-verbatim field that reaches here untyped.
      errors.push({
        path: `${path}.human.formKey`,
        message: "`human.formKey`, when present, must be a string",
        code: "invalid-form-key",
      });
    } else if (isRecord(rawNode.human) && typeof rawNode.human.formKey === "string") {
      // A delivery `human` node's explicit `human.formKey` is baked VERBATIM into the executable
      // `<zeebe:formDefinition formId=…>` attribute (it resolves a deployed `.form` by value), so — exactly
      // like `agent.jobType` above — it must be REJECTED, not silently rewritten/redacted, when it carries a
      // character the attribute sanitiser would strip/fold or a credential-bearing URL that would leak into
      // the compiled BPMN. The compiler renders it through `attr()` (so a quote can no longer break out of
      // the attribute), but that neither undoes a silent XML-rewrite nor keeps a credential URL out of the
      // deployed model — this authoring-time gate does (PR #863 review — HIGH formKey finding at
      // deliveryGraphCompiler.ts:2361). The runtime TRIMS the key before use (`resolveHumanForm`), so
      // validate the trimmed value and skip blank (blank → generic form, carries nothing to leak).
      const formKey = rawNode.human.formKey.trim();
      if (formKey.length > 0) {
        if (hasXmlInvalidChars(formKey) || hasAttrNormalizedWhitespace(formKey)) {
          errors.push({
            path: `${path}.human.formKey`,
            message:
              `\`human.formKey\` ${JSON.stringify(redactString(stripXmlInvalidChars(formKey)))} contains a character that would be ` +
              "silently rewritten when emitted as the executable `<zeebe:formDefinition formId=…>` attribute — an XML-1.0-invalid " +
              "character (control characters, U+FFFE/U+FFFF, or an unpaired surrogate) that the sanitiser strips, or attribute " +
              "whitespace (tab, LF, CR) that XML attribute-value normalization folds to a space — so it would resolve a DIFFERENT " +
              "(wrong) deployed form and must be rejected rather than silently rewritten into a different form key",
            code: "invalid-form-key",
          });
        } else if (
          isUrlShaped(formKey) ||
          hasEmbeddedCredential(formKey) ||
          hasEmbeddedUrl(formKey) ||
          hasSchemeRelativeAuthority(formKey)
        ) {
          // One code (not jobType's five per-shape codes) covers every URL/credential shape: a form key
          // names a deployed `.form`, so the distinction between a whole-value URL, an embedded
          // `//user:pass@host`, an explicit-scheme `scheme://…`, and a scheme-relative `//host` is
          // immaterial — none is a legal form id, and the operator fix is the same. Gated behind the
          // XML/whitespace check above so a single value is reported once. Message redacted so the 400
          // never echoes a credential.
          errors.push({
            path: `${path}.human.formKey`,
            message:
              `\`human.formKey\` ${JSON.stringify(redactString(stripXmlInvalidChars(formKey)))} is URL-/credential-shaped — a form ` +
              "key names a deployed `.form` resource, never a URL, and since the executable `<zeebe:formDefinition formId=…>` " +
              "carries it verbatim, a credential embedded in it (`//user:pass@host`, `scheme://…?token=…`, or a scheme-relative " +
              "`//host?token=…`) would leak into the compiled BPMN even though the preview path redacts it. Use a plain deployed " +
              "form id and carry any endpoint/credential elsewhere",
            code: "credential-in-form-key",
          });
        }
      }
    }

    // Collect + validate this node's typed emitted facts (uniqueness within the node). Registered
    // under the id even when other fields are invalid, so downstream edge resolution is best-effort.
    const facts = new Set<string>();
    const factTypes = new Map<string, DeliveryFactType>();
    if (rawNode.emits !== undefined) {
      if (!Array.isArray(rawNode.emits)) {
        errors.push({
          path: `${path}.emits`,
          message: "`emits` must be an array of typed fact declarations",
          code: "missing-config",
        });
      } else if (rawNode.emits.length > NODE_MAX_EMITS) {
        errors.push({
          path: `${path}.emits`,
          message: `node declares too many emitted facts (${rawNode.emits.length}) — the limit is ${NODE_MAX_EMITS}`,
          code: "too-many-emits",
        });
      } else {
        rawNode.emits.forEach((rawFact, j) => {
          if (!isRecord(rawFact) || typeof rawFact.name !== "string" || rawFact.name.length === 0) {
            errors.push({
              path: `${path}.emits[${j}].name`,
              message: "each emitted fact needs a non-empty string `name`",
              code: "missing-config",
            });
            return;
          }
          if (facts.has(rawFact.name)) {
            errors.push({
              path: `${path}.emits[${j}].name`,
              message: `duplicate emitted fact "${rawFact.name}" on node "${String(id)}"`,
              code: "duplicate-fact",
            });
            return;
          }
          if (rawFact.name.length > FACT_NAME_MAX_LENGTH || !FACT_NAME_PATTERN.test(rawFact.name)) {
            // A fact name must be a dot-free identifier within openapi's 128-char cap (openapi's
            // `DeliveryFact.name` `pattern` + `maxLength`) so a qualified edge `from`
            // "<nodeId>.<fact>" resolves unambiguously and a later step trusting the cap can't be
            // overrun — enforced here too, in case the OpenAPI shape gate is bypassed.
            errors.push({
              path: `${path}.emits[${j}].name`,
              message:
                `emitted fact name "${rawFact.name}" must be a bare identifier ` +
                "(`^[A-Za-z_][A-Za-z0-9_]*$`, no dots) of " +
                `\u2264 ${FACT_NAME_MAX_LENGTH} chars so qualified edge \`from\` references stay unambiguous`,
              code: "invalid-fact-name",
            });
            return;
          }
          if (isDeliveryNodeKind(kind) && reservedDeliveryFactNames(kind).includes(rawFact.name)) {
            // Fail CLOSED on a reserved-name collision (issue #863 review — threads r4181027093 /
            // r4181027147 / r4181322008). A fact name is an otherwise-unrestricted identifier, but an
            // `agent`/`connector` node's emit source IS the fact's own name, declared node-local on the
            // subProcess — the SAME scope the escalation form controls (`decision`/`value`/`escalationNote`) and
            // the node's OWN seeded config variables occupy. An emit named `decision` is overwritten by
            // an escalation Continue (publishing `<el>_decision="continue"` instead of the agent's
            // routing value); an emit named after the node's OWN config (`target`/`payload`/`dedupeKey`/
            // `nodeTimeout` on a connector, `appendPrompt`/`jobType`/… on an agent) is NULLED by the
            // retry reset, so the retried node activates unconfigured. The set is KIND-AWARE
            // (`reservedDeliveryFactNames`): only the kinds whose emit source is the fact's own name
            // reserve their own config, so a `wait` emitting `target`
            // (whose sources are fixed intermediates) is NOT rejected (a `human`'s shared-cell inputs are). Reject the whole CLASS at
            // authoring time rather than patch one name.
            errors.push({
              path: `${path}.emits[${j}].name`,
              message:
                `emitted fact name "${rawFact.name}" collides with a reserved delivery variable ` +
                `(an escalation control, the shared scaffolding, or a ${kind} node's own subProcess ` +
                "config variable) — an escalation Continue would overwrite it or a Retry would null " +
                "the node's config. " +
                "Rename the fact (e.g. `decision` → `verdict`, `target` → `targetRef`).",
              code: "invalid-fact-name",
            });
            return;
          }
          if (!isDeliveryFactType(rawFact.type)) {
            // emits are TYPED (Decision 3/4). An invalid/missing `type` must be rejected even when the
            // OpenAPI shape validator is bypassed, or a later step reading the type allowlist breaks.
            errors.push({
              path: `${path}.emits[${j}].type`,
              message:
                `emitted fact "${rawFact.name}" has an invalid \`type\` — must be one of ` +
                `${DELIVERY_FACT_TYPES.join(", ")}`,
              code: "invalid-fact-type",
            });
          } else {
            factTypes.set(rawFact.name, rawFact.type);
          }
          facts.add(rawFact.name);
        });
      }
    }
    if (typeof id === "string" && id.length > 0 && !nodeFacts.has(id)) {
      nodeFacts.set(id, facts);
      nodeFactTypes.set(id, factTypes);
    }

    // A `pr`-typed `wait` emit is sourced from the `closingPr` bind, which ONLY a `wait[pr]` (the observed
    // or adopted replacement PR, #1887) or a
    // `wait[issue]` with `match.issueState: "closed-by-pr-merged"` produces (#997). On any other wait it
    // would publish null (or, before the dedicated name, a stale enclosing `pr`) — fail closed here.
    // The reserved names (`WAIT_RESERVED_FACT_NAMES`: `mergedSha`/`prCount`/`releasedTag`) are sourced from their OWN (non-PR) outputs by
    // factSourceVar ahead of the declared type, so a `pr`-typed fact under either name would publish
    // a SHA/count/tag/null as a PR — reject that combination outright, on every wait shape (#1000 review).
    const prEmits = kind === "wait" ? [...factTypes.entries()].filter(([, t]) => t === "pr") : [];
    for (const [n] of prEmits) {
      if (isWaitReservedFactName(n)) {
        errors.push({
          path: `${path}.emits`,
          message:
            `wait node "${String(id)}" declares the reserved fact "${n}" as \`pr\`-typed, but "${n}" is ` +
            "always sourced from its own non-PR output — rename the fact or retype it.",
          code: "invalid-fact-type",
        });
      }
    }
    if (prEmits.length > 0) {
      const cfg = isRecord(rawNode.wait) ? rawNode.wait : {};
      const waitKind = typeof cfg.kind === "string" ? cfg.kind.trim() : "";
      const issueState = isRecord(cfg.match) && typeof cfg.match.issueState === "string" ? cfg.match.issueState.trim() : "";
      if (waitKind !== "pr" && (waitKind !== "issue" || issueState !== "closed-by-pr-merged")) {
        errors.push({
          path: `${path}.emits`,
          message:
            `wait node "${String(id)}" emits a \`pr\`-typed fact, but only a \`wait[pr]\` or a \`wait[issue]\` with ` +
            "`match.issueState: \"closed-by-pr-merged\"` binds a PR — any other wait would publish null. " +
            "Change the probe to that shape or retype the fact.",
          code: "invalid-fact-type",
        });
      }
    }

    // Reject a `human` node whose emits no static form can capture (PR #863 review — threads
    // deliveryGraphCompiler.ts:1859 / :2451 / :1927). A human form captures ONE value: the generic form a
    // single non-artifact `value`, the publish form a single `resolvedArtifact`. A node emitting ≥2 typed
    // facts resolves to the agent-router (no static form holds them) — but the compiled generic form has
    // no control for the extra facts, and a human node has no Retry path, so completing the form would
    // publish NULL for every uncapturable emit and permanently schedule downstream consumers with missing
    // required facts. An explicit `human.formKey` is NOT a workaround for a ≥2-emit node (thread
    // r4184443511): for a SINGLE emit the compiled task's ioMapping (`humanBodyLines`) now reads the
    // fact-named field ahead of the canonical `value`/`resolvedArtifact` control (so a bespoke
    // single-value/single-artifact form IS wired — thread deliveryGraphCompiler.ts:1929), but that
    // per-fact mapping is emitted for the single-emit case only; a ≥2-emit explicit-form node still reads
    // just the fixed `value`/`resolvedArtifact`/`note` controls and would publish null for every extra
    // emit. Reject the whole CLASS at authoring time: split the emits across single-emit human nodes.
    if (kind === "human" && factTypes.size >= 2) {
      errors.push({
        path: `${path}.emits`,
        message:
          `human node "${String(id)}" emits ${factTypes.size} typed facts but no static form can ` +
          "capture more than one value (the generic form captures a single non-artifact `value`, the " +
          "publish form a single `resolvedArtifact`) — completing its form would publish null for the " +
          "uncapturable emits, and a human node has no Retry path to recover. An explicit `human.formKey` " +
          "does not help: the compiled task's ioMapping reads only the fixed value/resolvedArtifact/note " +
          "controls, never a bespoke form's per-fact fields. Split the emits across separate single-emit " +
          "human nodes.",
        code: "human-unroutable-emits",
      });
    }
  });

  // Pass 2: edges. Resolve each endpoint against the node set and each qualified `from` against the
  // upstream node's declared facts, and build the adjacency for the cycle check.
  const edges: readonly unknown[] = Array.isArray(graph.edges) ? graph.edges : [];
  if (graph.edges !== undefined && !Array.isArray(graph.edges)) {
    // A non-array `edges` must not be silently treated as "no edges" — that would let a malformed
    // body pass semantic validation when the OpenAPI shape validator is bypassed. This is a
    // shape/type error (not an endpoint-resolution failure), so it carries `invalid-edges` — callers
    // branching on error codes must distinguish "edges isn't a list" from a genuine dangling endpoint.
    errors.push({
      path: "edges",
      message: "`edges`, when present, must be an array of `{ from, to }` dependency edges",
      code: "invalid-edges",
    });
  } else if (edges.length > GRAPH_MAX_EDGES) {
    // Re-enforce openapi's `edges.maxItems: 1024` INDEPENDENTLY of the bypassed shape gate, so an
    // oversized-but-compilable graph cannot reach the layout/compiler and be persisted. Short-circuit
    // on the cap BEFORE the `edges.forEach` walk: like the node cap, a raw import that bypasses
    // `maxItems` must not force endpoint resolution, `guardEdges` allocation, and adjacency work for
    // every edge before returning the same 400 — so the advertised resource limit stays effective.
    // Any node-level errors already accumulated in pass 1 are returned alongside the cap.
    errors.push({
      path: "edges",
      message: `delivery graph has too many edges (${edges.length}) — the limit is ${GRAPH_MAX_EDGES}`,
      code: "too-many-edges",
    });
    return errors;
  }
  // consumer (`to`) → set of upstream node ids (`from`'s node) — the dependency direction.
  const adjacency = new Map<string, Set<string>>();
  // #548: consumer (`to`) → the resolved fact edges threaded INTO it (`<node>.<fact>` refs + declared
  // types), so pass 4 can confirm a converge/wait PR reference is actually threaded and `pr`-typed.
  const incomingFactRefs = new Map<string, { ref: string; factName: string; factType: DeliveryFactType | undefined }[]>();
  // Resolved, well-formed edges captured for the guard/topology pass (pass 3). Only edges whose BOTH
  // endpoints resolve are kept — a dangling/self edge is already reported and must not reach pass 3.
  const guardEdges: {
    index: number;
    fromNode: string;
    to: string;
    when?: unknown;
    equals?: unknown;
    hasWhen: boolean;
    hasEquals: boolean;
    isDefault: boolean;
  }[] = [];
  edges.forEach((rawEdge, i) => {
    const path = `edges[${i}]`;
    // A non-object entry or a missing/empty `from`/`to` is an edge *shape* error, not an
    // endpoint-resolution failure — so it carries `invalid-edges` (like the non-array `edges` case
    // above), reserving `dangling-edge` for a well-formed endpoint that names no node/fact.
    if (!isRecord(rawEdge)) {
      errors.push({ path, message: "each edge must be an object with `from` and `to`", code: "invalid-edges" });
      return;
    }
    const from = rawEdge.from;
    const to = rawEdge.to;
    if (typeof from !== "string" || from.length === 0) {
      errors.push({ path: `${path}.from`, message: "edge is missing a string `from`", code: "invalid-edges" });
    }
    if (typeof to !== "string" || to.length === 0) {
      errors.push({ path: `${path}.to`, message: "edge is missing a string `to`", code: "invalid-edges" });
    }
    if (typeof from !== "string" || typeof to !== "string" || from.length === 0 || to.length === 0) {
      return;
    }

    if (!nodeFacts.has(to)) {
      errors.push({
        path: `${path}.to`,
        message: `edge \`to\` "${to}" names no node in the graph`,
        code: "dangling-edge",
      });
    }

    const { nodeId, fact, ambiguousWith } = resolveFrom(from, nodeFacts);
    if (ambiguousWith !== undefined) {
      errors.push({
        path: `${path}.from`,
        message:
          `edge \`from\` "${from}" is ambiguous — it names both node "${from}" (a completion ` +
          `dependency) and fact "${ambiguousWith.fact}" of node "${ambiguousWith.nodeId}"; rename ` +
          "a node id or choose a different fact to disambiguate",
        code: "bad-from",
      });
    }
    const upstreamFacts = nodeFacts.get(nodeId);
    if (upstreamFacts === undefined) {
      errors.push({
        path: `${path}.from`,
        message: `edge \`from\` "${from}" names no node in the graph`,
        code: "dangling-edge",
      });
    } else if (fact !== undefined && !upstreamFacts.has(fact)) {
      errors.push({
        path: `${path}.from`,
        message:
          `edge \`from\` "${from}" references fact "${fact}" that node "${nodeId}" does not ` +
          "declare in its `emits[]`",
        code: "bad-from",
      });
    }

    if (nodeId === to) {
      errors.push({
        path,
        message: `node "${to}" cannot depend on itself`,
        code: "self-edge",
      });
      return;
    }

    // Only wire the cycle graph for edges whose endpoints both resolve — a dangling edge is already
    // reported and must not crash the walk.
    if (nodeFacts.has(to) && upstreamFacts !== undefined) {
      const ups = adjacency.get(to) ?? new Set<string>();
      ups.add(nodeId);
      adjacency.set(to, ups);
      // #548: record a resolved, DECLARED fact edge so pass 4 can confirm a converge/wait PR reference
      // is actually threaded into its consumer (and is `pr`-typed).
      if (fact !== undefined && upstreamFacts.has(fact)) {
        const refs = incomingFactRefs.get(to) ?? [];
        refs.push({ ref: `${nodeId}.${fact}`, factName: fact, factType: nodeFactTypes.get(nodeId)?.get(fact) });
        incomingFactRefs.set(to, refs);
      }
      guardEdges.push({
        index: i,
        fromNode: nodeId,
        to,
        when: rawEdge.when,
        equals: rawEdge.equals,
        hasWhen: rawEdge.when !== undefined,
        hasEquals: rawEdge.equals !== undefined,
        isDefault: rawEdge.default === true,
      });
    }
  });

  collectCycle(adjacency, errors);
  // Passes 3 & 4 assume an otherwise structurally-sound graph (every edge resolved, no cycle) — a
  // malformed base graph is reported first, and guard/binding analysis assumes a DAG with resolved
  // fact edges. Both run under the SAME soundness snapshot so a pass-3 guard error can't suppress a
  // pass-4 binding error (they are independent classes and should surface together).
  if (errors.length === 0) {
    // Pass 3: guard (S7) semantics.
    validateGuardedEdges(guardEdges, nodeFactTypes, errors);
    // Pass 4 (#548): converge/wait PR late-binding — a referenced PR fact must be threaded + `pr`-typed.
    validatePrBindings(prBindConsumers, incomingFactRefs, nodeFacts, nodeFactTypes, errors);
    // Pass 5 (#1031): an edge out of a `merge: true` agent must target a `wait[pr, merged]` gate.
    for (const e of guardEdges) {
      // The gate must poll THIS producer's PR (`<fromNode>.<pr fact>`) — a merged-PR gate on a
      // different PR would release the consumer when an unrelated PR merges.
      const gateTarget = mergedPrWaitNodes.get(e.to);
      // Exact canonical `<producer>.pr` only (#1033 review): enrollment always binds the producer's
      // node-local `pr`, so a prefix match would accept `fix.child.pr` / `fix.otherPr`.
      // AND the producer's `pr` must be a declared, `pr`-typed fact actually threaded into the gate —
      // a bare edge whose target string merely LOOKS canonical (e.g. a node literally named `fix.pr`)
      // leaves the probe polling a literal, not the producer's PR (#1033 review).
      const gateOnProducer =
        gateTarget === `${e.fromNode}.pr` &&
        (incomingFactRefs.get(e.to) ?? []).some((r) => r.ref === `${e.fromNode}.pr` && r.factType === "pr");
      if (mergeAgentNodes.has(e.fromNode) && !gateOnProducer) {
        errors.push({
          path: `edges[${e.index}]`,
          message:
            `edge from \`merge: true\` agent node "${e.fromNode}" to "${e.to}" would release "${e.to}" when the ` +
            "agent OPENS its PR, not when the PR merges. Route it through an explicit merged-PR gate — " +
            `\`{ kind: "wait", wait: { kind: "pr", target: "${e.fromNode}.pr", match: { prState: "merged" } } }\` ` +
            "(binding `mergedSha`) — and depend on that gate instead (#1031)",
          code: "merge-edge-unguarded",
        });
      }
    }
  }
  return errors;
}

/** #1031: a `wait` config that gates on a PR having MERGED (`kind: "pr"`, `match.prState: "merged"` or
 * the stricter `"released"`, which implies merged).
 * It must fail CLOSED on timeout: `onTimeout: "continue"` routes a not-ready token straight past the
 * gate, releasing downstream work before the merge, so it does not count as a merge gate (#1033). */
function isMergedPrWait(config: Record<string, unknown>): boolean {
  if (typeof config.kind !== "string" || config.kind.trim() !== "pr") return false;
  if (typeof config.onTimeout === "string" && config.onTimeout.trim() === "continue") return false;
  // `match.prState` defaults to `merged` (the pr probe's default condition).
  const match = isRecord(config.match) ? config.match : undefined;
  const prState = match?.prState;
  // A blank/whitespace state normalises to the merged default, exactly as `parsePrCondition` does.
  // `released` (#1493) implies merged — it is ready only once the merge commit ships in a release.
  return prState === undefined || (typeof prState === "string" && ["", "merged", "released"].includes(prState.trim()));
}

/** Pass 4 (#548) — validate that every converge-connector / pr-wait node can resolve its target PR.
 * A converge/wait node needs a PR to enroll or poll; it may name it three ways (mirroring the runtime
 * `resolveConvergePr` / the wait compiler `context put` late-bind):
 *   • a LITERAL `owner/repo#N` — never `<node>.<fact>`-shaped, so it resolves to no graph node and is
 *     accepted here (the worker/probe validates the literal at runtime);
 *   • a fact REFERENCE `<node>.pr` — REQUIRES that the referenced node declares a `pr`-typed fact of
 *     that name AND that a fact edge actually threads it into this consumer (else it can never bind);
 *   • OMITTED (connectors only) — auto-binds the single incoming `pr` fact, else the single incoming
 *     fact; rejected when there is no PR to bind or the choice is ambiguous.
 * Rejecting these at compile (fail closed, path-qualified) turns a silent runtime "requires payload.pr"
 * / unparseable-target failure into an actionable authoring error. */
function validatePrBindings(
  consumers: readonly {
    path: string;
    field: "connector.payload.pr" | "wait.target";
    id: string;
    expect: "pr" | "issue";
    authored: string | undefined;
  }[],
  incomingFactRefs: ReadonlyMap<string, { ref: string; factName: string; factType: DeliveryFactType | undefined }[]>,
  nodeFacts: ReadonlyMap<string, ReadonlySet<string>>,
  nodeFactTypes: ReadonlyMap<string, ReadonlyMap<string, DeliveryFactType>>,
  errors: DeliveryGraphError[],
): void {
  for (const c of consumers) {
    const incoming = incomingFactRefs.get(c.id) ?? [];
    const errPath = `${c.path}.${c.field}`;
    // Trim exactly as `parseProbe` and the compiler's late-bind lookup do, so validation agrees
    // with dispatch (#1000 review: `" p.issue "` must resolve like `"p.issue"`).
    const authored = c.authored?.trim();
    if (authored !== undefined) {
      // `resolveFrom` returns a `fact` iff the reference's prefix is an existing node — so a real PR
      // literal (`owner/repo#N`, no node-qualified dot) resolves to no fact and passes through.
      const resolved = resolveFrom(authored, nodeFacts);
      if (resolved.fact === undefined) {
        // A wait[issue] literal is validated HERE with the canonical issue grammar (#997 review), so a
        // malformed literal never compiles/stages only to be rejected at dispatch. A dot-qualified
        // value naming no graph node is an unresolvable reference, not a literal — rejected too.
        if (c.expect === "issue" && !parseIssue(authored)) {
          errors.push({
            path: errPath,
            message:
              `${c.id}'s issue target "${authored}" is neither an 'owner/repo#<number>' issue reference / ` +
              "GitHub issue URL nor a `<node>.<fact>` reference to a declared, threaded fact",
            code: "unbound-pr",
          });
        }
        continue; // a PR literal — validated at runtime.
      }
      const ref = `${resolved.nodeId}.${resolved.fact}`;
      const declaredType = nodeFactTypes.get(resolved.nodeId)?.get(resolved.fact);
      if (declaredType === undefined) {
        errors.push({
          path: errPath,
          message:
            `${c.id}'s PR reference "${authored}" points at fact "${resolved.fact}" that node ` +
            `"${resolved.nodeId}" does not declare in its \`emits[]\``,
          code: "unbound-pr",
        });
      } else if (c.expect === "pr" && declaredType !== "pr") {
        errors.push({
          path: errPath,
          message:
            `${c.id}'s PR reference "${authored}" resolves to a "${declaredType}" fact — a converge/` +
            "wait PR binding must reference a `pr`-typed fact",
          code: "unbound-pr",
        });
      } else if (c.expect === "issue" && (declaredType === "number" || declaredType === "boolean")) {
        // A scalar number/boolean can never be an `owner/repo#N` reference or issue URL; accepting
        // it would compile a wait that silently times out (#1000 review). Fail closed here.
        errors.push({
          path: errPath,
          message:
            `${c.id}'s issue target "${authored}" resolves to a "${declaredType}" fact — an issue wait ` +
            "must reference a string-shaped fact carrying an issue reference or URL",
          code: "unbound-pr",
        });
      } else if (!incoming.some((f) => f.ref === ref)) {
        errors.push({
          path: errPath,
          message:
            `${c.id}'s PR reference "${ref}" is not threaded into it — add a fact edge ` +
            `{ from: "${ref}", to: "${c.id}" } so the emitted PR late-binds`,
          code: "unbound-pr",
        });
      }
      continue;
    }
    // OMITTED. Only a connector may omit its PR (auto-bind); a wait's `target` is a required field
    // already reported missing elsewhere, so skip it here to avoid a duplicate error.
    if (c.field !== "connector.payload.pr") continue;
    const prNamed = incoming.filter((f) => f.factName === "pr");
    if (prNamed.length === 1) {
      if (prNamed[0].factType !== "pr") {
        errors.push({
          path: errPath,
          message:
            `converge connector "${c.id}" auto-binds its single incoming \`pr\` fact, but that fact is ` +
            `typed "${prNamed[0].factType}" — declare it as \`pr\` or set connector.payload.pr explicitly`,
          code: "unbound-pr",
        });
      }
    } else if (prNamed.length === 0 && incoming.length === 1) {
      if (incoming[0].factType !== "pr") {
        errors.push({
          path: errPath,
          message:
            `converge connector "${c.id}" would auto-bind its single incoming fact "${incoming[0].ref}", ` +
            `but it is typed "${incoming[0].factType}", not \`pr\` — thread a \`pr\` fact or set ` +
            "connector.payload.pr to a literal or `<node>.pr` reference",
          code: "unbound-pr",
        });
      }
    } else {
      errors.push({
        path: errPath,
        message:
          prNamed.length === 0
            ? `converge connector "${c.id}" has no target PR — set connector.payload.pr to a literal ` +
              '"owner/repo#N" or a "<node>.pr" reference, or thread a single `pr` fact edge into it'
            : `converge connector "${c.id}" has ${prNamed.length} incoming \`pr\` facts — disambiguate ` +
              'by setting connector.payload.pr to the specific "<node>.pr" reference',
        code: "unbound-pr",
      });
    }
  }
}

/** True when a guard `equals` literal's JSON type matches the referenced fact's declared scalar type. */
function equalsMatchesFactType(equals: unknown, factType: DeliveryGuardScalarType): boolean {
  switch (factType) {
    case "string":
      return typeof equals === "string";
    case "number":
      return typeof equals === "number";
    case "boolean":
      return typeof equals === "boolean";
  }
}

/** Pass 3 — validate the S7 guarded-edge (exclusive-split) semantics over the already-resolved edge
 * set (ADR 0005 S7). Enforces, per edge: `when`⇔`equals` presence, `when`/`default` mutual exclusion,
 * and that a `when` references a DECLARED SCALAR fact of its own producer whose type matches `equals`.
 * Then, per split node: no fan-out that MIXES guarded and unconditional out-edges, at most one
 * `default`, and exhaustiveness (a guarded split must carry a `default` unless it fully covers a
 * boolean fact). Finally, the exclusive-MERGE parity the compiler relies on: a fan-in must be either
 * a pure parallel join (all producers unconditional) or a clean exclusive merge (all producers on the
 * branches of one split that reconverges here) — never a mix (a parallel AND-join fed by a conditional
 * branch would deadlock; an exclusive merge fed by an always-firing producer would double-fire). */
function validateGuardedEdges(
  guardEdges: {
    index: number;
    fromNode: string;
    to: string;
    when?: unknown;
    equals?: unknown;
    hasWhen: boolean;
    hasEquals: boolean;
    isDefault: boolean;
  }[],
  nodeFactTypes: ReadonlyMap<string, ReadonlyMap<string, DeliveryFactType>>,
  errors: DeliveryGraphError[],
): void {
  const nodeFacts = new Map<string, Set<string>>();
  for (const [id, facts] of nodeFactTypes) nodeFacts.set(id, new Set(facts.keys()));

  // Per-edge guard shape + reference validation. `guardFactType` is cached per edge for the split-level
  // exhaustiveness check below.
  const guardFactTypeByIndex = new Map<number, DeliveryGuardScalarType>();
  for (const e of guardEdges) {
    const path = `edges[${e.index}]`;
    if (e.isDefault && (e.hasWhen || e.hasEquals)) {
      errors.push({
        path,
        message: "a `default` edge cannot also carry `when`/`equals` — a default is the unguarded else-branch",
        code: "guard-default-conflict",
      });
      continue;
    }
    if (e.hasWhen && !e.hasEquals) {
      errors.push({
        path: `${path}.equals`,
        message: "a guarded edge with `when` requires an `equals` literal to compare the fact against",
        code: "guard-missing-equals",
      });
      continue;
    }
    if (e.hasEquals && !e.hasWhen) {
      errors.push({
        path: `${path}.when`,
        message: "`equals` is only meaningful with a `when` guard reference — add `when` or drop `equals`",
        code: "guard-missing-when",
      });
      continue;
    }
    if (!e.hasWhen) continue; // plain or default edge — nothing more to check here.

    const whenStr = e.when;
    if (typeof whenStr !== "string" || whenStr.length === 0) {
      errors.push({ path: `${path}.when`, message: "`when` must be a `<nodeId>.<fact>` string", code: "bad-when" });
      continue;
    }
    const { nodeId: whenNode, fact: whenFact } = resolveFrom(whenStr, nodeFacts);
    if (whenFact === undefined) {
      errors.push({
        path: `${path}.when`,
        message: `guard \`when\` "${whenStr}" must be a qualified \`<nodeId>.<fact>\` reference to a declared fact`,
        code: "bad-when",
      });
      continue;
    }
    if (whenNode !== e.fromNode) {
      errors.push({
        path: `${path}.when`,
        message:
          `guard \`when\` "${whenStr}" must reference a fact of this edge's producer "${e.fromNode}" ` +
          `(the exclusive-split point), not "${whenNode}"`,
        code: "bad-when",
      });
      continue;
    }
    const factType = nodeFactTypes.get(whenNode)?.get(whenFact);
    if (factType === undefined || !isDeliveryGuardScalarType(factType)) {
      errors.push({
        path: `${path}.when`,
        message:
          `guard \`when\` "${whenStr}" must reference a declared SCALAR fact ` +
          `(${DELIVERY_GUARD_SCALAR_TYPES.join(", ")}) of "${whenNode}"`,
        code: "bad-when",
      });
      continue;
    }
    if (!equalsMatchesFactType(e.equals, factType)) {
      errors.push({
        path: `${path}.equals`,
        message:
          `guard \`equals\` for "${whenStr}" must be a ${factType} to match the fact's declared type`,
        code: "guard-type-mismatch",
      });
      continue;
    }
    // A string `equals` is baked VERBATIM into the compiled `<bpmn:conditionExpression>` FEEL literal,
    // so an XML-1.0-invalid character in it (a C0 control, U+FFFE/U+FFFF, a lone surrogate) cannot be
    // entity-escaped and the compiler's display-text sanitiser would silently STRIP it — mutating
    // executable FEEL (e.g. `"a\uFFFEb"` → `"ab"`) and potentially routing the split down the wrong
    // edge. Reject it here rather than silently rewrite the guard (issue #778 review).
    if (typeof e.equals === "string" && hasXmlInvalidChars(e.equals)) {
      errors.push({
        path: `${path}.equals`,
        message:
          `guard \`equals\` for "${whenStr}" contains XML-1.0-invalid characters (control characters, ` +
          "U+FFFE/U+FFFF, or an unpaired surrogate) that cannot be represented in the compiled FEEL " +
          "condition — remove them rather than let the guard be silently rewritten",
        code: "guard-invalid-equals",
      });
      continue;
    }
    guardFactTypeByIndex.set(e.index, factType);
  }

  // Group out-edges by producer node to check fan-out shape (mixing / defaults / exhaustiveness).
  const outByNode = new Map<string, typeof guardEdges>();
  for (const e of guardEdges) {
    const list = outByNode.get(e.fromNode) ?? [];
    list.push(e);
    outByNode.set(e.fromNode, list);
  }
  const splitNodes = new Set<string>();
  for (const [node, outs] of outByNode) {
    const guarded = outs.filter((e) => e.hasWhen && !e.isDefault);
    const defaults = outs.filter((e) => e.isDefault);
    const plain = outs.filter((e) => !e.hasWhen && !e.isDefault);
    const isSplit = guarded.length > 0 || defaults.length > 0;
    if (!isSplit) continue;
    // Only a GUARDED (`when`) fan-out to >=2 DISTINCT downstream targets is an exclusive split for
    // topology. A lone `default: true` edge (no guarded sibling) always fires, and a node whose
    // guarded + `default` edges all converge on ONE downstream node has no real fan-out — that node
    // fires whenever its producer does. Adding either here would spuriously mark downstream
    // nodes/leaves conditional and trip false exclusive-merge parity (or misselect the End join). The
    // per-node mixing/exhaustiveness checks below still run for any `default` fan-out (they gate on
    // `isSplit`); only the topology set is guard-derived and fan-out-shaped.
    const branchTargets = new Set([...guarded, ...defaults].map((e) => e.to));
    if (guarded.length > 0 && branchTargets.size > 1) splitNodes.add(node);

    if (plain.length > 0) {
      // No mixing: a node is a fork (all edges unconditional) OR an XOR-split (all edges guarded/
      // default), never both — a plain edge always fires and would break exclusive-branch selection.
      errors.push({
        path: `edges[${plain[0].index}]`,
        message:
          `node "${node}" mixes guarded/default out-edges with an unconditional one — a split node's ` +
          "out-edges must ALL be guarded (`when`) or `default`",
        code: "mixed-fan-out",
      });
    }
    if (defaults.length > 1) {
      errors.push({
        path: `edges[${defaults[1].index}]`,
        message: `node "${node}" has more than one \`default\` out-edge — at most one else-branch per split`,
        code: "multiple-defaults",
      });
    }

    // Exhaustiveness: a guarded split must carry a `default`, UNLESS it fully covers a single boolean
    // fact (both `true` and `false` guarded) — the only value domain equality guards can exhaust.
    if (defaults.length === 0) {
      const guardFactTypes = new Set(guarded.map((e) => guardFactTypeByIndex.get(e.index)));
      const booleanFacts = new Set(
        guarded.filter((e) => guardFactTypeByIndex.get(e.index) === "boolean").map((e) => String(e.when)),
      );
      let exhaustive = false;
      if (guardFactTypes.size === 1 && booleanFacts.size === 1) {
        const covered = new Set(guarded.map((e) => e.equals));
        exhaustive = covered.has(true) && covered.has(false);
      }
      if (!exhaustive) {
        errors.push({
          path: `edges[${guarded[0]?.index ?? outs[0].index}]`,
          message:
            `guarded split "${node}" is not exhaustive — add a \`default\` else-branch (or cover both ` +
            "values of a boolean fact) so no runtime value strands the token",
          code: "non-exhaustive-split",
        });
      }
    }
  }

  // Exclusive-merge parity. An edge is CONDITIONAL if it leaves a split (a guarded/default branch) or
  // its producer is itself only conditionally reached; both are computed from the split set + forward
  // reachability. A fan-in must be uniformly conditional (a clean exclusive merge) or uniformly
  // unconditional (a parallel join) — a mix is the deadlock/double-fire shape the compiler cannot wire.
  const forwardAdj = new Map<string, string[]>();
  const allNodes = new Set<string>();
  for (const [id] of nodeFactTypes) allNodes.add(id);
  for (const e of guardEdges) {
    allNodes.add(e.fromNode);
    allNodes.add(e.to);
    const list = forwardAdj.get(e.fromNode) ?? [];
    if (!list.includes(e.to)) list.push(e.to);
    forwardAdj.set(e.fromNode, list);
  }
  const topo = analyzeExclusiveTopology([...allNodes], forwardAdj, splitNodes);

  for (const [node, violation] of [...topo.violations].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) {
    errors.push({
      path: "edges",
      message:
        violation === "mixed"
          ? `node "${node}" joins a conditional (exclusive-split) branch with an always-firing branch — ` +
            "a parallel AND-join here deadlocks (the untaken branch never arrives). Route both through " +
            "one exclusive split so they re-converge as an exclusive merge"
          : `node "${node}" merges conditional branches that do not re-converge from a single exclusive ` +
            "split — its incoming branches are not provably mutually exclusive, so it cannot merge safely",
      code: "exclusive-merge-parity",
    });
  }

  // Same parity, now for the implicit End sink: the compiler joins every LEAF (a node with no
  // out-edge) at the process End. Leaves sharing one branch context AND-join; leaves that are the arms
  // of one split exclusively merge; anything else (a conditional tail mixed with an always-firing one,
  // or tails of different splits) would deadlock or double-fire at the End gateway.
  if (topo.endViolation !== undefined) {
    errors.push({
      path: "edges",
      message:
        "the graph's terminal nodes mix a conditional (exclusive-split) tail with an always-firing " +
        "tail — the End sink would deadlock as a parallel join (the untaken branch never arrives) or " +
        "double-fire as an exclusive merge. Route the conditional tails so they re-converge before the end",
      code: "exclusive-merge-parity",
    });
  }
}

/** Depth-first cycle detection over the consumer(`to`)→producer(`from`) graph. Pushes ONE
 * {@link DeliveryGraphError} naming the offending cycle (the "reject at the offending edge"
 * guarantee) — a pure in-memory walk, no I/O. Reports at most one cycle so the message stays
 * actionable; the author fixes it and re-validates to surface any next one. */
function collectCycle(adjacency: Map<string, Set<string>>, errors: DeliveryGraphError[]): void {
  const VISITING = 1;
  const DONE = 2;
  const state = new Map<string, number>();
  let reported = false;
  const visit = (node: string, stack: string[]): void => {
    if (reported) return;
    state.set(node, VISITING);
    stack.push(node);
    for (const next of adjacency.get(node) ?? []) {
      if (reported) break;
      const s = state.get(next);
      if (s === VISITING) {
        const cycleStart = stack.indexOf(next);
        const cycle = [...stack.slice(cycleStart), next];
        errors.push({
          path: "edges",
          message: `dependency cycle detected: ${cycle.join(" → ")} — the graph must be a DAG`,
          code: "cycle",
        });
        reported = true;
        return;
      }
      if (s !== DONE) visit(next, stack);
    }
    stack.pop();
    state.set(node, DONE);
  };
  for (const node of adjacency.keys()) {
    if (reported) break;
    if (state.get(node) !== DONE) visit(node, []);
  }
}

/** The exclusive-split topology derived from a graph's node-level forward adjacency and its set of
 * exclusive-split node ids (ADR 0005 S7, issue #1083). This is the SINGLE canonical analysis both the
 * semantic validator (parity enforcement) and the S1 compiler (gateway-type selection) consume, so the
 * two never drift on which fan-in is an exclusive merge vs a parallel join.
 *
 * Each node carries a BRANCH CONTEXT — the stack of `(split, arms)` frames it is reached under (an
 * empty stack = always fires). A split's out-edge pushes `(split, {target})`. At a fan-in:
 *
 *   • every producer edge has the SAME context → a PARALLEL AND-join (they always fire together), the
 *     node inherits that context (so a fork/join inside one exclusive arm is legal);
 *   • the edge contexts are `P + (s, armsᵢ)` for ONE split `s` with pairwise-disjoint arm sets → an
 *     EXCLUSIVE merge; the node's context is `P` when the arms cover all of `s`'s arms (a nested merge
 *     thus stays under its OUTER branch), else `P + (s, ∪armsᵢ)`;
 *   • anything else is a parity violation: `mixed` when some producer is always-firing relative to the
 *     others (its context is the common prefix — a conditional/always-firing AND-join deadlock), else
 *     `non-reconverging` (arms of different splits, or overlapping arms that would double-fire).
 *
 * The implicit End sink applies the same rule to the leaves (`endExclusive` / `endViolation`).
 *
 *   • `mergeNodes` — fan-ins that compile to an exclusive merge (first-token-proceeds).
 *   • `conditional` — nodes that MAY NOT execute on a given run (non-empty branch context).
 *
 * Pure and deterministic. Nodes on a cycle (rejected elsewhere) are simply left unanalysed. */
export interface ExclusiveTopology {
  readonly mergeNodes: ReadonlySet<string>;
  readonly conditional: ReadonlySet<string>;
  /** Fan-in nodes whose producers can neither AND-join nor exclusively merge. */
  readonly violations: ReadonlyMap<string, "mixed" | "non-reconverging">;
  /** The End sink joins >1 leaf as an exclusive merge. */
  readonly endExclusive: boolean;
  readonly endViolation?: "mixed" | "non-reconverging";
}

interface BranchFrame {
  readonly split: string;
  readonly arms: ReadonlySet<string>;
}
type BranchContext = readonly BranchFrame[];

const sameArms = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((x) => b.has(x));
const sameFrame = (a: BranchFrame, b: BranchFrame): boolean => a.split === b.split && sameArms(a.arms, b.arms);
const sameContext = (a: BranchContext, b: BranchContext): boolean =>
  a.length === b.length && a.every((f, i) => sameFrame(f, b[i]));

type JoinResult =
  | { kind: "parallel"; context: BranchContext }
  | { kind: "exclusive"; context: BranchContext }
  | { kind: "violation"; violation: "mixed" | "non-reconverging" };

/** Recursively fold fully-covered inner-arm groups (issue #1083 review): contexts `P + (s, armsᵢ)`
 * sharing the SAME prefix `P` and split `s`, with pairwise-disjoint arms that together cover every
 * arm of `s`, deliver exactly one token per run of `P` — so they collapse to `P`. Repeats until no
 * group folds, so a nested XOR reconverging at an outer merge (or as End leaves) classifies like its
 * already-merged form. Groups that overlap or only partially cover are left intact (and are judged by
 * {@link joinContexts} as before), so unrelated splits are still rejected. */
function foldCoveredGroups(
  incoming: readonly BranchContext[],
  splitArms: ReadonlyMap<string, ReadonlySet<string>>,
): { contexts: BranchContext[]; folded: boolean } {
  let cur = [...incoming];
  let any = false;
  for (;;) {
    let folded = false;
    const groups = new Map<string, number[]>();
    cur.forEach((c, i) => {
      if (c.length === 0) return;
      const key = JSON.stringify(c.map((f, j) => (j === c.length - 1 ? [f.split] : [f.split, [...f.arms].sort()])));
      const g = groups.get(key);
      if (g) g.push(i);
      else groups.set(key, [i]);
    });
    for (const idx of groups.values()) {
      if (idx.length < 2) continue;
      const last = cur[idx[0]];
      const split = last[last.length - 1].split;
      const union = new Set<string>();
      let disjoint = true;
      for (const i of idx) {
        const c = cur[i];
        for (const arm of c[c.length - 1].arms) {
          if (union.has(arm)) disjoint = false;
          union.add(arm);
        }
      }
      const all = splitArms.get(split);
      if (!disjoint || all === undefined || ![...all].every((a) => union.has(a))) continue;
      const prefix = last.slice(0, -1);
      const drop = new Set(idx);
      cur = [...cur.filter((_, i) => !drop.has(i)), prefix];
      folded = true;
      any = true;
      break;
    }
    if (!folded) return { contexts: cur, folded: any };
  }
}

/** Classify a fan-in of ≥1 incoming edge contexts (see {@link ExclusiveTopology}). */
function joinContexts(
  rawIncoming: readonly BranchContext[],
  splitArms: ReadonlyMap<string, ReadonlySet<string>>,
): JoinResult {
  const { contexts: incoming, folded } = foldCoveredGroups(rawIncoming, splitArms);
  const first = incoming[0];
  if (incoming.every((c) => sameContext(c, first))) {
    // A folded group is an exclusive merge: alone it stays exclusive; AND-joined with anything else
    // (a sibling that always fires relative to it) it is the mixed deadlock/double-fire shape.
    if (!folded) return { kind: "parallel", context: first };
    return incoming.length === 1 ? { kind: "exclusive", context: first } : { kind: "violation", violation: "mixed" };
  }
  let prefix = 0;
  while (incoming.every((c) => c.length > prefix && sameFrame(c[prefix], first[prefix]))) prefix++;
  if (incoming.some((c) => c.length === prefix)) return { kind: "violation", violation: "mixed" };
  const split = first[prefix].split;
  const union = new Set<string>();
  for (const c of incoming) {
    const frame = c[prefix];
    if (c.length !== prefix + 1 || frame.split !== split) return { kind: "violation", violation: "non-reconverging" };
    for (const arm of frame.arms) {
      if (union.has(arm)) return { kind: "violation", violation: "non-reconverging" };
      union.add(arm);
    }
  }
  const base = first.slice(0, prefix);
  const all = splitArms.get(split) ?? new Set<string>();
  const covered = [...all].every((a) => union.has(a));
  return { kind: "exclusive", context: covered ? base : [...base, { split, arms: union }] };
}

/** The ONE interpretation of guarded/default convergence topology (issue #553), shared by the compiler's
 * gateway selection and the completion-policy gate: a node is an exclusive split only when a guarded
 * (`when`, non-`default`) out-edge exists AND its guarded + `default` edges fan out to >=2 DISTINCT
 * targets. A lone `default` edge, or guarded + `default` edges all converging on one target, always
 * fires — no real branch. `fromNode` is the RESOLVED producer node id. */
export function exclusiveSplitNodes(
  edges: Iterable<{ fromNode: string; to: string; when?: unknown; default?: unknown }>,
): Set<string> {
  const guardedNodes = new Set<string>();
  const targetsByNode = new Map<string, Set<string>>();
  for (const edge of edges) {
    const isDefault = edge.default === true;
    const guarded = edge.when !== undefined && !isDefault;
    if (!guarded && !isDefault) continue;
    if (guarded) guardedNodes.add(edge.fromNode);
    const targets = targetsByNode.get(edge.fromNode) ?? new Set<string>();
    targets.add(edge.to);
    targetsByNode.set(edge.fromNode, targets);
  }
  const splits = new Set<string>();
  for (const node of guardedNodes) if ((targetsByNode.get(node)?.size ?? 0) > 1) splits.add(node);
  return splits;
}

export function analyzeExclusiveTopology(
  nodeIds: readonly string[],
  forwardAdj: ReadonlyMap<string, readonly string[]>,
  splitNodes: ReadonlySet<string>,
): ExclusiveTopology {
  const all = new Set<string>(nodeIds);
  for (const [from, tos] of forwardAdj) {
    all.add(from);
    for (const t of tos) all.add(t);
  }
  const preds = new Map<string, string[]>();
  for (const n of all) preds.set(n, []);
  for (const [from, tos] of forwardAdj) for (const t of new Set(tos)) preds.get(t)?.push(from);
  const splitArms = new Map<string, ReadonlySet<string>>();
  for (const s of splitNodes) splitArms.set(s, new Set(forwardAdj.get(s) ?? []));

  // Kahn topological order (sorted for determinism); cyclic nodes never become ready and are skipped.
  const indeg = new Map<string, number>();
  for (const n of all) indeg.set(n, preds.get(n)?.length ?? 0);
  const ready = [...all].filter((n) => indeg.get(n) === 0).sort();
  const context = new Map<string, BranchContext>();
  const mergeNodes = new Set<string>();
  const violations = new Map<string, "mixed" | "non-reconverging">();
  const edgeContext = (from: string, to: string): BranchContext => {
    const base = context.get(from) ?? [];
    return splitNodes.has(from) ? [...base, { split: from, arms: new Set([to]) }] : base;
  };
  while (ready.length > 0) {
    const n = ready.shift();
    if (n === undefined) break;
    const ps = preds.get(n) ?? [];
    if (ps.length === 0) context.set(n, []);
    else {
      const res = joinContexts(
        ps.map((p) => edgeContext(p, n)),
        splitArms,
      );
      if (res.kind === "violation") {
        violations.set(n, res.violation);
        context.set(n, edgeContext(ps[0], n)); // best effort so downstream analysis continues
      } else {
        context.set(n, res.context);
        if (res.kind === "exclusive") mergeNodes.add(n);
      }
    }
    for (const next of new Set(forwardAdj.get(n) ?? [])) {
      const d = (indeg.get(next) ?? 0) - 1;
      indeg.set(next, d);
      if (d === 0) {
        ready.push(next);
        ready.sort();
      }
    }
  }

  const conditional = new Set<string>();
  for (const [n, c] of context) if (c.length > 0) conditional.add(n);

  const leaves = [...context.keys()].filter((n) => (forwardAdj.get(n)?.length ?? 0) === 0).sort();
  let endExclusive = false;
  let endViolation: "mixed" | "non-reconverging" | undefined;
  if (leaves.length > 1) {
    const res = joinContexts(
      leaves.map((n) => context.get(n) ?? []),
      splitArms,
    );
    if (res.kind === "violation") endViolation = res.violation;
    else endExclusive = res.kind === "exclusive";
  }
  return endViolation === undefined
    ? { mergeNodes, conditional, violations, endExclusive }
    : { mergeNodes, conditional, violations, endExclusive, endViolation };
}

/** Build the `nodeId → declared-fact-names` map for a graph that has ALREADY passed
 * {@link validateDeliveryGraph} (every id/emit is well-formed by then). This is the same map the
 * validator builds internally for edge resolution; exported so a downstream consumer (the S1
 * compiler) derives it from ONE canonical place rather than re-deriving — and thus resolves edge
 * `from` endpoints identically (no drift). Nodes without a valid string id, and duplicate ids, are
 * skipped exactly as the validator does (first id wins). */
export function deliveryNodeFacts(graph: DeliveryGraphLike): Map<string, Set<string>> {
  const nodeFacts = new Map<string, Set<string>>();
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  for (const rawNode of nodes) {
    if (!isRecord(rawNode)) continue;
    const id = rawNode.id;
    if (typeof id !== "string" || id.length === 0 || nodeFacts.has(id)) continue;
    const facts = new Set<string>();
    if (Array.isArray(rawNode.emits)) {
      for (const rawFact of rawNode.emits) {
        if (isRecord(rawFact) && typeof rawFact.name === "string" && rawFact.name.length > 0) {
          facts.add(rawFact.name);
        }
      }
    }
    nodeFacts.set(id, facts);
  }
  return nodeFacts;
}

/** The minimal read surface {@link deliveryNodeFacts} / {@link resolveDeliveryFrom} need — a graph
 * with a `nodes` array. Kept structural so both the untyped request body and the generated
 * `DeliveryGraph` type satisfy it. */
export interface DeliveryGraphLike {
  readonly nodes?: unknown;
}

/** Resolve an edge `from` endpoint (`<nodeId>` or `<nodeId>.<fact>`) against a graph's node/fact map,
 * for a graph that has ALREADY passed {@link validateDeliveryGraph} (so the reference is known
 * resolvable and unambiguous). Returns the upstream `nodeId` and, when the `from` was qualified, the
 * referenced `fact`. Shares the exact disambiguation rule the validator uses (a node id may contain
 * dots; a fact name cannot), so the compiler builds the SAME DAG the validator checked — no drift. */
export function resolveDeliveryFrom(
  from: string,
  nodeFacts: ReadonlyMap<string, ReadonlySet<string>>,
): { nodeId: string; fact?: string } {
  const { nodeId, fact } = resolveFrom(from, nodeFacts);
  return fact !== undefined ? { nodeId, fact } : { nodeId };
}

/** A DETERMINISTIC canonical JSON serialization: object keys sorted recursively while ARRAY order is
 * preserved (object key order and insignificant whitespace are not semantic). Two byte-different-but-
 * equivalent encodings (reordered keys, reflowed whitespace) serialize identically, while any genuine
 * value difference still diverges. Shared single source of truth (issue #778 review): the dispatch
 * run-key hashes it and the compiler's `payload` disambiguator canonicalises with it, so neither can
 * drift from the other. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(",")}}`;
}

/** Issue #553: the AUTHORING-time completion-policy gate. Every `agent` node opens a PR (each cell is
 * provisioned with a PR-capable isolation envelope and its deterministic `feat/<node.id>` branch), so
 * each must say what happens to that PR: `agent.converge` (review only), `agent.merge` (converge then
 * merge), an explicit `agent.land: "none"` opt-out, or a downstream `connector` whose target is a
 * converge-enrollment target (`converge`/`converge-merge`/`merge-main`) fed by an edge from the node
 * (the canonical `agent → connector[converge-merge] → wait[pr, merged]` shape). A node with none of
 * these opens a PR nobody drives to merge (the #546 failure), so it is rejected LOUDLY rather than
 * silently defaulted.
 *
 * Deliberately NOT part of {@link validateDeliveryGraph}: it runs only at the authoring doors
 * (compile/stage/preview/library), so a graph that was already staged, compiled or is running before
 * this rule landed still dispatches and runs unchanged. Call it on a graph that already PASSED
 * `validateDeliveryGraph` (it relies on a well-formed node/edge set). */
export function completionPolicyErrors(graph: unknown): DeliveryGraphError[] {
  if (!isRecord(graph) || !Array.isArray(graph.nodes)) return [];
  const nodes: unknown[] = graph.nodes;
  const nodeFacts = deliveryNodeFacts(graph);
  // A converge connector enrolls exactly ONE PR: the one its effective binding selects. Mirror the
  // runtime `resolveConvergePr` (one canonical binding rule — explicit `<node>.<fact>` reference, a
  // literal `payload.pr`, or auto-binding of the single `pr`/sole bound fact) over SYMBOLIC values, so
  // only the producer actually selected is exempt (a literal PR, or an ambiguous multi-producer feed,
  // exempts nobody).
  const convergeConnectors = new Map<string, unknown>();
  for (const node of nodes) {
    if (!isRecord(node) || node.kind !== "connector" || typeof node.id !== "string" || !isRecord(node.connector)) continue;
    const target = node.connector.target;
    if (typeof target === "string" && isConvergeTarget(target.trim())) {
      convergeConnectors.set(node.id, isRecord(node.connector.payload) ? node.connector.payload.pr : undefined);
    }
  }
  const edges: unknown[] = Array.isArray(graph.edges) ? graph.edges : [];
  // An edge is a conditional branch only when it leaves a REAL exclusive split — the ONE
  // `exclusiveSplitNodes` interpretation the compiler also wires gateways from (a lone `default`, or
  // guarded + `default` edges converging on one target, always fire).
  const splitNodes = exclusiveSplitNodes(
    edges.flatMap((edge) =>
      isRecord(edge) && typeof edge.from === "string" && typeof edge.to === "string"
        ? [{ fromNode: resolveDeliveryFrom(edge.from, nodeFacts).nodeId, to: edge.to, when: edge.when, default: edge.default }]
        : [],
    ),
  );
  const bound = new Map<string, BoundFact[]>();
  for (const edge of edges) {
    if (!isRecord(edge) || typeof edge.from !== "string" || typeof edge.to !== "string") continue;
    if (!convergeConnectors.has(edge.to)) continue;
    // A CONDITIONAL edge (a `when` guard, or the `default` branch of a guarded split) only enrolls the PR on the branch it
    // guards; a sibling branch can bypass enrollment and leave the PR unmanaged. Enrollment must be
    // guaranteed, so only an unconditional edge exempts its producer (fail closed). It still COUNTS
    // toward the binding (at runtime its fact reaches the connector when its branch fires, making an
    // auto-bind ambiguous), so it is recorded but tagged and never itself exempts.
    const { nodeId, fact } = resolveDeliveryFrom(edge.from, nodeFacts);
    const conditional = (edge.when !== undefined || edge.default === true) && splitNodes.has(nodeId);
    if (fact === undefined) continue; // an un-faceted edge threads no bound fact at runtime
    const list = bound.get(edge.to) ?? [];
    list.push({ from: nodeId, name: fact, value: { producer: nodeId, conditional } });
    bound.set(edge.to, list);
  }
  const enrolledDownstream = new Set<string>();
  for (const [connectorId, payloadPr] of convergeConnectors) {
    const facts = bound.get(connectorId) ?? [];
    const selected = resolveConvergePr(payloadPr, facts);
    const hit = facts.find((b) => b.value === selected);
    // Only the agent's CANONICAL `pr` fact is the PR it opened; an alternate PR-valued fact (e.g.
    // `impl.otherPr`) enrolls some other PR and leaves the agent's own unmanaged (fail closed).
    if (hit && hit.name === "pr" && isRecord(hit.value) && hit.value.conditional !== true) enrolledDownstream.add(hit.from);
  }
  const errors: DeliveryGraphError[] = [];
  nodes.forEach((node, i) => {
    if (!isRecord(node) || node.kind !== "agent" || typeof node.id !== "string") return;
    const agent = isRecord(node.agent) ? node.agent : {};
    if (agent.converge === true || agent.merge === true || isNodeLandValue(agent.land)) return;
    if (enrolledDownstream.has(node.id)) return;
    errors.push({ path: `nodes[${i}].agent`, message: missingCompletionPolicyMessage(node.id), code: "missing-completion-policy" });
  });
  return errors;
}
