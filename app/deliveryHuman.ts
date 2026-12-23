// nano-workforce — the `human` delivery-graph node (ADR 0005, slice S3). A `human` node promotes
// ADR 0002's user-task+form machinery from an *exception* (something broke) to a *scheduled node* (a
// planned "now do X" stop that BLOCKS its dependents, is answerable by a human OR an agent — ADR 0046
// — is SLA-bounded so it nags and cannot silently wedge the graph, and can EMIT a typed fact its form
// captures which late-binds downstream). It is the emit-side of #263's emit-vs-poll dual: a *human*
// emitter is the same shape as an automated one (the `capability`/`pr` probe's `resolvedArtifact`
// bind), which is what unifies human and automated steps in one graph.
//
// This module owns the PURE, side-effect-free machinery the compiler (S1, author-time) and the
// runner (S4, runtime) reuse — it never itself creates a user task or completes one. Execution stays
// engine-native (Decision 2): the human node's body is the deployed `delivery-human` `bpmn:userTask`
// (`resources/processes/delivery-human.bpmn`, an SLA-bounded scheduled user task), completion routes
// through the ONE canonical completer (`completeEscalationAsAgent`/`completeEscalationAsHuman`,
// `app/agentCompletion.ts`) because `DELIVERY_HUMAN_ELEMENT` is registered in
// `ESCALATION_TASK_ELEMENTS`, and the emitted fact threads downstream via the #289 brief-appender /
// bound-output pattern (`renderResolvedDepsBrief` / the `caps-resolved` → `appendPrompt` recipe).
//
// The three pure concerns:
//   1. FORM RESOLUTION — specific-else-generic (Decision 4): an explicit `human.formKey` on the node,
//      else a form SELECTED by node category (derived from the node's typed emits), else a GENERIC
//      fallback form that STILL captures a typed emitted fact — so every human node can emit even with
//      no bespoke form. A runtime agent-form-router is a GATED exception: it fires ONLY when a node
//      activates with no statically resolvable form (multiple heterogeneous emits, no explicit/bespoke
//      form), never in the common path — the same "deterministic default, agent judgment as the escape
//      hatch" grain as the capability probe's empirical verifier.
//   2. TYPED EMIT — validate + coerce the completed form output against the node's declared `emits[]`
//      (Decision 3/4 — binds are validated, not stringly), producing the typed facts the node hands
//      forward. A "click done" node declares no emits — the degenerate no-emit case.
//   3. LATE-BINDING — render the emitted facts into a downstream node's brief (`renderHumanEmitBrief`,
//      mirroring `renderResolvedDepsBrief`) and into a qualified bind map keyed `<nodeId>.<fact>`
//      (`humanEmitBind`, mirroring the probe `bind`) so a downstream `capability`/`npm`/`pr` edge
//      binds and pins exactly the value the human handed forward.
import type { EngineClient } from "@nanobpm/urban";
import type { DeliveryFact, DeliveryNodeHuman } from "../nano-generated/api-io.d.ts";
import { DELIVERY_FACT_TYPES, type DeliveryFactType, FACT_NAME_MAX_LENGTH, FACT_NAME_PATTERN } from "./deliveryGraph.ts";
import { redactFreeText } from "./redactText.ts";

/** The single BPMN `bpmn:userTask` element id every `human` delivery-graph node schedules its work
 *  as (`resources/processes/delivery-human.bpmn`). One reusable engine-native body, instantiated once
 *  per human node (mirroring the one `readiness-gate` process instantiated per `wait` node). It is
 *  registered in `ESCALATION_TASK_ELEMENTS` (`app/agentCompletion.ts`) so a human OR an agent
 *  (ADR 0046) can complete it through the ONE canonical `complete-user-task` / `agent-complete` door,
 *  and in `USER_TASK_KIND_LABELS` (`app/userTasks.ts`) so it surfaces on the Tasks inbox. */
export const DELIVERY_HUMAN_ELEMENT = "delivery-human-task";

/** True for any user-task element id a delivery-graph `human` node schedules. The S3 static body
 *  (`delivery-human.bpmn`) uses the bare `delivery-human-task` id, but the S4 compiler INLINES the
 *  human body once per node into the one-shot process (embedded sub-processes, so each node gets its own
 *  node-local scope rather than one shared static instance), giving each a
 *  UNIQUE convention id `delivery-human-task__<element>` (and its bounded-timeout escalation twin
 *  `delivery-human-task__<element>__esc`). Exact-membership routing on the bare id would drop these, so
 *  every surface that recognises a delivery human task (completion routing in `agentCompletion.ts`, the
 *  Tasks-inbox label in `userTasks.ts`) matches through THIS one predicate — the single source of truth
 *  for the id convention, so the compiler's id form and the routers can never drift apart. */
export function isDeliveryHumanElement(elementId: string): boolean {
  return elementId === DELIVERY_HUMAN_ELEMENT || elementId.startsWith(`${DELIVERY_HUMAN_ELEMENT}__`);
}

/** Issue #1916: the ONE shared human-node cell (`resources/processes/delivery-human.bpmn`). Every compiled
 *  `human` node calls it (`<el>_humanCell`), so every human node's task parks on the bare
 *  {@link DELIVERY_HUMAN_ELEMENT} inside its OWN child instance. */
export const DELIVERY_HUMAN_PROCESS_ID = "delivery-human";

/** The per-node canonical task id (`delivery-human-task__<element>`) — the key `human_labels` is stamped
 *  under and the id a graph compiled before issue #1916 inlined. A resolved shared-cell task maps onto it,
 *  so every label/question/phase lookup reads ONE key whether the node runs in the cell or inline. */
export function deliveryHumanNodeTaskId(nodeElement: string): string {
  return `${DELIVERY_HUMAN_ELEMENT}__${nodeElement}`;
}

/** A compiled node element id (`n0`, `n12`, …) — the shape `nodeElement` must carry to be trusted. */
const NODE_ELEMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Which graph node a delivery-human user task belongs to (issue #1916). */
export type DeliveryHumanTaskResolution =
  | {
      ok: true;
      /** `cell` — the bare task in a shared `delivery-human` child; `inlined` — a pre-#1916 per-node task. */
      source: "cell" | "inlined";
      /** The per-node canonical id ({@link deliveryHumanNodeTaskId}, or the inlined id verbatim). */
      nodeTaskId: string;
      /** The authored node id, when the cell carries it (`null` for an inlined task). */
      nodeId: string | null;
      /** The instance that OWNS the node — the calling graph instance for a cell task (its parent), the
       *  task's own instance for an inlined one. Labels and the subject resolve against THIS instance, so a
       *  node id repeated under different parents never resolves to the wrong graph. */
      callerInstanceKey: string;
      /** The node's resolved form key, as the caller passed it to the cell (`null` when not carried). */
      formKey: string | null;
    }
  | { ok: false; reason: string };

/** The engine reads {@link resolveDeliveryHumanTask} needs. */
export type DeliveryHumanLookupEngine = Pick<EngineClient, "searchVariables" | "searchProcessInstances">;

/** The label a delivery-human task carries when its node cannot be resolved: it is still SHOWN (never
 *  hidden), but its completion is refused — a node is never guessed. */
export const UNRESOLVED_DELIVERY_HUMAN_QUESTION =
  "A delivery-graph human step is waiting, but its graph node could not be resolved (no node id or calling graph instance on the task). Completing it is refused until it resolves; check the graph run.";

function decodeStringVar(row: { value: string; isTruncated?: boolean } | undefined): string | null {
  if (!row || row.isTruncated) return null;
  try {
    const v: unknown = JSON.parse(row.value);
    return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
  } catch {
    return null;
  }
}

/** THE single lookup from a delivery-human user task to its graph node (issue #1916) — used by the Tasks
 *  inbox (labels, question, form, subject), the run phase pill and the completion door, so none repeats
 *  it. Returns `null` when `elementId` is not a delivery-human task at all.
 *
 *   • A pre-#1916 INLINED task (`delivery-human-task__<el>[__esc…]`) resolves from its id — graphs already
 *     running keep working.
 *   • A shared-cell task (the bare `delivery-human-task`) resolves from the child instance's root
 *     `nodeElement`/`nodeId`/`formKey` inputs plus its PARENT instance. A missing `nodeElement` or parent
 *     yields `{ ok: false }` — the caller shows a fallback label and refuses completion; it never guesses.
 *  Engine read errors propagate (the caller fails closed). */
export async function resolveDeliveryHumanTask(
  engine: DeliveryHumanLookupEngine,
  task: { elementId: string; processInstanceKey: string | number | null | undefined },
): Promise<DeliveryHumanTaskResolution | null> {
  const { elementId } = task;
  if (!isDeliveryHumanElement(elementId)) return null;
  const pik = task.processInstanceKey == null ? "" : String(task.processInstanceKey).trim();
  if (elementId !== DELIVERY_HUMAN_ELEMENT) {
    if (!pik) return { ok: false, reason: "the task carries no process instance" };
    return { ok: true, source: "inlined", nodeTaskId: elementId, nodeId: null, callerInstanceKey: pik, formKey: null };
  }
  if (!pik) return { ok: false, reason: "the shared-cell task carries no process instance" };
  const read = async (name: string): Promise<string | null> =>
    decodeStringVar((await engine.searchVariables({ processInstanceKey: pik, scopeKey: pik, name })).find((r) => r.name === name));
  const [nodeElement, nodeId, formKey, instances] = await Promise.all([
    read("nodeElement"),
    read("nodeId"),
    read("formKey"),
    engine.searchProcessInstances({ processInstanceKeys: [pik] }),
  ]);
  if (nodeElement === null || !NODE_ELEMENT_PATTERN.test(nodeElement)) return { ok: false, reason: `delivery-human cell ${pik} carries no node element` };
  const self = instances.find((i) => String(i.processInstanceKey) === pik);
  const parent = self?.parentProcessInstanceKey == null ? "" : String(self.parentProcessInstanceKey).trim();
  if (!parent) return { ok: false, reason: `delivery-human cell ${pik} has no calling graph instance` };
  return { ok: true, source: "cell", nodeTaskId: deliveryHumanNodeTaskId(nodeElement), nodeId, callerInstanceKey: parent, formKey };
}

/** The id suffix the S4 compiler appends for a service node's bounded-timeout escalation TWIN user task
 *  (`delivery-human-task__<el>__esc`). */
export const DELIVERY_ESCALATION_TWIN_SUFFIX = "__esc";

/** The id suffix for an `agent` node's producer-contract escalation TWIN (`…__contract`). */
export const DELIVERY_CONTRACT_TWIN_SUFFIX = "__contract";

/** The KIND marker the S4 compiler appends to a `wait` gate's bounded-timeout escalation twin
 *  (`delivery-human-task__<el>__esc__wait`). A wait-gate escalation has NO retry semantics — its
 *  resolution is "supply the awaited value and continue", never "re-run the probe loop" — so the
 *  compiler renders the select-less {@link GENERIC_HUMAN_FORM} for it, NOT the retry-capable
 *  {@link ESCALATION_FORM} a service-node `__esc`/`__contract` twin renders. The bare `__esc` suffix is
 *  shared by both kinds, so a form inferred from the suffix ALONE misclassifies the wait gate as
 *  retryable (the #461 Tasks-inbox `form_key` fallback then renders a bogus "Retry this step" that the
 *  wait process silently ignores). Stamping the kind into the id lets {@link escalationFormId} DERIVE
 *  the compiled form from the id — no separate node-kind registry to drift (PR #863 review,
 *  app/agentCompletion.ts:186). */
export const DELIVERY_WAIT_ESCALATION_KIND_MARKER = "__wait";

/** The full id suffix of a `wait` gate's bounded-timeout escalation twin (`__esc` + the `__wait` kind
 *  marker). */
export const DELIVERY_WAIT_ESCALATION_TWIN_SUFFIX = `${DELIVERY_ESCALATION_TWIN_SUFFIX}${DELIVERY_WAIT_ESCALATION_KIND_MARKER}`;

/** Issue #1020: the id suffix of an agent node's NON-cancelling queue-wait / capacity alert
 *  (`delivery-human-task__<el>__esc__queue`). Like the wait twin it has no retry path (the queued job is
 *  left untouched; the operator only acknowledges), so it renders the select-less GENERIC_HUMAN_FORM. */
export const DELIVERY_QUEUE_ESCALATION_TWIN_SUFFIX = `${DELIVERY_ESCALATION_TWIN_SUFFIX}__queue`;

/** True for a delivery-graph SERVICE-node escalation TWIN user task — the bounded-timeout `__esc` twin
 *  or an agent's producer-contract `__contract` twin — as opposed to a plain per-node human task
 *  (`delivery-human-task__<el>`). Unlike that per-node human task, which renders a DIFFERENT form per
 *  node (and so has no single static completion contract — left unvalidated, `ESCALATION_FORM_BY_ELEMENT`
 *  deliberately omits it), a twin ALWAYS renders a FIXED escalation form — the retry-capable
 *  {@link ESCALATION_FORM} (a strict superset of {@link GENERIC_HUMAN_FORM}: same `value`, an optional
 *  note field (`escalationNote` on the escalation form, `note` on the generic human form), PLUS
 *  the `decision` select) or the select-less generic form — so its completion variables CAN be validated
 *  against `ESCALATION_FORM`'s contract (no required fields, so the generic-form twins never false-reject;
 *  only a present-but-invalid `decision` is rejected). Matched on the convention suffix — single source of
 *  truth with the compiler's `escalationTaskElement`/`contractEscalationTaskElement` builders — requiring
 *  a NON-EMPTY `<el>` between prefix and suffix so the bare per-node base of a node literally named
 *  `esc`/`contract` (`delivery-human-task__esc`) is not misread as a twin. (A node id MAY itself end in
 *  `__esc` — `NODE_ID_PATTERN` allows it — so the twin of node `foo` and the base of a node named
 *  `foo__esc` collide on one id; validating that rare base against the superset escalation form is
 *  harmless, since the form has no required fields and only constrains a `decision` such a base never
 *  sets to an out-of-range value through its own select-less form.) */
export function isDeliveryEscalationTwin(elementId: string): boolean {
  const prefix = `${DELIVERY_HUMAN_ELEMENT}__`;
  if (!elementId.startsWith(prefix)) return false;
  for (const suffix of [DELIVERY_WAIT_ESCALATION_TWIN_SUFFIX, DELIVERY_QUEUE_ESCALATION_TWIN_SUFFIX, DELIVERY_ESCALATION_TWIN_SUFFIX, DELIVERY_CONTRACT_TWIN_SUFFIX]) {
    if (elementId.endsWith(suffix) && elementId.length > prefix.length + suffix.length) return true;
  }
  return false;
}

/** True for a `wait` gate's bounded-timeout escalation twin specifically (`…__esc__wait`) — the twin
 *  kind that renders the select-less {@link GENERIC_HUMAN_FORM} (no retry path), as opposed to a
 *  service-node `__esc`/`__contract` twin, which renders the retry-capable {@link ESCALATION_FORM}.
 *  This is the discriminator {@link escalationFormId} uses to DERIVE the compiled form from the id. */
export function isDeliveryWaitEscalationTwin(elementId: string): boolean {
  const prefix = `${DELIVERY_HUMAN_ELEMENT}__`;
  return (
    elementId.startsWith(prefix) &&
    elementId.endsWith(DELIVERY_WAIT_ESCALATION_TWIN_SUFFIX) &&
    elementId.length > prefix.length + DELIVERY_WAIT_ESCALATION_TWIN_SUFFIX.length
  );
}

/** True for an agent node's queue-wait capacity alert twin (`…__esc__queue`, issue #1020) — like the
 *  wait twin, it renders the select-less {@link GENERIC_HUMAN_FORM}. */
export function isDeliveryQueueEscalationTwin(elementId: string): boolean {
  const prefix = `${DELIVERY_HUMAN_ELEMENT}__`;
  return (
    elementId.startsWith(prefix) &&
    elementId.endsWith(DELIVERY_QUEUE_ESCALATION_TWIN_SUFFIX) &&
    elementId.length > prefix.length + DELIVERY_QUEUE_ESCALATION_TWIN_SUFFIX.length
  );
}

/** Strip the trailing escalation-twin suffix (`__esc`, the wait-gate `__esc__wait`, or `__contract`)
 *  to recover the base per-node element id (`delivery-human-task__<el>`). The `__esc__wait` kind marker
 *  MUST be stripped before the bare `__esc` (it ends in `__esc`, so stripping `__esc` first would leave
 *  a dangling `__wait`). A non-twin id is returned unchanged. Single source of truth for the strip so
 *  every "resolve the twin to its base node" lookup agrees on the suffix set. */
export function stripDeliveryEscalationTwinSuffix(elementId: string): string {
  return elementId.replace(/__(esc__wait|esc__queue|esc|contract)$/, "");
}

/** The read-model "Decision context" for a parked delivery-graph `human` node (issue #772). The Tasks
 *  surface renders the deployed `.form` against EMPTY data (it seeds no task-local variables), so the
 *  node's instruction cannot reach the operator through the form's readonly `prompt` field — it must
 *  arrive through the read-model `question` column, exactly like every other escalation kind. The run
 *  row already stamps each human node's instruction label in `human_labels` (`buildHumanLabels`), keyed
 *  by the node's base user-task element id (`delivery-human-task__<node>`); the bounded-timeout
 *  escalation twin parks on the `…__esc` variant. A node id may itself legitimately END in `__esc`
 *  (`deliveryGraph.ts` NODE_ID_PATTERN allows it), so the twin-suffix strip is a FALLBACK, not the
 *  first probe: look up the EXACT reported element id first (a real `…__esc` human node stores its
 *  label under that exact key), and only then the `__esc`-stripped base (the bounded-timeout twin,
 *  whose exact id is never stamped, resolves to its real node's label). Returns a static fallback when
 *  no label is stored so a parked step is never left with a blank panel.
 *
 *  The fallback is deliberately node-NEUTRAL ("…delivery-graph step…", not "…human step…"): only
 *  real `human` nodes are stamped into `human_labels`, but `isDeliveryHumanElement` (and hence this
 *  helper's caller) also matches the `__esc`/`__contract` escalation twins that BOUNDED `agent`/`wait`/
 *  `connector` nodes schedule — those carry no stored label and would otherwise be mislabeled as a
 *  "human step". A found label is always a real human node's instruction; the fallback must read true
 *  for both an untracked human run AND a non-human escalation twin. */
export function deliveryHumanContextQuestion(
  humanLabels: Record<string, string> | undefined,
  elementId: string,
  livePrompt?: string | null,
): string {
  const labels = humanLabels ?? {};
  const base = stripDeliveryEscalationTwinSuffix(elementId);
  const label = (labels[elementId] ?? labels[base] ?? "").trim();
  return label || (livePrompt ?? "").trim() || "A scheduled delivery-graph step is waiting to be completed.";
}

/** Whether a parked delivery task needs its LIVE engine prompt for the "Decision context": an
 *  `__esc`/`__contract` escalation twin of a bounded agent/wait/connector node has no stamped
 *  `human_labels` entry, so without the compiler's per-task `prompt` (node, reported status, missing
 *  emits, the agent's own report/question/transcript, and how to resolve) the operator saw only the
 *  static fallback — the "no actionable information" escalations of instance 171774. A real human
 *  node (or its `__esc` twin) keeps its authored instruction label. */
export function needsLiveDeliveryPrompt(humanLabels: Record<string, string> | undefined, elementId: string): boolean {
  if (!/__(esc__wait|esc__queue|esc|contract)$/.test(elementId)) return false;
  const labels = humanLabels ?? {};
  const base = stripDeliveryEscalationTwinSuffix(elementId);
  return !(labels[elementId] ?? labels[base] ?? "").trim();
}

/** Decode a `prompt` variable as the engine's variable search reports it (a JSON-encoded value) into
 *  plain text; `null` for an absent, non-string, or truncated preview (never show a clipped prompt as
 *  if it were whole — the caller falls back).
 *
 *  The decoded text is REDACTED ({@link redactFreeText}) before it is returned: the escalation prompt
 *  embeds agent-controlled `summary`/`question`/`error`/`transcriptUrl` (the compiler's report
 *  sentence), and the caller persists the result as the operator-facing `user_tasks.question`. An
 *  agent report can carry a token-bearing URL or a credential copied into its report, so this path
 *  redacts exactly like the static `human_labels` instruction (which `buildHumanLabels` runs through
 *  `redactFreeText`, issue #778) — never store a live prompt raw (issue #863 review). */
export function decodeLivePrompt(row: { value: string; isTruncated?: boolean } | undefined): string | null {
  if (!row || row.isTruncated) return null;
  try {
    const v: unknown = JSON.parse(row.value);
    return typeof v === "string" && v.trim() ? redactFreeText(v.trim()) : null;
  } catch {
    return null;
  }
}

/** The clickable link for a parked delivery-graph `human` node's Tasks-inbox row (issue #813): the
 *  first `http(s)` URL embedded in the node's stored instruction, or `null` when it names none. The
 *  Tasks page renders the "Decision context" as PLAIN, non-clickable text (a `detail.fields` entry),
 *  and links only through the http(s)-gated `subject_url` `linkField` — so an author who wants the
 *  operator to have a clickable link (e.g. the PR to review) writes the URL into the node prompt and
 *  this lifts it onto `subject_url`. Uses the SAME exact-then-`__esc`-stripped lookup as the context
 *  question so the twin escalation task resolves to its real node's instruction. Returns `null` (not a
 *  fabricated link) when no URL is present, preserving today's linkless behaviour. */
export function deliveryHumanContextUrl(
  humanLabels: Record<string, string> | undefined,
  elementId: string,
): string | null {
  const labels = humanLabels ?? {};
  const base = stripDeliveryEscalationTwinSuffix(elementId);
  const instruction = labels[elementId] ?? labels[base] ?? "";
  const url = firstHttpUrl(instruction);
  // The stored `human_labels` are display-REDACTED (`redactFreeText` in `buildHumanLabels`): a URL that
  // carried a credential — `//user:pass@` userinfo, or a `?query`/`#fragment` (which can hide a signed/
  // authenticating token) — has that component collapsed to the `***` sentinel (`//***@`, `?***`, `#***`).
  // Lifting such an altered URL onto `subject_url` would publish a DIFFERENT, broken link (a truncated
  // query changes the referenced resource; a signed URL becomes unusable). We cannot recover the real URL
  // here — the raw prompt is deliberately NOT stored (issue #778) — so decline to link rather than silently
  // publishing a redaction-mangled one. A URL with no credential component is untouched by redaction and
  // links faithfully (issue #813 review). Callers wanting a clickable link should embed a credential-free
  // URL in the prompt.
  return url !== null && urlBearsRedactionMarker(url) ? null : url;
}

/** The `***` sentinel {@link redactFreeText}/`redactString` leaves where it collapsed a URL's credential
 *  span — `//***@` (userinfo), `?***` (query), `#***` (fragment). Its presence in an extracted URL means
 *  redaction ALTERED the link, so it must not be published as a `subject_url` (issue #813 review). */
const URL_REDACTION_MARKER = /\/\/\*\*\*@|[?#]\*\*\*/;

function urlBearsRedactionMarker(url: string): boolean {
  return URL_REDACTION_MARKER.test(url);
}

const URL_TRAILING_CLOSERS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

const URL_TRAILING_PUNCTUATION = ".,;:!?'\"";

/** Trim trailing prose punctuation a URL commonly picks up when embedded in a sentence (`.,;:!?'"` and
 *  a wrapping `)`/`]`/`}`), WITHOUT corrupting a URL that legitimately ends in a closing bracket. A
 *  closing bracket is only stripped when it is UNBALANCED within the URL (a prose wrapper, e.g. the `)`
 *  in "see (https://x/y)"); a balanced pair — e.g. Wikipedia `…/Foo_(disambiguation)` — is part of the
 *  URL and preserved, so the persisted link isn't truncated into a broken one. Bracket balance is
 *  tracked in running per-pair counts (seeded by one linear scan, then decremented as trailing closers
 *  are stripped) so the whole trim is a single O(n) pass — NOT the prior re-`split()`-the-prefix-each-
 *  step quadratic (issue #813 review). */
function trimUrlTrailingPunctuation(url: string): string {
  const opens: Record<string, number> = { "(": 0, "[": 0, "{": 0 };
  const closes: Record<string, number> = { ")": 0, "]": 0, "}": 0 };
  for (const ch of url) {
    if (ch in opens) opens[ch] += 1;
    else if (ch in closes) closes[ch] += 1;
  }
  let end = url.length;
  while (end > 0) {
    const ch = url[end - 1];
    const opener = URL_TRAILING_CLOSERS[ch];
    if (opener !== undefined) {
      // `opens`/`closes` reflect url[0:end]; only trailing closers are ever removed below, so they stay
      // accurate. Balanced (opener count ≥ closer count) → the bracket belongs to the URL; stop.
      if (opens[opener] >= closes[ch]) break;
      closes[ch] -= 1;
      end -= 1;
      continue;
    }
    if (URL_TRAILING_PUNCTUATION.includes(ch)) {
      end -= 1;
      continue;
    }
    break;
  }
  return url.slice(0, end);
}

/** Extract the first `http(s)` URL from free text, trimming trailing sentence punctuation/brackets a
 *  prose author commonly appends (`).,;` etc.) so the link resolves — but preserving a bracket that is
 *  BALANCED within the URL (e.g. Wikipedia `…_(technology)`), so a valid URL is never truncated into a
 *  broken task link. An apostrophe is a valid URL sub-delimiter (RFC 3986 §2.2), so it is allowed WITHIN
 *  the URL and only stripped when trailing (a prose quote closer) by `trimUrlTrailingPunctuation` — the
 *  same way a wrapping `)` is handled — so a link such as `…/It's_a_Wonderful_Life` is not truncated at
 *  the apostrophe (issue #813 review). The scheme match is case-insensitive (RFC 3986 schemes are
 *  case-insensitive). Returns `null` when none. */
export function firstHttpUrl(text: string | undefined | null): string | null {
  if (typeof text !== "string") return null;
  const match = text.match(/https?:\/\/[^\s<>"`]+/i);
  if (!match) return null;
  return trimUrlTrailingPunctuation(match[0]) || null;
}

/** The GENERIC fallback form (Decision 4, step 3): captures ONE typed value into the node's single
 *  declared emitted fact, so a human node with no explicit/category form can STILL emit downstream. */
export const GENERIC_HUMAN_FORM = "delivery-human-generic";

/** The bounded service-node ESCALATION form (retry-node resolution): like the generic form plus the
 *  `decision` Resolution select (Continue / Retry this step). Kept SEPARATE from {@link GENERIC_HUMAN_FORM}
 *  — that form is shared with plain scheduled human steps and wait-gate escalations, which have no
 *  retry semantics and never read `decision`, so the select must not render there. */
export const ESCALATION_FORM = "delivery-escalation";

/** The "click done" category form: a degenerate no-emit acknowledgement ("now do X" → done). */
export const HUMAN_ACK_FORM = "delivery-human-ack";

/** The manual-publish category form: captures a `resolvedArtifact` (`pkg@version`) — the motivating
 *  case where a human hands a just-published version forward to a downstream `capability`/`npm`/`pr`
 *  edge. */
export const HUMAN_PUBLISH_FORM = "delivery-human-publish";

/** A human node's derived CATEGORY — a coarse classification of what the node emits, used to SELECT a
 *  bespoke form (Decision 4, step 2) without the author naming one. Derived from the node's typed
 *  `emits[]` so the same typed-fact declaration that drives late-binding also drives form selection —
 *  one source of truth, no second author-facing knob (the frozen S0 `human` config carries only
 *  `formKey`/`prompt`). `null` ⇒ no bespoke category form applies (fall through to generic/router). */
export type HumanNodeCategory = "ack" | "publish";

/** Category → its bespoke form. Kept as the single source of truth for "which form a category selects"
 *  so {@link resolveHumanForm} and any preview/compile step agree. */
export const HUMAN_CATEGORY_FORMS: Readonly<Record<HumanNodeCategory, string>> = {
  ack: HUMAN_ACK_FORM,
  publish: HUMAN_PUBLISH_FORM,
};

/** How a human node's form was resolved. `explicit` — the node named a `human.formKey`; `category` —
 *  a form was selected by the node's derived category; `generic` — the typed-emit-capturing fallback;
 *  `agent-router` — NOTHING statically resolved, so a runtime agent must pick/assemble one (the gated
 *  exception). */
export type HumanFormSource = "explicit" | "category" | "generic" | "agent-router";

/** The resolved form for a human node (Decision 4). `formKey` is the `.form` to attach — `null` ONLY
 *  for `agent-router`, where the runtime supplies it. `category` records the derived category when one
 *  applied. `reason` is a human-readable one-liner for the compiled preview. */
export interface HumanFormResolution {
  readonly source: HumanFormSource;
  readonly formKey: string | null;
  readonly category: HumanNodeCategory | null;
  readonly emits: readonly DeliveryFact[];
  readonly reason: string;
}

/** A typed fact a completed human node hands forward — its declared `name`/`type` plus the validated,
 *  canonically-serialised `value` (a string, like the probe `bind`, so it threads uniformly into
 *  prompts, messages, and qualified bind maps). */
export interface BoundFact {
  readonly name: string;
  readonly type: DeliveryFactType;
  readonly value: string;
}

/** The outcome of binding a completed form's output to a node's declared emits: the typed `facts` in
 *  declaration order plus any path-qualified `errors` (a missing/ill-typed declared fact). An empty
 *  `emits` yields `{ facts: [], errors: [] }` — the degenerate no-emit "click done" case. */
export interface HumanEmitResult {
  readonly facts: readonly BoundFact[];
  readonly errors: readonly string[];
}

/** Narrow an untyped value to a plain object so its fields can be read defensively. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when `value` is one of the closed set of delivery fact types (a type guard, so the pure
 *  form/emit logic narrows without an `as` assertion). */
function isDeliveryFactType(value: unknown): value is DeliveryFactType {
  return typeof value === "string" && DELIVERY_FACT_TYPES.some((t) => t === value);
}

/** Normalise a human node's `emits[]` to the well-formed, typed declarations, dropping anything the
 *  S0 validator would already have rejected (a non-record entry, a blank name, a name that is not a
 *  dot-free identifier within the 128-char cap, a duplicate name, or an unknown type) so the pure
 *  form/emit logic never trips on a malformed declaration — the graph is validated upstream by
 *  `validateDeliveryGraph`, this is defence in depth. Fact-name pattern/length are the SAME canonical
 *  constants the validator enforces (`FACT_NAME_PATTERN`/`FACT_NAME_MAX_LENGTH`), so a dotted /
 *  over-long / duplicate name can't slip through here and make `<nodeId>.<fact>` binding ambiguous. */
export function normalizeEmits(node: Pick<DeliveryNodeHuman, "emits">): DeliveryFact[] {
  const raw = node.emits;
  if (!Array.isArray(raw)) return [];
  const facts: DeliveryFact[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const name = entry.name;
    const type = entry.type;
    if (typeof name !== "string" || name.length === 0) continue;
    if (name.length > FACT_NAME_MAX_LENGTH || !FACT_NAME_PATTERN.test(name)) continue;
    if (seen.has(name)) continue;
    if (!isDeliveryFactType(type)) continue;
    seen.add(name);
    facts.push({ name, type, ...(typeof entry.description === "string" ? { description: entry.description } : {}) });
  }
  return facts;
}

/** Derive a human node's CATEGORY from its typed emits (Decision 4, step 2), or `null` when no bespoke
 *  category form applies:
 *   - `ack` — the node emits NOTHING (a "click done" acknowledgement).
 *   - `publish` — the node emits EXACTLY ONE `artifact` fact (a `pkg@version` handle — the manual-
 *     publish-hands-a-version-forward case), which the bespoke publish form captures as a
 *     `resolvedArtifact`. A lone `version` (a BARE version, e.g. `1.4.0`) does NOT map here: the
 *     publish form captures a `pkg@version` into `resolvedArtifact`, which fails `version` coercion in
 *     {@link bindHumanEmits} — so a single `version` falls through to the generic single-value form
 *     (which captures a bare `value`, validated against the `version` type).
 *   - `null` — a single non-artifact scalar/url/version fact (the generic fallback captures it), OR
 *     two-or-more facts (no bespoke or generic single-value form can hold them → the agent-router
 *     territory).
 *  Kept coarse ON PURPOSE: bespoke category forms are a deterministic convenience, not an open
 *  taxonomy; anything they don't cover falls through to the generic fallback or the gated router. */
export function deriveHumanCategory(emits: readonly DeliveryFact[]): HumanNodeCategory | null {
  if (emits.length === 0) return "ack";
  if (emits.length === 1 && emits[0].type === "artifact") return "publish";
  return null;
}

/** Resolve which form a human node uses, specific-else-generic (ADR 0005 Decision 4). Preference:
 *    1. `explicit`     — the node carries a non-blank `human.formKey`.
 *    2. `category`     — the node's derived category selects a bespoke form ({@link deriveHumanCategory}).
 *    3. `generic`      — the node emits ≤1 fact, captured by the generic typed-emit fallback form.
 *    4. `agent-router` — NOTHING statically resolved (≥2 heterogeneous emits, no explicit/bespoke
 *                        form): a runtime agent must pick/assemble a form. This is the GATED escape
 *                        hatch — it fires ONLY here, never in the common path.
 *  Pure and total (never throws): the graph is shape/semantic-validated upstream, and malformed emits
 *  are normalised away, so this always returns a resolution. Author-time callers (the S1 compiler)
 *  attach `formKey` deterministically so the resolved form is visible in the preview; only the
 *  `agent-router` case defers to runtime. */
export function resolveHumanForm(node: Pick<DeliveryNodeHuman, "emits" | "human">): HumanFormResolution {
  const emits = normalizeEmits(node);
  const explicit = node.human?.formKey;
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return {
      source: "explicit",
      formKey: explicit.trim(),
      category: null,
      emits,
      reason: `explicit form "${explicit.trim()}" attached on the node`,
    };
  }
  const category = deriveHumanCategory(emits);
  if (category !== null) {
    return {
      source: "category",
      formKey: HUMAN_CATEGORY_FORMS[category],
      category,
      emits,
      reason:
        category === "ack"
          ? "no emitted fact — the generic acknowledgement (click-done) form"
          : `emits a single ${emits[0].type} fact — the manual-publish form (captures a resolvedArtifact)`,
    };
  }
  if (emits.length <= 1) {
    return {
      source: "generic",
      formKey: GENERIC_HUMAN_FORM,
      category: null,
      reason: `emits a single ${emits[0].type} fact — the generic typed-emit fallback form`,
      emits,
    };
  }
  return {
    source: "agent-router",
    formKey: null,
    category: null,
    emits,
    reason:
      `emits ${emits.length} typed facts and carries no explicit/bespoke form — no static form can ` +
      "capture them, so a runtime agent-form-router must assemble one (the gated exception)",
  };
}

/** True when a human node resolves to the gated runtime agent-form-router — i.e. nothing statically
 *  resolved. A thin predicate over {@link resolveHumanForm} so callers can branch without re-deriving. */
export function needsAgentFormRouter(node: Pick<DeliveryNodeHuman, "emits" | "human">): boolean {
  return resolveHumanForm(node).source === "agent-router";
}

/** The canonical form-field keys a bespoke/generic form captures its single typed value under, tried
 *  (in addition to the fact's own name) when binding a single-fact node's output. The generic form
 *  captures `value`; the publish form captures `resolvedArtifact`. */
const CANONICAL_VALUE_KEYS = ["resolvedArtifact", "value"] as const;

/** The ONE accepted shape of a bare version string (an optional `v` then a digit-led `[\w.+-]` run,
 *  e.g. `1.4.0`, `v2.0.0-rc.1`). The single source of truth shared by the `version` fact type AND the
 *  version segment of an `artifact` handle — so a `pkg@version` artifact validates its version the
 *  same way a bare `version` does, with no second notion of "valid version" to drift. */
const VERSION_PATTERN = /^v?\d[\w.+-]*$/;

/** Coerce + validate one raw form value against a declared fact type, returning the canonical string
 *  serialisation or an error message. Typed so a bind is validated, not stringly (Decision 3/4): an
 *  `artifact` must be `pkg@version` (with a well-formed version segment), a `version` a bare version, a
 *  `url` a parseable location, a `number` finite, a `boolean` a real boolean. */
function coerceFactValue(type: DeliveryFactType, raw: unknown): { value: string } | { error: string } {
  switch (type) {
    case "string": {
      if (typeof raw !== "string" || raw.trim() === "") return { error: "expected a non-empty string" };
      // Return the trimmed value, mirroring the other string-like types (version/artifact/url) so the
      // canonical serialisation does not depend on incidental surrounding whitespace.
      return { value: raw.trim() };
    }
    case "number": {
      const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
      if (!Number.isFinite(n)) return { error: "expected a finite number" };
      return { value: String(n) };
    }
    case "boolean": {
      if (typeof raw === "boolean") return { value: String(raw) };
      // Trim before validating, mirroring the other string-like types (version/artifact/url) so a
      // boolean captured via the generic textfield (e.g. " true ") is not needlessly brittle.
      const trimmed = typeof raw === "string" ? raw.trim() : raw;
      if (trimmed === "true" || trimmed === "false") return { value: trimmed };
      return { error: "expected a boolean (true/false)" };
    }
    case "version": {
      if (typeof raw !== "string" || !VERSION_PATTERN.test(raw.trim())) {
        return { error: "expected a version string (e.g. 1.4.0)" };
      }
      return { value: raw.trim() };
    }
    case "artifact": {
      if (typeof raw !== "string") return { error: "expected a pkg@version artifact handle" };
      const at = raw.trim().lastIndexOf("@");
      const name = raw.trim().slice(0, at);
      const version = raw.trim().slice(at + 1);
      if (at <= 0 || name.length === 0 || version.length === 0 || !VERSION_PATTERN.test(version)) {
        return { error: "expected a pkg@version artifact handle (e.g. @nanobpm/urban@0.54.0)" };
      }
      return { value: raw.trim() };
    }
    case "url": {
      if (typeof raw !== "string" || raw.trim() === "") return { error: "expected a URL" };
      try {
        new URL(raw.trim());
      } catch {
        return { error: "expected a valid URL (with a scheme)" };
      }
      return { value: raw.trim() };
    }
    default:
      return { error: `unknown fact type "${type}"` };
  }
}

/** Bind a completed human node's form `output` to its declared `emits[]` (Decision 3/4). For each
 *  declared fact, read its value from the output — preferring the fact's own `name` key, then, for a
 *  single-fact node, the canonical capture keys the generic/publish forms use (`resolvedArtifact` /
 *  `value`) — and validate/coerce it against the fact's type. Returns the typed facts in declaration
 *  order plus one error per missing/ill-typed declared fact. A node with no declared emits yields no
 *  facts and no errors (the degenerate "click done" case) regardless of what the form captured.
 *
 *  This is the typed-emit contract the runner (S4) enforces on completion before threading the facts
 *  downstream via {@link humanEmitBind} / {@link renderHumanEmitBrief} — the emit-side of #263. */
export function bindHumanEmits(
  emits: readonly DeliveryFact[],
  output: Record<string, unknown> | null | undefined,
): HumanEmitResult {
  const out = isRecord(output) ? output : {};
  const facts: BoundFact[] = [];
  const errors: string[] = [];
  const single = emits.length === 1;
  for (const fact of emits) {
    let raw = out[fact.name];
    if (raw === undefined && single) {
      for (const key of CANONICAL_VALUE_KEYS) {
        if (out[key] !== undefined) {
          raw = out[key];
          break;
        }
      }
    }
    if (raw === undefined || raw === null) {
      errors.push(`emits.${fact.name}: no value captured for the declared ${fact.type} fact`);
      continue;
    }
    const coerced = coerceFactValue(fact.type, raw);
    if ("error" in coerced) {
      errors.push(`emits.${fact.name}: ${coerced.error}`);
      continue;
    }
    facts.push({ name: fact.name, type: fact.type, value: coerced.value });
  }
  return { facts, errors };
}

/** Build the qualified bind map a human node's emitted facts publish downstream, keyed exactly as a
 *  delivery edge references them — `<nodeId>.<fact>` (mirroring the probe `bind: Record<string,string>`
 *  and the `capability` kind's `resolvedArtifact`). A downstream edge `from: "<nodeId>.<fact>"` binds
 *  and PINS the human-handed value from this map. Empty for a no-emit node. */
export function humanEmitBind(nodeId: string, facts: readonly BoundFact[]): Record<string, string> {
  const bind: Record<string, string> = {};
  for (const fact of facts) bind[`${nodeId}.${fact.name}`] = fact.value;
  return bind;
}

/** Neutralise a human-submitted value before it is embedded in a Markdown inline-code span in the
 *  brief. A raw backtick would terminate the span (corrupting the brief and letting free-form form
 *  text inject unintended prompt content into the downstream agent's prompt), and a newline would
 *  break the span; collapse both. Display-only — the authoritative value published downstream via
 *  {@link humanEmitBind} is untouched, so the pinned contract is unaffected. */
function inlineCodeSafe(value: string): string {
  return value.replace(/`/g, "'").replace(/\r?\n/g, " ");
}

/** Render the "human-emitted facts" brief appended to a downstream node's prompt once a human node
 *  completes and hands its typed facts forward (#289 §3), mirroring `renderResolvedDepsBrief`. It pins
 *  each `name → value` the human declared + captured so a downstream agent/edge consumes EXACTLY that
 *  value — no re-derivation, no human re-entry. Returns "" for a no-emit node so callers concatenate
 *  unconditionally (the same `if X = null then "" else X` FEEL convention as the other briefs). */
export function renderHumanEmitBrief(facts: readonly BoundFact[]): string {
  if (facts.length === 0) return "";
  const lines = [
    "",
    "",
    "---",
    "",
    "**Human-emitted facts (authoritative — a scheduled human step handed these forward):**",
    "",
    "A `human` node upstream captured and emitted the typed values below. Consume/pin exactly these —",
    "do NOT re-derive, float, or re-request them:",
    "",
  ];
  for (const fact of facts) lines.push(`- \`${fact.name}\` (${fact.type}) → \`${inlineCodeSafe(fact.value)}\``);
  lines.push("");
  lines.push("These are the contract the human handed forward; a different value is a different run.");
  return lines.join("\n");
}

/** The human nodes a graph instance is parked on through the shared cell (issue #1916): one entry per
 *  ACTIVE `delivery-human` child of `graphInstanceKey`, carrying its node's canonical task id (resolved by
 *  {@link resolveDeliveryHumanTask}) — or the bare {@link DELIVERY_HUMAN_ELEMENT} when the node cannot be
 *  resolved, so the park still shows (with a fallback label) rather than vanishing. A child whose parent
 *  resolves to a DIFFERENT instance is skipped. */
export async function deliveryHumanCellParks(engine: DeliveryHumanLookupEngine, graphInstanceKey: string): Promise<{ elementId: string }[]> {
  const children = await engine.searchProcessInstances({ parentProcessInstanceKey: graphInstanceKey, processDefinitionId: DELIVERY_HUMAN_PROCESS_ID, state: "ACTIVE" });
  const parks: { elementId: string }[] = [];
  for (const child of children) {
    // Re-check the filter on the row itself: a reduced engine may answer a filtered search unfiltered.
    if (child.processDefinitionId !== DELIVERY_HUMAN_PROCESS_ID || String(child.parentProcessInstanceKey ?? "") !== graphInstanceKey) continue;
    const res = await resolveDeliveryHumanTask(engine, { elementId: DELIVERY_HUMAN_ELEMENT, processInstanceKey: child.processInstanceKey });
    if (res?.ok && res.callerInstanceKey !== graphInstanceKey) continue;
    parks.push({ elementId: res?.ok ? res.nodeTaskId : DELIVERY_HUMAN_ELEMENT });
  }
  return parks;
}
