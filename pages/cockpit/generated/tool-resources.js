// @generated from app/toolResources.ts by scripts/build-cockpit-browser.ts — DO NOT EDIT.
//
// Browser ESM derived (type-strip only) from the typed transcript core so pages/cockpit/mount.js
// renders the agentic transcript from ONE source of truth (#660). Regenerate with:
//   node --experimental-strip-types scripts/build-cockpit-browser.ts

// Bash resource measurements from Agent History (issue #1552, part of #1551).
//
// A nano-coder worker reports wall time, user/system CPU and OS maximum RSS of a foreground Bash
// command as the TERMINAL `OBJECT` content block of that command's `TOOL_RESULT` history item, with
// `object.kind = "nano.toolResources.v1"` (producer: nano-coder `wait4` on the child; relay:
// c8ctl-plugin-nano `tool-resources.mjs`). This module is the ONE parser both the cockpit and the
// compute projection consume — never re-parse the block elsewhere.
//
// Rules (from the epic's decisions):
// - Missing measurements are NOT zero. Absent, unknown-version and malformed telemetry are distinct
//   `unmeasured` cases; the run is never discarded and no value is inferred.
// - CPU is additive (user + system). Effective cores = cpu / wall, and is `null` when wall is 0.
// - Maximum RSS is an OS high-water mark: peaks are combined with `max`, never summed.
// - Only the allowlisted counters leave the parser — no command, output or environment data.
/** The `object.kind` of a v1 resource block. */
export const TOOL_RESOURCES_KIND_V1 = "nano.toolResources.v1";
/** Every version of the family shares this prefix; another suffix is an unknown version. */
const KIND_PREFIX = "nano.toolResources.";
/** The allowlisted counters, in wire order. */
export const TOOL_RESOURCE_FIELDS = ["wallUs", "userUs", "systemUs", "maxRssBytes"];
function isRecordObject(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}
/** True when the history item is the result of a Bash tool call. */
export function isBashToolResult(rec) {
    return rec.role === "TOOL_RESULT" && rec.toolCalls.some((c) => c.toolName.toLowerCase() === "bash");
}
/** Parse a resource block's `object` payload (the value of an OBJECT content block). Returns `null`
 *  for an object outside the `nano.toolResources.*` family (unrelated — ignore it). */
export function parseToolResourcesObject(object) {
    if (!isRecordObject(object))
        return null;
    const kind = object.kind;
    if (typeof kind !== "string" || !kind.startsWith(KIND_PREFIX))
        return null;
    if (kind !== TOOL_RESOURCES_KIND_V1)
        return { status: "unmeasured", reason: "unknown_version" };
    const values = [];
    for (const key of TOOL_RESOURCE_FIELDS) {
        const v = object[key];
        if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
            return { status: "unmeasured", reason: "malformed" };
        values.push(v);
    }
    const [wallUs = 0, userUs = 0, systemUs = 0, maxRssBytes = 0] = values;
    const cpuUs = userUs + systemUs;
    if (!Number.isSafeInteger(cpuUs))
        return { status: "unmeasured", reason: "malformed" };
    return { status: "measured", measurement: { wallUs, userUs, systemUs, maxRssBytes, cpuUs } };
}
/** Parse the terminal OBJECT of one history item. Non-Bash / non-TOOL_RESULT items are
 *  `not_applicable`; a Bash result without a terminal resource block is `unmeasured: absent`. */
export function parseBashToolResources(rec) {
    if (!isBashToolResult(rec))
        return { status: "not_applicable" };
    const last = rec.content.at(-1);
    if (last?.contentType === "OBJECT") {
        const parsed = parseToolResourcesObject(last.object);
        if (parsed)
            return parsed;
    }
    return { status: "unmeasured", reason: "absent" };
}
/** Effective cores (cpu / wall), or `null` when wall time is 0 — never divide by zero. */
export function effectiveCores(m) {
    return m.wallUs > 0 ? m.cpuUs / m.wallUs : null;
}
export function summariseToolResources(parses) {
    const unmeasured = { absent: 0, unknown_version: 0, malformed: 0 };
    let measured = 0;
    let wallUs = 0;
    let cpuUs = 0;
    let peak = null;
    for (const p of parses) {
        if (p.status === "unmeasured")
            unmeasured[p.reason] += 1;
        else if (p.status === "measured") {
            measured += 1;
            wallUs += p.measurement.wallUs;
            cpuUs += p.measurement.cpuUs;
            peak = Math.max(peak ?? 0, p.measurement.maxRssBytes);
        }
    }
    return { measured, unmeasured, wallUs, cpuUs, peakMaxRssBytes: peak };
}
