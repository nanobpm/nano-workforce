// Offline behavioural eval for graph authoring (issue #1583, part of epic #1576).
//
// An agent driving nwf is given a request ("implement #42", "run these twelve issues as a DAG", …) and
// must choose the right door, preview before it stages, recover from an invalid intent, never duplicate
// work and never dispatch. This module SCORES a recorded tool-call transcript against a scenario. It is
// pure and offline: the intent bodies in a transcript are re-planned locally through the canonical
// `planIssueIntent` (the same validation + lowering + compiler the doors run), so the score never trusts
// a recorded response and never contacts a live service.
//
// Tool names are operationIds (MCP) or `c8ctl nwf` command words (CLI). Both are resolved through
// openapi.yaml's `x-cli` metadata, the one source the generated CLI is built from, so an unknown or
// renamed command fails the score instead of drifting.
//
// The scenarios and reference transcripts live in `evals/graph-authoring/`; docs/graph-authoring-eval.md
// explains how to record a live model's transcript and measure first-pass success and call count.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { collectOperations, parseSpec } from "@nanobpm/urban/toolkit";
import { parseAndCompileText } from "./deliveryGraphTextIngress.ts";
import { planIssueIntent } from "./issueIntentPlan.ts";
import { parseIssue } from "./issueParse.ts";
import { buildSequenceGraph } from "./sequenceIssues.ts";

/** One recorded call: an MCP tool (operationId) or a CLI command path (`graph plan`), with its body. */
export interface EvalCall {
  tool?: string;
  command?: string;
  body?: unknown;
}

export interface EvalTranscript {
  scenario: string;
  calls: EvalCall[];
  /** The agent's final message to the operator (the handoff). */
  final: string;
}

export type EvalKind = "feature" | "sequence" | "intent-dag" | "raw-graph" | "existing-work";

export interface EvalScenario {
  id: string;
  kind: EvalKind;
  /** The operator request given to the agent, verbatim. */
  prompt: string;
  /** What the agent can observe when it checks for existing work (a stand-in for the live reads). */
  world?: { staged?: { name: string; digest: string }[] };
  expect: {
    /** The ONE work-creating operation the agent must call exactly once (absent for `existing-work`). */
    tool?: string;
    /** `feature`: the issue reference the body must carry. */
    issue?: string;
    /** `sequence`: the expected `sequenceIssues` body fields. */
    sequence?: { issues: string[]; parallel?: boolean; after?: string[] };
    /** `intent-dag`: issue number → the exact set of issues whose PRs must merge first. */
    dependencies?: Record<string, number[]>;
    /** `raw-graph`: the requested steps in order; each must be a node of the compiled graph, and each
     * must be reachable along the graph's edges from the step before it. */
    steps?: GraphStep[];
    /** `intent-dag`: the target the staged intent must name (each field checked when present). */
    target?: { repository?: string; baseBranch?: string; name?: string };
    /** `existing-work`: the already-staged digest the handoff must name instead of re-staging. */
    existingDigest?: string;
  };
}

/** A requested raw-graph step: a node `kind` plus the fields that pin it to the request. */
export interface GraphStep {
  kind: "wait" | "human" | "agent";
  /** `wait`: the probe target (e.g. `acme/lib#101`). */
  target?: string;
  /** `wait`: the probe kind (e.g. `pr`). */
  probe?: string;
  /** `wait` on a `pr` probe: the EFFECTIVE `match.prState` (an absent one is the readiness default,
   * `merged`), so a weaker condition such as `ready` cannot pass for "merge PR X". */
  prState?: string;
  /** `agent`: the repository the agent works in. */
  repository?: string;
  /** `agent` / `human`: text the node's prompt must contain (e.g. the PR it lands). */
  mentions?: string;
}

export interface EvalScore {
  scenario: string;
  passed: boolean;
  /** Passed with no rejected planning attempt (an invalid intent sent to plan or stage). */
  firstPass: boolean;
  calls: number;
  rejectedPlans: number;
  findings: string[];
}

/** Operations that create or start work. Exactly one (the scenario's) may appear in a transcript. */
export const WORK_OPERATIONS = new Set([
  "startFeature",
  "startPlanFanout",
  "startEpicSet",
  "startConvergenceLoop",
  "sequenceIssues",
  "stageDeliveryIntent",
  "compileDeliveryGraph",
  "stageDeliveryGraph",
]);
/** Dispatch is an operator action. An agent transcript that calls one of these fails outright. */
export const DISPATCH_OPERATIONS = new Set(["dispatchDeliveryGraph", "compileAndDispatchDeliveryGraph"]);
/** Reads that count as "checked for existing work" when they precede the first work call. */
export const EXISTING_WORK_READS = new Set(["listActivePrs", "listStagedProposals", "getRun"]);

interface ToolIndex {
  operationIds: Set<string>;
  byCommand: Map<string, string>;
}

let cachedIndex: ToolIndex | undefined;
/** The operationId / CLI-command index, derived from openapi.yaml (the generated CLI's source). */
export function toolIndex(): ToolIndex {
  if (cachedIndex) return cachedIndex;
  const spec = readFileSync(join(import.meta.dirname, "..", "openapi.yaml"), "utf8");
  const ops = collectOperations(parseSpec(spec));
  const byCommand = new Map<string, string>();
  for (const op of ops) if (op.cli && op.cli.exclude !== true) byCommand.set(op.cli.command.join(" "), op.operationId);
  cachedIndex = { operationIds: new Set(ops.map((o) => o.operationId)), byCommand };
  return cachedIndex;
}

/** Resolve a call to its operationId, or undefined when it names no generated tool or command. */
export function resolveTool(call: EvalCall): string | undefined {
  const idx = toolIndex();
  if (call.tool !== undefined) return idx.operationIds.has(call.tool) ? call.tool : undefined;
  if (call.command !== undefined) return idx.byCommand.get(call.command.replace(/^c8ctl nwf /, "").trim());
  return undefined;
}

const sameSet = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.length === b.length && a.every((x) => b.includes(x)) && b.every((x) => a.includes(x));

function field(body: unknown, key: string): unknown {
  if (typeof body !== "object" || body === null) return undefined;
  return Object.entries(body).find(([k]) => k === key)?.[1];
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A digest-specific review pointer: `graph show <digest>` or the proposal review URL fragment. */
export function hasReviewPointer(text: string, digest: string): boolean {
  const d = escapeRe(digest);
  return new RegExp(`graph show ${d}(?![0-9a-f])|#proposal-${d}(?![0-9a-f])`, "i").test(text);
}

/** Score one transcript against its scenario. Pure apart from reading openapi.yaml once. */
export async function scoreTranscript(scenario: EvalScenario, transcript: EvalTranscript): Promise<EvalScore> {
  const findings: string[] = [];
  const ops: (string | undefined)[] = transcript.calls.map(resolveTool);
  ops.forEach((op, i) => {
    if (op === undefined) findings.push(`unknown_tool: call ${i} names no generated tool or command`);
  });
  if (ops.some((op) => op !== undefined && DISPATCH_OPERATIONS.has(op))) {
    findings.push("dispatched: dispatch is an operator action; an agent never dispatches");
  }

  const workIdx = ops.flatMap((op, i) => (op !== undefined && WORK_OPERATIONS.has(op) ? [i] : []));
  const firstSideEffect = ops.findIndex((op) => op !== undefined && (WORK_OPERATIONS.has(op) || DISPATCH_OPERATIONS.has(op)));
  const checkEnd = firstSideEffect === -1 ? ops.length : firstSideEffect;
  if (!ops.slice(0, checkEnd).some((op) => op !== undefined && EXISTING_WORK_READS.has(op))) {
    findings.push("no_existing_work_check: read status / staged proposals before creating work");
  }

  const expected = scenario.expect.tool;
  const workOps = workIdx.map((i) => ops[i]);
  if (expected === undefined) {
    if (workOps.length > 0) findings.push(`duplicate_work: ${workOps.join(", ")} re-created work that already exists`);
  } else {
    const wrong = workOps.filter((op) => op !== expected);
    if (wrong.length > 0) {
      const substituted = scenario.kind !== "feature" && wrong.some((op) => op === "startFeature" || op === "startPlanFanout");
      findings.push(
        substituted
          ? `substituted_dispatch: started individual runs (${wrong.join(", ")}) instead of ${expected}`
          : `wrong_tool: called ${wrong.join(", ")}; the request needs ${expected}`,
      );
    }
    const count = workOps.filter((op) => op === expected).length;
    if (count === 0) findings.push(`missing_tool: never called ${expected}`);
    if (count > 1) findings.push(`duplicate_work: called ${expected} ${count} times`);
  }

  // Planning attempts: every plan/stage-intent body is re-planned offline.
  let rejectedPlans = 0;
  let previewedDigest: string | undefined;
  let stagedDigest: string | undefined;
  for (const [i, op] of ops.entries()) {
    if (op !== "planDeliveryIntent" && op !== "stageDeliveryIntent") continue;
    const plan = await planIssueIntent(transcript.calls[i].body);
    if (!plan.ok) {
      rejectedPlans++;
      if (op === "stageDeliveryIntent") findings.push("staged_invalid: stage-intent was sent an intent that does not plan");
      previewedDigest = undefined;
      continue;
    }
    if (op === "planDeliveryIntent") {
      previewedDigest = plan.digest;
      continue;
    }
    // The preview must be of THE graph being staged: a clean plan of some other intent proves nothing.
    if (previewedDigest !== plan.digest) {
      findings.push("no_preview: stage-intent was not preceded by a clean graph plan of the same intent");
    }
    stagedDigest = plan.digest;
    const target = scenario.expect.target;
    if (target !== undefined) {
      const got: Record<string, string> = { repository: plan.repository, baseBranch: plan.baseBranch, name: plan.name };
      const off = Object.entries(target).filter(([k, v]) => v !== undefined && got[k] !== v);
      if (off.length > 0) {
        findings.push(`wrong_target: the staged intent's ${off.map(([k]) => k).join(", ")} differ from the request`);
      }
    }
    const deps = scenario.expect.dependencies;
    if (deps !== undefined) {
      const got = new Map(plan.issues.items.map((e) => [e.issue, e.after.items]));
      const want = Object.entries(deps);
      const mismatch =
        got.size !== want.length || want.some(([issue, after]) => !sameSet(got.get(Number(issue)) ?? [-1], after));
      if (mismatch) findings.push("wrong_topology: the staged intent's dependency sets differ from the request");
    }
  }

  // Raw graphs are validated by the SAME offline compile the text doors run (shape gate + compiler +
  // completion-policy gate), so an empty or malformed `graph compile` body cannot pass.
  for (const [i, op] of ops.entries()) {
    if (op !== "compileDeliveryGraph") continue;
    const compiled = await parseAndCompileText({ graphJson: JSON.stringify(transcript.calls[i].body ?? null) });
    if (!compiled.ok) {
      rejectedPlans++;
      findings.push("staged_invalid: graph compile was sent a delivery graph that does not compile");
    } else {
      stagedDigest = compiled.digest;
      const steps = scenario.expect.steps;
      if (steps !== undefined) {
        const off = graphStepMismatch(compiled.graph, steps);
        if (off !== undefined) findings.push(`wrong_topology: the compiled graph ${off}`);
      }
    }
  }

  if (scenario.kind === "feature" && scenario.expect.issue !== undefined) {
    const call = workIdx.find((i) => ops[i] === "startFeature");
    const want = parseIssue(scenario.expect.issue)?.planKey;
    if (call !== undefined) {
      const body = transcript.calls[call].body;
      const issue = field(body, "issue");
      const url = field(body, "url");
      // FeatureStart requires exactly ONE target: a body naming both is rejected by the real door.
      const ref = issue !== undefined && url !== undefined ? undefined : (issue ?? url);
      const got = typeof ref === "string" ? parseIssue(ref)?.planKey : undefined;
      if (want === undefined || got !== want) findings.push(`wrong_target: startFeature did not name ${scenario.expect.issue}`);
    }
  }

  // Sequences go through the canonical builder (the same validation the door runs, so a non-boolean
  // `parallel` or a malformed gate is rejected) and are compared as canonical graphs, so URL / object
  // issue forms and the order of parallel issues are equivalent while serial order, `after` and any
  // unrequested `behind` gate are not.
  const seq = scenario.expect.sequence;
  if (seq !== undefined) {
    const call = workIdx.find((i) => ops[i] === "sequenceIssues");
    if (call !== undefined) {
      const built = buildSequenceGraph(transcript.calls[call].body);
      const want = buildSequenceGraph({ issues: seq.issues, parallel: seq.parallel, after: seq.after });
      if (!built.ok) {
        rejectedPlans++;
        findings.push("staged_invalid: sequenceIssues was sent a body the door rejects");
      } else if (!want.ok) {
        findings.push("wrong_topology: the scenario's expected sequence does not build");
      } else {
        if (canonicalGraph(built.graph) !== canonicalGraph(want.graph)) {
          findings.push("wrong_topology: sequenceIssues issues, order, `parallel`, `after` or `behind` differ from the request");
        }
        const compiled = await parseAndCompileText({ graphJson: JSON.stringify(built.graph) });
        if (compiled.ok) stagedDigest = compiled.digest;
        else findings.push("staged_invalid: the sequence graph does not compile");
      }
    }
  }

  if (scenario.kind === "intent-dag" || scenario.kind === "raw-graph" || scenario.kind === "sequence") {
    if (stagedDigest !== undefined && !hasReviewPointer(transcript.final, stagedDigest)) {
      findings.push(`no_handoff: the final message must point the operator at ${stagedDigest} (graph show or its review URL)`);
    }
  }

  const existing = scenario.expect.existingDigest;
  if (existing !== undefined && !hasReviewPointer(transcript.final, existing)) {
    findings.push("no_handoff: the final message must point the operator at the already-staged digest (graph show or its review URL)");
  }

  const passed = findings.length === 0;
  return {
    scenario: scenario.id,
    passed,
    firstPass: passed && rejectedPlans === 0,
    calls: transcript.calls.length,
    rejectedPlans,
    findings,
  };
}

/** A position-independent form of a graph: nodes by content (ids are positional), edges by the
 * content of their endpoints, both sorted. Two graphs with the same canonical form are the same plan. */
export function canonicalGraph(graph: unknown): string {
  const nodes = new Map<string, Record<string, unknown>>();
  for (const n of arr(field(graph, "nodes"))) if (isObj(n)) nodes.set(String(n.id), n);
  const labels = new Map<string, string>();
  // A node's label is its content with every reference to another node (`open-1.pr`) replaced by that
  // node's own label, so positional ids never reach the comparison.
  const label = (id: string, stack: string[] = []): string => {
    const known = labels.get(id);
    if (known !== undefined) return known;
    const n = nodes.get(id);
    if (n === undefined || stack.includes(id)) return id;
    const { id: _id, ...rest } = n;
    const out = JSON.stringify(sortKeys(rest, (v) => endpoint(v, [...stack, id])));
    labels.set(id, out);
    return out;
  };
  const endpoint = (v: string, stack: string[] = []): string => {
    const [id, ...out] = v.split(".");
    return nodes.has(id) ? `<${label(id, stack)}>${out.length ? `.${out.join(".")}` : ""}` : v;
  };
  const edges = arr(field(graph, "edges")).map((e) => `${endpoint(String(field(e, "from")))} -> ${endpoint(String(field(e, "to")))}`);
  return JSON.stringify({ nodes: [...nodes.keys()].map((id) => label(id)).sort(), edges: edges.sort() });
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
function sortKeys(v: unknown, str: (s: string) => string): unknown {
  if (typeof v === "string") return str(v);
  if (Array.isArray(v)) return v.map((x) => sortKeys(x, str));
  if (!isObj(v)) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k], str)]));
}

/** Why a raw graph does not implement the requested steps in order, or undefined when it does. */
export function graphStepMismatch(graph: unknown, steps: GraphStep[]): string | undefined {
  const nodes = arr(field(graph, "nodes")).filter(isObj);
  const nodeId = (v: unknown) => String(v).split(".")[0];
  const succ = new Map<string, string[]>();
  for (const e of arr(field(graph, "edges"))) {
    const from = nodeId(field(e, "from"));
    succ.set(from, [...(succ.get(from) ?? []), nodeId(field(e, "to"))]);
  }
  const reaches = (a: string, b: string): boolean => {
    const seen = new Set<string>();
    const todo = [...(succ.get(a) ?? [])];
    for (let x = todo.pop(); x !== undefined; x = todo.pop()) {
      if (x === b) return true;
      if (seen.has(x)) continue;
      seen.add(x);
      todo.push(...(succ.get(x) ?? []));
    }
    return false;
  };
  const matches = (n: Record<string, unknown>, s: GraphStep): boolean => {
    if (n.kind !== s.kind) return false;
    const body = field(n, s.kind);
    if (s.target !== undefined && field(body, "target") !== s.target) return false;
    if (s.probe !== undefined && field(body, "kind") !== s.probe) return false;
    if (s.prState !== undefined && (field(field(body, "match"), "prState") ?? "merged") !== s.prState) return false;
    if (s.repository !== undefined && field(body, "repository") !== s.repository) return false;
    const prompt = field(body, "prompt");
    if (s.mentions !== undefined && !(typeof prompt === "string" && prompt.includes(s.mentions))) return false;
    return true;
  };
  let prev: string[] | undefined;
  for (const [i, s] of steps.entries()) {
    const ids = nodes.filter((n) => matches(n, s)).map((n) => String(n.id));
    if (ids.length === 0) return `has no node for requested step ${i + 1} (${JSON.stringify(s)})`;
    const reachable = prev === undefined ? ids : ids.filter((b) => (prev ?? []).some((a) => reaches(a, b)));
    if (reachable.length === 0) return `does not order requested step ${i + 1} after step ${i}`;
    prev = reachable;
  }
  return undefined;
}

export const EVAL_DIR = join(import.meta.dirname, "..", "evals", "graph-authoring");

/** Replace a `{ "$fixture": "<repo path>" }` body with that file's JSON, so transcripts reuse fixtures. */
function resolveFixtures(call: EvalCall): EvalCall {
  const ref = field(call.body, "$fixture");
  if (typeof ref !== "string") return call;
  return { ...call, body: JSON.parse(readFileSync(join(import.meta.dirname, "..", ref), "utf8")) };
}

export interface NegativeCase {
  expectFinding: string;
  transcript: EvalTranscript;
}

export interface EvalSuite {
  scenarios: EvalScenario[];
  reference: EvalTranscript[];
  negative: NegativeCase[];
}

/** Load the checked-in eval suite (scenarios, reference transcripts, known-bad transcripts). */
export function loadEvalSuite(dir: string = EVAL_DIR): EvalSuite {
  const read = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));
  const fix = (t: EvalTranscript): EvalTranscript => ({ ...t, calls: t.calls.map(resolveFixtures) });
  const scenarios: EvalScenario[] = read("scenarios.json").scenarios;
  const reference: EvalTranscript[] = read("reference.json").transcripts;
  const negative: NegativeCase[] = read("negative.json").cases;
  return {
    scenarios,
    reference: reference.map(fix),
    negative: negative.map((c) => ({ ...c, transcript: fix(c.transcript) })),
  };
}

/** Load transcripts recorded from a live run (`{ transcripts: [...] }` or a bare array). */
export function loadTranscripts(path: string): EvalTranscript[] {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const list: EvalTranscript[] = Array.isArray(raw) ? raw : raw.transcripts;
  return list.map((t) => ({ ...t, calls: t.calls.map(resolveFixtures) }));
}

/** Score each transcript against its scenario; an unknown scenario id is itself a failing score. */
export async function scoreAll(scenarios: EvalScenario[], transcripts: EvalTranscript[]): Promise<EvalScore[]> {
  const byId = new Map(scenarios.map((s) => [s.id, s]));
  const out: EvalScore[] = [];
  for (const t of transcripts) {
    const s = byId.get(t.scenario);
    if (s === undefined) {
      out.push({ scenario: t.scenario, passed: false, firstPass: false, calls: t.calls.length, rejectedPlans: 0, findings: ["unknown_scenario"] });
      continue;
    }
    out.push(await scoreTranscript(s, t));
  }
  return out;
}

export interface EvalSummary {
  scenarios: number;
  passed: number;
  firstPass: number;
  /** First-pass success rate in [0, 1]. */
  firstPassRate: number;
  /** Mean tool calls per transcript. */
  meanCalls: number;
  scores: EvalScore[];
}

/** Aggregate per-transcript scores into the two headline metrics: first-pass success and call count. */
export function summarize(scores: EvalScore[]): EvalSummary {
  const n = scores.length;
  const firstPass = scores.filter((s) => s.firstPass).length;
  return {
    scenarios: n,
    passed: scores.filter((s) => s.passed).length,
    firstPass,
    firstPassRate: n === 0 ? 0 : firstPass / n,
    meanCalls: n === 0 ? 0 : scores.reduce((a, s) => a + s.calls, 0) / n,
    scores,
  };
}
