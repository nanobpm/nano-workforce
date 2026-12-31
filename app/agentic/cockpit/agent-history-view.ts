// The cockpit engine-native "agent history" view-model (ADR 0056, issue #745/#747, umbrella #746).
//
// A pure, deterministic projection of the engine AgentInstance / AgentHistory read model
// (`GET /agentic/agent-instances` + `…/{agentInstanceKey}/history`, served from
// `@nanobpm/urban`'s EngineClient `searchAgentInstances` / `searchAgentInstanceHistory`) onto the
// shapes the cockpit's HISTORICAL (settled) transcript + metrics view renders. This is the CONSUMER
// half of the durable-agent-transcript work: settled history now derives from engine truth, keyed by
// AGENT-INSTANCE / PROCESS / ELEMENT-INSTANCE keys — never the slash-bearing `job:<jobKey>` relay
// stream id (so the #744 gateway-proxy bug class is moot for historical reads). The token-granular
// relay stays the LIVE overlay only.
//
// Like its sibling `./supply-view.ts`, it is framework-free and
// side-effect-free: the same report always yields the same view, so it renders identically embedded
// (App View) and standalone, and is unit-testable on Node with no browser.

import type {
  AgentHistoryRecord,
  AgentHistory as AgentHistoryReport,
  AgentInstanceList as AgentInstanceListReport,
  AgentInstance as AgentInstanceReport,
} from "../../../nano-generated/api-io.d.ts";
import {
  effectiveCores,
  parseBashToolResources,
  summariseToolResources,
  type ToolResourceMeasurement,
  type ToolResourceParse,
} from "../../toolResources.ts";

export type { AgentHistoryReport, AgentInstanceListReport };

/** One agent-instance row in the renderable historical-sessions list. */
export interface AgentSessionView {
  /** The engine-unique agent-instance key — the identity the history read is keyed on. */
  readonly agentInstanceKey: string;
  /** A single stable human label for the run's process / element (falls back to the instance key). */
  readonly label: string;
  /** The engine lifecycle status (a bare string, e.g. COMPLETED / THINKING / IDLE). */
  readonly status: string;
  /** Whether the engine reports the run as over, so no turn can follow. */
  readonly finished: boolean;
  /** Whether the agent is working right now, so more turns are on their way. False for a parked (IDLE) run. */
  readonly working: boolean;
  /** Changes whenever the engine reports new progress on the run; see {@link agentRunRevision}. */
  readonly revision: string;
  /** The owning process-instance key. */
  readonly processInstanceKey: string;
  /** The BPMN element id (AI-agent task) that owns the instance, when reported. */
  readonly elementId?: string;
  /** A compact human token/call rollup (e.g. "1.2k in · 340 out · 3 calls · 5 tools"), when metrics exist. */
  readonly metrics?: string;
  /** When the run was captured — completionDate when sealed, else lastUpdatedDate, else creationDate. */
  readonly capturedAt?: string;
}

/** The full renderable historical-sessions list view. */
export interface AgentSessionsView {
  readonly sessions: readonly AgentSessionView[];
  readonly count: number;
}

/** One tool call in a rendered turn. */
export interface AgentTurnToolCallView {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly elementId?: string;
}

/** One conversation turn in the renderable history. */
export interface AgentTurnView {
  readonly historyItemKey: string;
  readonly loopIteration: number;
  readonly role: AgentHistoryRecord["role"];
  /** The turn's text content blocks, joined newest-in-order (empty when the turn is non-textual). */
  readonly text: string;
  readonly toolCalls: readonly AgentTurnToolCallView[];
  /** A compact per-turn token/duration rollup, when metrics exist. */
  readonly metrics?: string;
  /** When the turn was produced (ISO-8601), when the engine reports it. */
  readonly producedAt?: string;
  /** The measured compute of a Bash TOOL_RESULT (issue #1556), only when its resource block parsed. */
  readonly compute?: AgentTurnComputeView;
  /** The turn's compact heading timestamp (`HH:MM:SS`, UTC), when `producedAt` parses. */
  readonly time?: string;
}

/** Display strings for one measured Bash command (issue #1556). Rendered, never raw telemetry. */
export interface AgentTurnComputeView {
  /** Wall-clock elapsed, e.g. "1.2s". */
  readonly elapsed: string;
  /** CPU seconds (user + system), e.g. "0.80s CPU". */
  readonly cpu: string;
  /** The command's OS maximum RSS (a per-process high-water mark — NOT peak tree memory). */
  readonly maxRss: string;
  /** Effective cores (cpu / wall), or "n/a" when wall time is zero. */
  readonly cores: string;
}

/** The session compute header over the history's Bash results (issue #1556). */
export interface AgentHistoryComputeView {
  /** Bash results carrying a valid measurement. */
  readonly measured: number;
  /** Every Bash result (measured + unmeasured) — the eligible population. */
  readonly eligible: number;
  /** Summed CPU over measured commands, or undefined when none measured. */
  readonly cpu?: string;
  /** The highest single-command OS max RSS, or undefined when none measured. */
  readonly highestCommandRss?: string;
  /** True when the report holds fewer items than the engine says exist (page truncated). */
  readonly partial: boolean;
  /** True when the caller read the history through a role / iteration / element filter. */
  readonly filtered: boolean;
  /** One compact header line, e.g. "CPU 3.20s · highest command RSS 512 MiB · 4/5 measured". */
  readonly summary: string;
}

/** The full renderable history for one agent instance: its rolled-up header + ordered turns. */
export interface AgentHistoryView {
  readonly agentInstanceKey: string;
  /** The owning instance summary row, when the engine still reports it. */
  readonly instance?: AgentSessionView;
  readonly turns: readonly AgentTurnView[];
  readonly count: number;
  /** Session compute over Bash results; absent when the history has no Bash result at all. */
  readonly compute?: AgentHistoryComputeView;
}

/** Options describing how the history report was read. */
export interface AgentHistoryViewOptions {
  /** The report was read with a role / loopIteration / elementInstanceKey filter. */
  readonly filtered?: boolean;
}

/** A single stable human label for an agent run's process / element (empty parts dropped). */
function instanceLabel(i: AgentInstanceReport): string {
  const parts: string[] = [];
  if (i.processDefinitionId !== undefined && i.processDefinitionId !== "") parts.push(i.processDefinitionId);
  if (i.elementId !== undefined && i.elementId !== "") parts.push(i.elementId);
  if (i.processInstanceKey !== "") parts.push(`inst ${i.processInstanceKey}`);
  if (parts.length > 0) return parts.join(" \u00b7 ");
  return i.agentInstanceKey;
}

/** Render a token count compactly (e.g. 1234 -> "1.2k"), stable and locale-free. */
function humanCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Render a duration (ms) compactly (e.g. "1.2s", "340ms"), or undefined when absent/zero. */
function humanMs(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function instanceMetrics(i: AgentInstanceReport): string | undefined {
  const m = i.metrics;
  if (m === undefined) return undefined;
  return `${humanCount(m.inputTokens)} in \u00b7 ${humanCount(m.outputTokens)} out \u00b7 ${m.modelCalls} calls \u00b7 ${m.toolCalls} tools`;
}

function turnMetrics(r: AgentHistoryRecord): string | undefined {
  const m = r.metrics;
  if (m === undefined) return undefined;
  const dur = humanMs(m.durationMs);
  const base = `${humanCount(m.inputTokens)} in \u00b7 ${humanCount(m.outputTokens)} out`;
  return dur !== undefined ? `${base} \u00b7 ${dur}` : base;
}

/** Render microseconds as seconds ("0.00s"). */
function humanSecondsUs(us: number): string {
  return `${(us / 1_000_000).toFixed(2)}s`;
}

/** Render bytes in binary units (stable, locale-free). */
export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  return `${(n / 1024 ** 3).toFixed(2)} GiB`;
}

function turnCompute(m: ToolResourceMeasurement): AgentTurnComputeView {
  const cores = effectiveCores(m);
  return {
    elapsed: humanSecondsUs(m.wallUs),
    cpu: `${humanSecondsUs(m.cpuUs)} CPU`,
    maxRss: `max RSS ${humanBytes(m.maxRssBytes)}`,
    cores: cores === null ? "cores n/a" : `${cores.toFixed(2)} cores`,
  };
}

/** A compact `HH:MM:SS` heading timestamp in UTC for an ISO instant; undefined when unparseable. */
export function turnTime(iso: string | undefined): string | undefined {
  if (iso === undefined || iso === "") return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** The textual content of a turn: TEXT blocks joined in order (non-textual/empty blocks dropped). */
function turnText(r: AgentHistoryRecord): string {
  const texts: string[] = [];
  for (const b of r.content) {
    if (b.contentType === "TEXT" && b.text !== undefined && b.text !== "") texts.push(b.text);
  }
  return texts.join("\n");
}

/** Whether the engine reports a run as over. A history read whose instance is finished is final. */
export function agentRunFinished(i: AgentInstanceReport | undefined): boolean {
  return i !== undefined && (i.status === "COMPLETED" || (i.completionDate !== undefined && i.completionDate !== ""));
}

/** The statuses of an agent at work. Any other status, known or not, means no turn is being produced. */
const WORKING_STATUSES: ReadonlySet<string> = new Set(["INITIALIZING", "TOOL_DISCOVERY", "THINKING", "TOOL_CALLING"]);

/** What the engine reported about a run's progress. Two reads that agree on it saw the same turns. */
export function agentRunRevision(i: AgentInstanceReport | undefined): string {
  const m = i?.metrics;
  return JSON.stringify([
    i?.status,
    i?.lastUpdatedDate,
    i?.completionDate,
    m?.inputTokens,
    m?.outputTokens,
    m?.modelCalls,
    m?.toolCalls,
  ]);
}

/** The open run and what its last history read reported. */
export interface OpenHistory {
  readonly agentInstanceKey: string | undefined;
  /** The read reported the run as finished. */
  readonly final: boolean;
  /** The {@link agentRunRevision} the read reported. */
  readonly revision: string | undefined;
  /** The caller knows the run's job ended, even if the list still reports the agent at work. */
  readonly jobEnded?: boolean;
}

/**
 * Whether the OPEN run's history must be read again. It does not matter who opened the run.
 *
 * - Read as finished: never, no turn can follow.
 * - Finished, or too old for the bounded list: yes, until a read reports it finished.
 * - At work: no, so its turns are not redrawn under the reader, unless its job is known to have ended.
 * - Parked: a successful job leaves its run IDLE until the process ends, and a later job may resume it.
 *   So it is never final, but it is read again only when the list reports progress the read did not see.
 */
export function openHistoryOutdated(sessions: readonly AgentSessionView[], open: OpenHistory): boolean {
  if (open.agentInstanceKey === undefined || open.final) return false;
  const listed = sessions.find((s) => s.agentInstanceKey === open.agentInstanceKey);
  if (listed === undefined || listed.finished) return true;
  if (listed.working) return open.jobEnded === true;
  return listed.revision !== open.revision;
}

/** Project one engine {@link AgentInstanceReport} onto a renderable {@link AgentSessionView}. */
export function agentSessionView(i: AgentInstanceReport): AgentSessionView {
  const metrics = instanceMetrics(i);
  const capturedAt = i.completionDate ?? i.lastUpdatedDate ?? i.creationDate;
  return {
    agentInstanceKey: i.agentInstanceKey,
    label: instanceLabel(i),
    status: i.status,
    finished: agentRunFinished(i),
    working: !agentRunFinished(i) && WORKING_STATUSES.has(i.status),
    revision: agentRunRevision(i),
    processInstanceKey: i.processInstanceKey,
    ...(i.elementId !== undefined && i.elementId !== "" ? { elementId: i.elementId } : {}),
    ...(metrics !== undefined ? { metrics } : {}),
    ...(capturedAt !== undefined && capturedAt !== "" ? { capturedAt } : {}),
  };
}

/**
 * Derive the renderable historical-sessions list from the engine AgentInstance list report.
 *
 * Pure and total: re-sorts newest-captured-first (stable on the instance key) so the view is
 * diff-friendly regardless of the report's incoming order; no input mutates and no I/O happens.
 */
export function agentSessionsView(report: AgentInstanceListReport): AgentSessionsView {
  const sessions = report.items
    .map(agentSessionView)
    .sort((a, b) => {
      const byTime = (b.capturedAt ?? "").localeCompare(a.capturedAt ?? "");
      return byTime !== 0 ? byTime : a.agentInstanceKey.localeCompare(b.agentInstanceKey);
    });
  return { sessions, count: sessions.length };
}

/** Project one engine {@link AgentHistoryRecord} onto a renderable {@link AgentTurnView}. */
export function agentTurnView(r: AgentHistoryRecord, parse: ToolResourceParse = parseBashToolResources(r)): AgentTurnView {
  const metrics = turnMetrics(r);
  const compute = parse.status === "measured" ? turnCompute(parse.measurement) : undefined;
  const time = turnTime(r.producedAt);
  return {
    historyItemKey: r.historyItemKey,
    loopIteration: r.loopIteration,
    role: r.role,
    text: turnText(r),
    toolCalls: r.toolCalls.map((c) => ({
      toolCallId: c.toolCallId,
      toolName: c.toolName,
      ...(c.elementId !== undefined && c.elementId !== "" ? { elementId: c.elementId } : {}),
    })),
    ...(metrics !== undefined ? { metrics } : {}),
    ...(r.producedAt !== undefined && r.producedAt !== "" ? { producedAt: r.producedAt } : {}),
    ...(time !== undefined ? { time } : {}),
    ...(compute !== undefined ? { compute } : {}),
  };
}

/** Session compute over the report's Bash results, de-duplicated by `historyItemKey`. */
function historyCompute(
  items: readonly AgentHistoryRecord[],
  parses: readonly ToolResourceParse[],
  partial: boolean,
  filtered: boolean,
): AgentHistoryComputeView | undefined {
  const seen = new Set<string>();
  const unique: ToolResourceParse[] = [];
  items.forEach((r, i) => {
    if (seen.has(r.historyItemKey)) return;
    seen.add(r.historyItemKey);
    const p = parses[i];
    if (p !== undefined && p.status !== "not_applicable") unique.push(p);
  });
  if (unique.length === 0) {
    // No Bash results to measure: keep only the scope warnings (never invent CPU/RSS figures).
    if (!partial && !filtered) return undefined;
    const scope: string[] = [];
    if (partial) scope.push("partial history");
    if (filtered) scope.push("filtered history");
    return { measured: 0, eligible: 0, partial, filtered, summary: scope.join(" \u00b7 ") };
  }
  const t = summariseToolResources(unique);
  const eligible = unique.length;
  const parts: string[] = [];
  const cpu = t.measured > 0 ? humanSecondsUs(t.cpuUs) : undefined;
  const highestCommandRss = t.peakMaxRssBytes !== null ? humanBytes(t.peakMaxRssBytes) : undefined;
  if (cpu !== undefined) parts.push(`CPU ${cpu}`);
  if (highestCommandRss !== undefined) parts.push(`highest command RSS ${highestCommandRss}`);
  parts.push(`${t.measured}/${eligible} commands measured`);
  if (partial) parts.push("partial history");
  if (filtered) parts.push("filtered history");
  return {
    measured: t.measured,
    eligible,
    ...(cpu !== undefined ? { cpu } : {}),
    ...(highestCommandRss !== undefined ? { highestCommandRss } : {}),
    partial,
    filtered,
    summary: parts.join(" \u00b7 "),
  };
}

/**
 * Derive one agent instance's renderable history from the engine AgentHistory report. The transport
 * already orders records (loopIteration, then creation-ordered key); this projection preserves that
 * order. Pure and total; no I/O.
 */
export function agentHistoryView(report: AgentHistoryReport, options: AgentHistoryViewOptions = {}): AgentHistoryView {
  const parses = report.items.map((r) => parseBashToolResources(r));
  const turns = report.items.map((r, i) => agentTurnView(r, parses[i]));
  const partial = Number.isFinite(report.page.totalItems) && report.page.totalItems > report.items.length;
  const compute = historyCompute(report.items, parses, partial, options.filtered === true);
  return {
    agentInstanceKey: report.agentInstanceKey,
    ...(report.instance !== undefined ? { instance: agentSessionView(report.instance) } : {}),
    turns,
    count: turns.length,
    ...(compute !== undefined ? { compute } : {}),
  };
}
