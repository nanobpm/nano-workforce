// nano-workforce — the deployed-job-type ↔ crew-routing-token bridge (issue #323).
//
// The demand×supply board resolves live SUPPLY through the crew vocab, which emits dot-form routing
// tokens (`implementation.senior`, `planning.spar`, …). But the deployed fleet agent tasks are
// COLON-form job types (`senior:feature`, `senior:retro`, …) — the `<zeebe:taskDefinition type>` the
// engine matches 1:1. The two never string-match, so an advertised agentic demand shows RED (no
// supply) even when a suitably-capable senior worker is enrolled.
//
// This module is the app-tier bridge (design choice 1b): a pure DERIVATION from a deployed agent job
// type to the crew routing token an enrolled worker resolves — NOT a hand-maintained parallel list of
// task types (AGENTS.md: derivation over duplication; issue #323 acceptance §3). The colon in a fleet
// job type is `<rank>:<task>`: the `rank` prefix is a seniority assertion the crew vocab models as a
// bare rank role, and the `task` suffix is a job selector that does not change WHICH worker serves it
// (one senior worker serves every `senior:*` task). So the derivation is: take the rank segment as the
// bare routing token. `senior:retro` and `senior:feature` both derive to the `senior` role a
// weight≥4 worker fills — no per-task role, no drift surface.
//
// The prompt-bearing scan identifies the deployed AGENT tasks (a `<zeebe:linkedResource … linkName=
// "prompt">` on the service task) so a regression guard can enumerate the real demand corpus straight
// from the models and assert every agent job type resolves to a suppliable token.

import { isSegmentName } from "@nanobpm/agentic/protocol";

/**
 * Derive the crew routing token an enrolled worker resolves to for a deployed fleet agent job type,
 * or `undefined` when the type is not an agent job type in `<rank>:<task>` colon form (e.g. an
 * ordinary host job like `pr.finalize`, which is already a dot-form token and is left untouched).
 *
 * The rank segment is returned as the bare routing token: `senior:retro` → `senior`. The derivation
 * is purely syntactic — it never enumerates task types — so a newly-added `senior:<task>` is covered
 * automatically by the same rank role, while a new RANK (`principal:*`) that has no crew role surfaces
 * as unsupplied and trips the regression guard.
 */
export function jobTypeToRoutingToken(jobType: string): string | undefined {
  const colon = jobType.indexOf(":");
  if (colon <= 0) return undefined;
  const rank = jobType.slice(0, colon);
  const task = jobType.slice(colon + 1);
  if (task.length === 0) return undefined;
  // The grammar is exactly `<rank>:<task>` with a SINGLE colon: a further colon (e.g.
  // `senior:feature:extra`) is not this form, so reject it rather than silently deriving `senior`.
  if (task.indexOf(":") !== -1) return undefined;
  // The rank must be a bare SINGLE-SEGMENT routing token (a role like `senior`) — not a dotted,
  // multi-segment token like `implementation.senior`, which would distort demand/supply matching.
  // `isSegmentName` enforces the single-segment `[a-z][a-z0-9-]*` grammar (no dots, no seat marker).
  return isSegmentName(rank) ? rank : undefined;
}

const SERVICE_TASK = /<(?:\w+:)?serviceTask\b[\s\S]*?<\/(?:\w+:)?serviceTask>/g;
const TASK_DEFINITION_TYPE = /<(?:\w+:)?taskDefinition\b[^>]*\btype="([^"]*)"/;
const EXTENSION_ELEMENTS = /<(?:\w+:)?extensionElements\b[\s\S]*?<\/(?:\w+:)?extensionElements>/;
// The engine only honours a `<zeebe:property>` nested inside a `<zeebe:properties>` wrapper (itself
// inside `<bpmn:extensionElements>`). A bare `<zeebe:property>` placed directly under
// `extensionElements` (or `serviceTask`) is ignored, so property-contract scans (the `--auto`
// opt-out) run against THIS wrapper — a misplaced bare property is treated as absent, exactly as the
// engine treats it.
const ZEEBE_PROPERTIES = /<(?:\w+:)?properties\b[\s\S]*?<\/(?:\w+:)?properties>/;
const PROMPT_LINK = /<(?:\w+:)?linkedResource\b[^>]*\blinkName="prompt"/;
// The engine-native AgentTask marker (issue #745): a `<zeebe:agentDefinition agentType="external" />`
// sibling of the `<zeebe:taskDefinition>` inside a `senior:*` agent task's extensionElements. It is
// what makes the element eligible for engine-native AgentInstance minting by the worker harness.
const EXTERNAL_AGENT_MARKER = /<(?:\w+:)?agentDefinition\b[^>]*\bagentType="external"/;
// The `--auto` opt-OUT marker (issue #779): a `<zeebe:property name="io.nanobpm.agentTask.
// autoSubscribe" value="false" />` sibling inside an agent task's extensionElements. It declares the
// task is EXCLUDED from the harness `--auto` reconciliation (which keys on EXTERNAL_AGENT_MARKER) and
// is served only by a worker that explicitly subscribes. The property is inert to the engine. Only
// the exact `value="false"` opts out — any other value auto-subscribes as normal (fail-safe).
const AUTO_SUBSCRIBE_OPTOUT =
  /<(?:\w+:)?property\b[^>]*\bname="io\.nanobpm\.agentTask\.autoSubscribe"[^>]*\bvalue="false"|<(?:\w+:)?property\b[^>]*\bvalue="false"[^>]*\bname="io\.nanobpm\.agentTask\.autoSubscribe"/;

// The label surfaced for an opted-out, unmarked service task whose `<zeebe:taskDefinition>` is
// missing or has an empty `type` (issue #779 drift guard). Such a block cannot be a real
// externally-marked agent task, so the opt-out is drift regardless of the absent type — we surface it
// under a descriptive sentinel rather than letting the dedupe skip swallow it.
export const MALFORMED_OPTOUT_LABEL = "(opted-out task with missing/empty taskDefinition type)";

/**
 * The `<bpmn:extensionElements>…</bpmn:extensionElements>` content of a service-task block, or the
 * empty string when the block has none. Placement-contract scans (issue #745/#779: a marker is only
 * honoured by the engine INSIDE `extensionElements`) run against THIS scope, so a property/marker
 * sitting outside `extensionElements` is treated as absent — the engine ignores it, and so must the
 * guard (an out-of-place external marker cannot "cover" an opt-out).
 */
function extensionElementsOf(block: string): string {
  return block.match(EXTENSION_ELEMENTS)?.[0] ?? "";
}

/**
 * The `<zeebe:properties>…</zeebe:properties>` content nested inside a block's `extensionElements`,
 * or the empty string when absent. The engine only honours `<zeebe:property>` entries INSIDE this
 * wrapper, so the `--auto` opt-out property scan runs against THIS scope — a bare `<zeebe:property>`
 * sitting directly under `extensionElements` (or `serviceTask`) is treated as absent, exactly as the
 * engine treats it, matching the registered/documented shape (`<zeebe:properties>`-nested).
 */
function optOutPropertiesOf(block: string): string {
  return extensionElementsOf(block).match(ZEEBE_PROPERTIES)?.[0] ?? "";
}

/**
 * Scan one BPMN document for the job types of its PROMPT-BEARING service tasks — the deployed fleet
 * AGENT tasks. A task is prompt-bearing iff it carries a `<zeebe:linkedResource … linkName="prompt">`
 * (the base-prompt resource the engine delivers to the agent). Ordinary host jobs (no prompt link)
 * are excluded. Returns the distinct task types in first-occurrence order.
 */
export function promptBearingTaskTypes(xml: string): string[] {
  const seen = new Set<string>();
  const types: string[] = [];
  for (const [block] of xml.matchAll(SERVICE_TASK)) {
    if (!PROMPT_LINK.test(block)) continue;
    const type = block.match(TASK_DEFINITION_TYPE)?.[1];
    if (type === undefined || type.length === 0 || seen.has(type)) continue;
    seen.add(type);
    types.push(type);
  }
  return types;
}

/**
 * Scan one BPMN document for the job types of PROMPT-BEARING agent service tasks that are MISSING the
 * engine-native AgentTask marker `<zeebe:agentDefinition agentType="external" />` (issue #745). Every
 * deployed `senior:*` agent task must carry the marker so the worker harness mints an AgentInstance
 * for it; a newly-added agent task that forgets it is a silent drift surface (its run never persists
 * durable AgentHistory), so the regression guard fails CI. The marker check is scoped to the block's
 * `<bpmn:extensionElements>` (the engine-honoured PLACEMENT scope, via `extensionElementsOf`) — a
 * marker sitting outside `extensionElements` is ignored by the engine, so it must not "cover" a task
 * here either. Returns the offending task types in first-occurrence order (empty when every agent
 * task is marked).
 */
export function agentTaskTypesMissingExternalMarker(xml: string): string[] {
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const [block] of xml.matchAll(SERVICE_TASK)) {
    if (!PROMPT_LINK.test(block)) continue;
    if (EXTERNAL_AGENT_MARKER.test(extensionElementsOf(block))) continue;
    const type = block.match(TASK_DEFINITION_TYPE)?.[1];
    if (type === undefined || type.length === 0 || seen.has(type)) continue;
    seen.add(type);
    missing.push(type);
  }
  return missing;
}

/**
 * Scan one BPMN document for the job types of agent service tasks — keyed by their `<rank>:<task>`
 * colon-form `<zeebe:taskDefinition type>` ALONE, NOT by a prompt link — that are MISSING the
 * engine-native AgentTask marker `<zeebe:agentDefinition agentType="external" />` (issue #884,
 * PR #886 review). The prompt-keyed scanner (`agentTaskTypesMissingExternalMarker`) is blind to a
 * DELIBERATELY prompt-less agent task — and EVERY compiled delivery-graph cell is prompt-less (the
 * resolved #884 "Decide", Option (a): the cell carries the marker alone and is steered by its
 * per-node `appendPrompt`, never a linked base prompt) — so a marker regression on exactly those
 * cells would pass that scan vacuously. This scan keys a service task as an AGENT by the same grammar
 * the crew bridge uses (`jobTypeToRoutingToken`: a single-colon `<rank>:<task>` whose rank is a bare
 * routing segment), which needs no prompt link, so EVERY agent task — prompt-bearing or not — is
 * inspected for the marker independently of its prompt status. A dot-form host job (`pr.finalize`),
 * a typeless block, and a malformed colon form (`senior:feature:extra`) are not agent job types and
 * are ignored (no false positives). The marker check is scoped to the block's
 * `<bpmn:extensionElements>` (the engine-honoured PLACEMENT scope, via `extensionElementsOf`) — a
 * marker sitting outside `extensionElements` is ignored by the engine, so it must not "cover" a
 * task here either. Returns the offending task types in first-occurrence order (empty when every
 * agent task is marked).
 */
export function externalAgentTaskTypesMissingMarker(xml: string): string[] {
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const [block] of xml.matchAll(SERVICE_TASK)) {
    const type = block.match(TASK_DEFINITION_TYPE)?.[1];
    if (type === undefined || jobTypeToRoutingToken(type) === undefined) continue;
    if (EXTERNAL_AGENT_MARKER.test(extensionElementsOf(block))) continue;
    if (seen.has(type)) continue;
    seen.add(type);
    missing.push(type);
  }
  return missing;
}

/**
 * The SINGLE "every agent service task carries the engine-native `<zeebe:agentDefinition
 * agentType="external" />` marker" invariant (issue #745/#884, PR #886 review), as the UNION of both
 * marker scanners. The two scanners each have a blind spot: `agentTaskTypesMissingExternalMarker` keys
 * a task as an agent by its PROMPT link, so it cannot see a deliberately prompt-less agent cell;
 * `externalAgentTaskTypesMissingMarker` keys it by its `<rank>:<task>` colon-form type, so it covers
 * the prompt-less case but is the newer path. Scanning a corpus with only one leaves the other's blind
 * spot open — a hand-authored (or compiled) `senior:*` task that loses BOTH its prompt link and its
 * marker would pass a prompt-keyed-only gate. Every producer of agent tasks (the hand-authored corpus
 * AND the delivery-graph compiler) is checked against THIS union, so neither half can regress through
 * the other's blind spot. Returns the distinct offending task types in first-occurrence order (the
 * prompt-keyed matches first, then any type-keyed-only ones), empty when every agent task is marked.
 */
export function missingExternalMarkerAgentTaskTypes(xml: string): string[] {
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const type of [...agentTaskTypesMissingExternalMarker(xml), ...externalAgentTaskTypesMissingMarker(xml)]) {
    if (seen.has(type)) continue;
    seen.add(type);
    missing.push(type);
  }
  return missing;
}

/**
 * Scan one BPMN document for the job types of agent service tasks that OPT OUT of the harness
 * `--auto` reconciliation (issue #779) — those carrying `<zeebe:property
 * name="io.nanobpm.agentTask.autoSubscribe" value="false" />` inside their extensionElements. An
 * opted-out task is served ONLY by a worker that explicitly subscribes (`--job-type <type>` / a
 * profile capability), never by `--auto` auto-discovery (which keys on the
 * `<zeebe:agentDefinition agentType="external" />` marker). The property is inert to the engine;
 * only the exact `value="false"` opts out (any other value auto-subscribes, fail-safe). The opt-out
 * scan is scoped to the block's `<zeebe:properties>` wrapper inside `<bpmn:extensionElements>` (the
 * engine-honoured PLACEMENT scope, via `optOutPropertiesOf`) — a bare `<zeebe:property>` sitting
 * directly under `<bpmn:extensionElements>` or `<bpmn:serviceTask>` is ignored by the engine, so it
 * must not be reported as an active opt-out here (this keeps the reader consistent with the
 * placement-scoped drift guard `agentTaskTypesOptedOutMissingExternalMarker`). Returns the
 * distinct opted-out task types in first-occurrence order (empty when no task opts out).
 */
export function agentTaskTypesOptedOutOfAuto(xml: string): string[] {
  const seen = new Set<string>();
  const optedOut: string[] = [];
  for (const [block] of xml.matchAll(SERVICE_TASK)) {
    if (!AUTO_SUBSCRIBE_OPTOUT.test(optOutPropertiesOf(block))) continue;
    const type = block.match(TASK_DEFINITION_TYPE)?.[1];
    if (type === undefined || type.length === 0 || seen.has(type)) continue;
    seen.add(type);
    optedOut.push(type);
  }
  return optedOut;
}

/**
 * Scan one BPMN document for the job types of service tasks that OPT OUT of `--auto` (issue #779) yet
 * are NOT themselves externally-marked agent tasks — i.e. an opt-out property on a block WITHOUT a
 * sibling `<zeebe:agentDefinition agentType="external" />`. An opt-out only makes sense on a real
 * agent task (one that WOULD otherwise be auto-discovered via its external marker); a marker that has
 * drifted onto a host task (e.g. `pr.finalize`, which carries no external marker) or onto one task
 * that merely shares a `taskDefinition` type with a properly-marked sibling is authoring drift. This
 * checks both markers on the SAME service-task block — the opt-out property inside the block's
 * `<zeebe:properties>` wrapper (via `optOutPropertiesOf`, so a bare misplaced `<zeebe:property>` is
 * ignored just as the engine ignores it) and the external marker inside that block's
 * `<bpmn:extensionElements>` (the engine-honoured PLACEMENT scope), so an out-of-place external
 * marker sitting outside `extensionElements` cannot spuriously "cover" the opt-out — so, unlike
 * comparing the deduplicated `agentTaskTypesOptedOutOfAuto` / `agentTaskTypesMissingExternalMarker`
 * lists (the latter only reports PROMPT-BEARING tasks, so a non-prompt host task's opt-out is
 * invisible to it), the drift cannot hide. An opt-out on a block with a missing/empty
 * `<zeebe:taskDefinition>` type (which likewise cannot be a real agent task) is surfaced under a
 * descriptive sentinel BEFORE the external-marker short-circuit — so even a typeless block that
 * carries the external marker is still flagged as malformed drift. Returns the offending task types
 * in first-occurrence order (empty when every opted-out task is a properly-typed, externally-marked
 * agent task).
 */
export function agentTaskTypesOptedOutMissingExternalMarker(xml: string): string[] {
  const seen = new Set<string>();
  const offending: string[] = [];
  for (const [block] of xml.matchAll(SERVICE_TASK)) {
    const ext = extensionElementsOf(block);
    if (!AUTO_SUBSCRIBE_OPTOUT.test(optOutPropertiesOf(block))) continue;
    const type = block.match(TASK_DEFINITION_TYPE)?.[1];
    // A missing/empty type cannot be a real agent task, so an opt-out here is malformed drift
    // REGARDLESS of any external marker — surface it under the sentinel BEFORE the marker
    // short-circuit, so a marked-yet-typeless opt-out is caught rather than passed by the marker.
    if (type === undefined || type.length === 0) {
      if (seen.has(MALFORMED_OPTOUT_LABEL)) continue;
      seen.add(MALFORMED_OPTOUT_LABEL);
      offending.push(MALFORMED_OPTOUT_LABEL);
      continue;
    }
    // A properly-typed opt-out is fine only when the SAME block is externally marked inside its
    // extensionElements (the engine-honoured placement scope).
    if (EXTERNAL_AGENT_MARKER.test(ext)) continue;
    if (seen.has(type)) continue;
    seen.add(type);
    offending.push(type);
  }
  return offending;
}

// A `<bpmn:boundaryEvent>` block with an interrupting TIMER definition attached to a given task.
// The SLA bound is only real when the boundary carries a `<bpmn:timerEventDefinition>` (a message
// or signal boundary would not bound a hung agent) and is interrupting (`cancelActivity` absent —
// interrupting is the BPMN default — or explicitly `"true"`/`"1"`); a non-interrupting boundary would
// leave the stuck job running. `cancelActivity` is an XSD boolean, so BOTH false lexical forms
// (`"false"` and `"0"`) mark it non-interrupting — reject either, or the guard would bless a
// `cancelActivity="0"` boundary that leaves the hung agent running.
const BOUNDARY_EVENT = /<(?:\w+:)?boundaryEvent\b[^>]*>[\s\S]*?<\/(?:\w+:)?boundaryEvent>/g;
const BOUNDARY_ATTACHED_TO = /\battachedToRef="([^"]*)"/;
const BOUNDARY_ID = /<(?:\w+:)?boundaryEvent\b[^>]*\bid="([^"]*)"/;
const TIMER_DEFINITION = /<(?:\w+:)?timerEventDefinition\b/;
const NON_INTERRUPTING = /\bcancelActivity="(?:false|0)"/;
const SERVICE_TASK_ID = /<(?:\w+:)?serviceTask\b[^>]*\bid="([^"]*)"/;
// The boundary must actually arm the seeded SLA: a `<bpmn:timeDuration>` whose FEEL expression is
// `=agentSlaTimeout`. A timer with no duration (or a hard-coded/other expression) does not bound the
// agent by the canonical SLA, so it is not a real SLA boundary. Match the duration body loosely
// (whitespace/`xsi:type` attribute agnostic) and require the `=agentSlaTimeout` reference.
const SLA_DURATION = /<(?:\w+:)?timeDuration\b[^>]*>\s*=\s*agentSlaTimeout\s*<\/(?:\w+:)?timeDuration>/;
// A sequence flow sourced from a node id (`sourceRef="<id>"`). The boundary must route SOMEWHERE —
// a disconnected timer would cancel the agent without escalating, so a boundary with no outgoing
// flow is not a valid SLA bound.
const sequenceFlowFrom = (id: string): RegExp =>
  new RegExp(`<(?:\\w+:)?sequenceFlow\\b[^>]*\\bsourceRef="${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`);

// Issue #1159: the ACTIVATION-anchored agent SLA. The agent task sits in a dedicated work `subProcess`
// whose serial timer→`pr.agent-sla-check` loop (armed with `nodeTimeout = agentSlaTimeout`) sets a flag
// once the SLA has elapsed SINCE ACTIVATION, firing an INTERRUPTING CONDITIONAL boundary on the
// subProcess; a parallel `=agentSlaTimeout` timer chain inside the scope is the longer queue-starvation
// limit that still bounds a never-activated job. That shape bounds the agent just as a plain timer does.
const SUBPROCESS_OPEN = /<(?:\w+:)?subProcess\b[^>]*\bid="([^"]*)"[^>]*>/g;
const SUBPROCESS_CLOSE = /<\/(?:\w+:)?subProcess>/;
const SLA_CHECK_TASK = /<(?:\w+:)?taskDefinition\b[^>]*\btype="pr\.agent-sla-check"/;
const SLA_CHECK_TIMEOUT_INPUT = /<(?:\w+:)?input\b[^>]*\bsource="=agentSlaTimeout"[^>]*\btarget="nodeTimeout"/;
const CONDITIONAL_DEFINITION = /<(?:\w+:)?conditionalEventDefinition\b/;
// The checker's verdict must be MAPPED to the flag the boundary watches: an output whose source reads
// the checker's `agentSlaExpired` result. Without it the boundary can never fire (review of #1162).
const SLA_CHECK_EXPIRY_OUTPUT = /<(?:\w+:)?output\b[^>]*\bsource="=\s*agentSlaExpired\b[^"]*"[^>]*\btarget="([^"]*)"/;
const BOUNDARY_CONDITION = /<(?:\w+:)?condition\b[^>]*>([\s\S]*?)<\/(?:\w+:)?condition>/;
const TIMER_CATCH = /<(?:\w+:)?intermediateCatchEvent\b[^>]*\bid="([^"]*)"[^>]*>[\s\S]*?<\/(?:\w+:)?intermediateCatchEvent>/g;
const escapeRe = (v: string): string => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const flowBetween = (from: string, to: string): RegExp =>
  new RegExp(
    `<(?:\\w+:)?sequenceFlow\\b(?=[^>]*\\bsourceRef="${escapeRe(from)}")(?=[^>]*\\btargetRef="${escapeRe(to)}")[^>]*>`,
  );
const SLA_CHECK_STARVED_INPUT = /<(?:\w+:)?input\b[^>]*\bsource="=\s*([A-Za-z_]\w*)[^"]*"[^>]*\btarget="starved"/;
const START_EVENT_ID = /<(?:\w+:)?startEvent\b[^>]*\bid="([^"]*)"/g;
const THROW_EVENT = /<(?:\w+:)?intermediateThrowEvent\b[^>]*\bid="([^"]*)"[^>]*>[\s\S]*?<\/(?:\w+:)?intermediateThrowEvent>/g;
const SEQUENCE_FLOW_TAG = /<(?:\w+:)?sequenceFlow\b[^>]*>/g;
/** Node ids reachable (inclusive) from `from` over the sequence flows in `body`. */
const reachableFrom = (body: string, from: string[]): Set<string> => {
  const edges = new Map<string, string[]>();
  for (const [tag] of body.matchAll(SEQUENCE_FLOW_TAG)) {
    const src = tag.match(/\bsourceRef="([^"]*)"/)?.[1];
    const dst = tag.match(/\btargetRef="([^"]*)"/)?.[1];
    if (src === undefined || dst === undefined) continue;
    edges.set(src, [...(edges.get(src) ?? []), dst]);
  }
  const seen = new Set<string>(from);
  const queue = [...from];
  for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
    for (const next of edges.get(n) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
};
/**
 * The queue-starvation path is CONNECTED (review of #1162): from the scope's start, an
 * `=agentSlaTimeout` timer is reachable, and from it a throw event that sets `starvedFlag` to true —
 * the very flag the checker reads as its `starved` input. A disconnected path never marks a
 * never-activated job starved, so it would wait forever.
 */
const starvationWired = (body: string, starvedFlag: string): boolean => {
  const fromStart = reachableFrom(body, [...body.matchAll(START_EVENT_ID)].map((m) => m[1]));
  const writer = new RegExp(`<(?:\\w+:)?output\\b[^>]*\\bsource="=\\s*true\\s*"[^>]*\\btarget="${escapeRe(starvedFlag)}"`);
  const writers = [...body.matchAll(THROW_EVENT)].filter(([b]) => writer.test(b)).map((m) => m[1]);
  return [...body.matchAll(TIMER_CATCH)]
    .filter(([b]) => SLA_DURATION.test(b) && fromStart.has(b.match(/\bid="([^"]*)"/)?.[1] ?? ""))
    .some((m) => {
      const after = reachableFrom(body, [m[1]]);
      return writers.some((w) => after.has(w));
    });
};
/** The boundary condition fires exactly on the mapped flag: `=<flag>` or `=<flag> = true`. */
const conditionWatches = (block: string, flag: string): boolean => {
  const cond = block.match(BOUNDARY_CONDITION)?.[1]?.trim();
  return cond !== undefined && new RegExp(`^=\\s*${escapeRe(flag)}(?:\\s*=\\s*true)?$`).test(cond);
};

/** Ids of external agent tasks bounded by the activation-anchored work-SLA scope (issue #1159). */
function activationAnchoredSlaTasks(xml: string): string[] {
  const out: string[] = [];
  for (const open of xml.matchAll(SUBPROCESS_OPEN)) {
    const scopeId = open[1];
    const start = (open.index ?? 0) + open[0].length;
    const rest = xml.slice(start);
    // The INNERMOST scope: content up to the first close (a nested open before it means it is not innermost).
    const close = rest.search(SUBPROCESS_CLOSE);
    if (close < 0) continue;
    const body = rest.slice(0, close);
    if (/<(?:\w+:)?subProcess\b/.test(body)) continue;
    const timers = [...body.matchAll(TIMER_CATCH)]
      .filter(([b]) => TIMER_DEFINITION.test(b))
      .map((m) => m[1]);
    // A wired check: armed with the SLA, its expiry verdict mapped to a flag, and driven by a timer loop
    // (timer → check → timer) so it actually re-runs. Collect the flags such checks set.
    const flags = [...body.matchAll(SERVICE_TASK)]
      .map(([b]) => b)
      .filter((b) => SLA_CHECK_TASK.test(b) && SLA_CHECK_TIMEOUT_INPUT.test(b))
      .flatMap((b) => {
        const checkId = b.match(SERVICE_TASK_ID)?.[1];
        const flag = b.match(SLA_CHECK_EXPIRY_OUTPUT)?.[1];
        const starved = b.match(SLA_CHECK_STARVED_INPUT)?.[1];
        if (!checkId || !flag || !starved) return [];
        const fromStart = reachableFrom(body, [...body.matchAll(START_EVENT_ID)].map((m) => m[1]));
        const looped = timers.some(
          (t) => fromStart.has(t) && flowBetween(t, checkId).test(body) && flowBetween(checkId, t).test(body),
        );
        return looped && starvationWired(body, starved) ? [flag] : [];
      });
    if (flags.length === 0) continue;
    const guarded = [...xml.matchAll(BOUNDARY_EVENT)].some(([block]) => {
      if (!CONDITIONAL_DEFINITION.test(block) || NON_INTERRUPTING.test(block)) return false;
      if (!flags.some((flag) => conditionWatches(block, flag))) return false;
      if (block.match(BOUNDARY_ATTACHED_TO)?.[1] !== scopeId) return false;
      const boundaryId = block.match(BOUNDARY_ID)?.[1];
      return boundaryId !== undefined && sequenceFlowFrom(boundaryId).test(xml);
    });
    if (!guarded) continue;
    for (const [block] of body.matchAll(SERVICE_TASK)) {
      if (!EXTERNAL_AGENT_MARKER.test(extensionElementsOf(block))) continue;
      const id = block.match(SERVICE_TASK_ID)?.[1];
      if (id) out.push(id);
    }
  }
  return out;
}

/**
 * DEFECT-CLASS GUARD (issue #849): scan one BPMN document for the ids of EXTERNAL agent service
 * tasks (`<zeebe:agentDefinition agentType="external" />`) that have NO interrupting timer
 * boundary event attached. An external agent task is a durable wait on an external actor — the
 * worker renews the job's deadline for as long as the agent process is alive, so a hung or
 * looping agent parks the token forever with no incident and no escalation (the
 * nanobpm/nano-bpm#1308 incident: `classify-scope` ran 7h27m unbounded). Every external agent
 * task must carry an interrupting timer boundary (conventionally
 * `<bpmn:timeDuration>=agentSlaTimeout</bpmn:timeDuration>`, seeded at instance start) that routes
 * to the process's escalation path. Returns the offending task ids in first-occurrence order
 * (empty when every external agent task is bounded).
 */
export function externalAgentTasksMissingSlaBoundary(xml: string): string[] {
  const bounded = new Set<string>(activationAnchoredSlaTasks(xml));
  for (const [block] of xml.matchAll(BOUNDARY_EVENT)) {
    // A real SLA bound is an INTERRUPTING TIMER boundary …
    if (!TIMER_DEFINITION.test(block) || NON_INTERRUPTING.test(block)) continue;
    // … that arms the canonical seeded SLA (`=agentSlaTimeout`) …
    if (!SLA_DURATION.test(block)) continue;
    const attached = block.match(BOUNDARY_ATTACHED_TO)?.[1];
    if (!attached) continue;
    // … and routes somewhere (a disconnected boundary cancels the agent without escalating).
    const boundaryId = block.match(BOUNDARY_ID)?.[1];
    if (!boundaryId || !sequenceFlowFrom(boundaryId).test(xml)) continue;
    bounded.add(attached);
  }
  const missing: string[] = [];
  for (const [block] of xml.matchAll(SERVICE_TASK)) {
    if (!EXTERNAL_AGENT_MARKER.test(extensionElementsOf(block))) continue;
    const id = block.match(SERVICE_TASK_ID)?.[1];
    if (id === undefined || id.length === 0 || bounded.has(id)) continue;
    missing.push(id);
  }
  return missing;
}

const RESUME_CHECKPOINT_INPUT = /<(?:\w+:)?input\b(?=[^>]*\btarget="resumeFromCheckpoint")[^>]*\bsource="([^"]*)"/;

/**
 * DEFECT-CLASS GUARD (issue #2039): ids of external agent tasks that do not declare their own
 * `resumeFromCheckpoint` input. The harness records its checkpoint in ONE process-scoped variable of that
 * name, so a task without a task-local input inherits the ref of an earlier, already finished run (whose
 * ref is deleted). The input is `=null`, or a node's own checkpoint variable where a cancelled run is
 * resumed; one that reads `resumeFromCheckpoint` itself is the same leak.
 */
export function externalAgentTasksInheritingCheckpoint(xml: string): string[] {
  const out: string[] = [];
  for (const [block] of xml.matchAll(SERVICE_TASK)) {
    const ext = extensionElementsOf(block);
    if (!EXTERNAL_AGENT_MARKER.test(ext)) continue;
    const source = ext.match(RESUME_CHECKPOINT_INPUT)?.[1];
    if (source !== undefined && !/\bresumeFromCheckpoint\b/.test(source)) continue;
    out.push(block.match(SERVICE_TASK_ID)?.[1] ?? "(no id)");
  }
  return out;
}
