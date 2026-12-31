// @generated from app/agentic/cockpit/agent-history-view.ts by scripts/build-cockpit-browser.ts — DO NOT EDIT.
//
// Browser ESM derived (type-strip only) from the typed transcript core so pages/cockpit/mount.js
// renders the agentic transcript from ONE source of truth (#660). Regenerate with:
//   node --experimental-strip-types scripts/build-cockpit-browser.ts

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
import { effectiveCores, parseBashToolResources, summariseToolResources, } from "./tool-resources.js";
/** A single stable human label for an agent run's process / element (empty parts dropped). */
function instanceLabel(i) {
    const parts = [];
    if (i.processDefinitionId !== undefined && i.processDefinitionId !== "")
        parts.push(i.processDefinitionId);
    if (i.elementId !== undefined && i.elementId !== "")
        parts.push(i.elementId);
    if (i.processInstanceKey !== "")
        parts.push(`inst ${i.processInstanceKey}`);
    if (parts.length > 0)
        return parts.join(" \u00b7 ");
    return i.agentInstanceKey;
}
/** Render a token count compactly (e.g. 1234 -> "1.2k"), stable and locale-free. */
function humanCount(n) {
    if (!Number.isFinite(n) || n < 0)
        return "0";
    if (n < 1000)
        return String(n);
    if (n < 1_000_000)
        return `${(n / 1000).toFixed(1)}k`;
    return `${(n / 1_000_000).toFixed(1)}M`;
}
/** Render a duration (ms) compactly (e.g. "1.2s", "340ms"), or undefined when absent/zero. */
function humanMs(ms) {
    if (ms === undefined || !Number.isFinite(ms) || ms <= 0)
        return undefined;
    if (ms < 1000)
        return `${Math.round(ms)}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
}
function instanceMetrics(i) {
    const m = i.metrics;
    if (m === undefined)
        return undefined;
    return `${humanCount(m.inputTokens)} in \u00b7 ${humanCount(m.outputTokens)} out \u00b7 ${m.modelCalls} calls \u00b7 ${m.toolCalls} tools`;
}
function turnMetrics(r) {
    const m = r.metrics;
    if (m === undefined)
        return undefined;
    const dur = humanMs(m.durationMs);
    const base = `${humanCount(m.inputTokens)} in \u00b7 ${humanCount(m.outputTokens)} out`;
    return dur !== undefined ? `${base} \u00b7 ${dur}` : base;
}
/** Render microseconds as seconds ("0.00s"). */
function humanSecondsUs(us) {
    return `${(us / 1_000_000).toFixed(2)}s`;
}
/** Render bytes in binary units (stable, locale-free). */
export function humanBytes(n) {
    if (n < 1024)
        return `${n} B`;
    if (n < 1024 ** 2)
        return `${(n / 1024).toFixed(1)} KiB`;
    if (n < 1024 ** 3)
        return `${(n / 1024 ** 2).toFixed(1)} MiB`;
    return `${(n / 1024 ** 3).toFixed(2)} GiB`;
}
function turnCompute(m) {
    const cores = effectiveCores(m);
    return {
        elapsed: humanSecondsUs(m.wallUs),
        cpu: `${humanSecondsUs(m.cpuUs)} CPU`,
        maxRss: `max RSS ${humanBytes(m.maxRssBytes)}`,
        cores: cores === null ? "cores n/a" : `${cores.toFixed(2)} cores`,
    };
}
/** A compact `HH:MM:SS` heading timestamp in UTC for an ISO instant; undefined when unparseable. */
export function turnTime(iso) {
    if (iso === undefined || iso === "")
        return undefined;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms))
        return undefined;
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
/** The textual content of a turn: TEXT blocks joined in order (non-textual/empty blocks dropped). */
function turnText(r) {
    const texts = [];
    for (const b of r.content) {
        if (b.contentType === "TEXT" && b.text !== undefined && b.text !== "")
            texts.push(b.text);
    }
    return texts.join("\n");
}
/** Whether the engine reports a run as over. A history read whose instance is finished is final. */
export function agentRunFinished(i) {
    return i !== undefined && (i.status === "COMPLETED" || (i.completionDate !== undefined && i.completionDate !== ""));
}
/** The statuses of an agent at work. Any other status, known or not, means no turn is being produced. */
const WORKING_STATUSES = new Set(["INITIALIZING", "TOOL_DISCOVERY", "THINKING", "TOOL_CALLING"]);
/** What the engine reported about a run's progress. Two reads that agree on it saw the same turns. */
export function agentRunRevision(i) {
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
/**
 * Whether the OPEN run's history must be read again. It does not matter who opened the run.
 *
 * - Read as finished: never, no turn can follow.
 * - Finished, or too old for the bounded list: yes, until a read reports it finished.
 * - At work: no, so its turns are not redrawn under the reader, unless its job is known to have ended.
 * - Parked: a successful job leaves its run IDLE until the process ends, and a later job may resume it.
 *   So it is never final, but it is read again only when the list reports progress the read did not see.
 */
export function openHistoryOutdated(sessions, open) {
    if (open.agentInstanceKey === undefined || open.final)
        return false;
    const listed = sessions.find((s) => s.agentInstanceKey === open.agentInstanceKey);
    if (listed === undefined || listed.finished)
        return true;
    if (listed.working)
        return open.jobEnded === true;
    return listed.revision !== open.revision;
}
/** Project one engine {@link AgentInstanceReport} onto a renderable {@link AgentSessionView}. */
export function agentSessionView(i) {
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
export function agentSessionsView(report) {
    const sessions = report.items
        .map(agentSessionView)
        .sort((a, b) => {
        const byTime = (b.capturedAt ?? "").localeCompare(a.capturedAt ?? "");
        return byTime !== 0 ? byTime : a.agentInstanceKey.localeCompare(b.agentInstanceKey);
    });
    return { sessions, count: sessions.length };
}
/** Project one engine {@link AgentHistoryRecord} onto a renderable {@link AgentTurnView}. */
export function agentTurnView(r, parse = parseBashToolResources(r)) {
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
function historyCompute(items, parses, partial, filtered) {
    const seen = new Set();
    const unique = [];
    items.forEach((r, i) => {
        if (seen.has(r.historyItemKey))
            return;
        seen.add(r.historyItemKey);
        const p = parses[i];
        if (p !== undefined && p.status !== "not_applicable")
            unique.push(p);
    });
    if (unique.length === 0) {
        // No Bash results to measure: keep only the scope warnings (never invent CPU/RSS figures).
        if (!partial && !filtered)
            return undefined;
        const scope = [];
        if (partial)
            scope.push("partial history");
        if (filtered)
            scope.push("filtered history");
        return { measured: 0, eligible: 0, partial, filtered, summary: scope.join(" \u00b7 ") };
    }
    const t = summariseToolResources(unique);
    const eligible = unique.length;
    const parts = [];
    const cpu = t.measured > 0 ? humanSecondsUs(t.cpuUs) : undefined;
    const highestCommandRss = t.peakMaxRssBytes !== null ? humanBytes(t.peakMaxRssBytes) : undefined;
    if (cpu !== undefined)
        parts.push(`CPU ${cpu}`);
    if (highestCommandRss !== undefined)
        parts.push(`highest command RSS ${highestCommandRss}`);
    parts.push(`${t.measured}/${eligible} commands measured`);
    if (partial)
        parts.push("partial history");
    if (filtered)
        parts.push("filtered history");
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
export function agentHistoryView(report, options = {}) {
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
