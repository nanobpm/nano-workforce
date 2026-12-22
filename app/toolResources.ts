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

import type { AgentHistoryRecord } from "@nanobpm/urban";

/** The `object.kind` of a v1 resource block. */
export const TOOL_RESOURCES_KIND_V1 = "nano.toolResources.v1";
/** Every version of the family shares this prefix; another suffix is an unknown version. */
const KIND_PREFIX = "nano.toolResources.";
/** The allowlisted counters, in wire order. */
export const TOOL_RESOURCE_FIELDS = ["wallUs", "userUs", "systemUs", "maxRssBytes"] as const;

/** A measured foreground Bash command. Only allowlisted fields; `cpuUs = userUs + systemUs`. */
export interface ToolResourceMeasurement {
  readonly wallUs: number;
  readonly userUs: number;
  readonly systemUs: number;
  readonly maxRssBytes: number;
  readonly cpuUs: number;
  /** The optional sampled memory integral (issue #1825, producer nano-coder #601). Absent on legacy
   *  rows; an invalid sample never invalidates the CPU/RSS counters above. */
  readonly memory: MemorySampleParse;
}

/** The `memorySample.scope` the v1 sample contract defines. */
export const MEMORY_SAMPLE_SCOPE = "process-tree";
/** MiB·ms per GiB·s: 1024 MiB/GiB × 1000 ms/s. Sum MiB·ms first, convert once. */
export const MIB_MS_PER_GIB_S = 1_024_000;

/** A validated v1 memory sample. Only these counters leave the parser — never a sample stream. */
export interface MemorySample {
  readonly rssMiBMs: number;
  readonly coveredMs: number;
  readonly sampleCount: number;
  readonly intervalMs: number;
  readonly partial: boolean;
}

/** Why a measured command carries no usable memory sample. `none` = the producer omitted it (legacy
 *  worker, unsupported platform, or a command too short for one interval). None of these is zero. */
export type MemorySampleState = "sampled" | "partial" | "none" | "unknown_version" | "malformed";

export type MemorySampleParse =
  | { readonly state: "sampled" | "partial"; readonly sample: MemorySample }
  | { readonly state: "none" | "unknown_version" | "malformed" };

const SAMPLE_COUNTERS = ["rssMiBMs", "coveredMs", "sampleCount", "intervalMs"] as const;

/** Parse the optional `memorySample` of a v1 block. Allowlisted counters only. */
export function parseMemorySample(raw: unknown): MemorySampleParse {
  if (raw === undefined || raw === null) return { state: "none" };
  if (!isRecordObject(raw)) return { state: "malformed" };
  if (raw.version !== 1) return typeof raw.version === "number" && Number.isSafeInteger(raw.version) && raw.version > 1 ? { state: "unknown_version" } : { state: "malformed" };
  if (raw.scope !== MEMORY_SAMPLE_SCOPE || typeof raw.partial !== "boolean") return { state: "malformed" };
  const v: number[] = [];
  for (const key of SAMPLE_COUNTERS) {
    const n = raw[key];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return { state: "malformed" };
    v.push(n);
  }
  const [rssMiBMs = 0, coveredMs = 0, sampleCount = 0, intervalMs = 0] = v;
  if (intervalMs <= 0) return { state: "malformed" };
  // Producer contract (issue #601): a sample without a usable interval is omitted, so a zero-coverage
  // sample is not a measured zero — it must not count as sampled or raise memory coverage.
  if (coveredMs <= 0 || sampleCount <= 0) return { state: "malformed" };
  const sample: MemorySample = { rssMiBMs, coveredMs, sampleCount, intervalMs, partial: raw.partial };
  return { state: raw.partial ? "partial" : "sampled", sample };
}

/** Why a Bash result carries no usable measurement. Each is distinct and none means zero. */
export type UnmeasuredReason = "absent" | "unknown_version" | "malformed";

export type ToolResourceParse =
  /** Not a Bash TOOL_RESULT — outside the measured population entirely. */
  | { readonly status: "not_applicable" }
  | { readonly status: "measured"; readonly measurement: ToolResourceMeasurement }
  | { readonly status: "unmeasured"; readonly reason: UnmeasuredReason };

function isRecordObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** True when the history item is the result of a Bash tool call. */
export function isBashToolResult(rec: AgentHistoryRecord): boolean {
  return rec.role === "TOOL_RESULT" && rec.toolCalls.some((c) => c.toolName.toLowerCase() === "bash");
}

/** Parse a resource block's `object` payload (the value of an OBJECT content block). Returns `null`
 *  for an object outside the `nano.toolResources.*` family (unrelated — ignore it). */
export function parseToolResourcesObject(object: unknown): Exclude<ToolResourceParse, { status: "not_applicable" }> | null {
  if (!isRecordObject(object)) return null;
  const kind = object.kind;
  if (typeof kind !== "string" || !kind.startsWith(KIND_PREFIX)) return null;
  if (kind !== TOOL_RESOURCES_KIND_V1) return { status: "unmeasured", reason: "unknown_version" };
  const values: number[] = [];
  for (const key of TOOL_RESOURCE_FIELDS) {
    const v = object[key];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return { status: "unmeasured", reason: "malformed" };
    values.push(v);
  }
  const [wallUs = 0, userUs = 0, systemUs = 0, maxRssBytes = 0] = values;
  const cpuUs = userUs + systemUs;
  if (!Number.isSafeInteger(cpuUs)) return { status: "unmeasured", reason: "malformed" };
  return { status: "measured", measurement: { wallUs, userUs, systemUs, maxRssBytes, cpuUs, memory: parseMemorySample(object.memorySample) } };
}

/** Parse the terminal OBJECT of one history item. Non-Bash / non-TOOL_RESULT items are
 *  `not_applicable`; a Bash result without a terminal resource block is `unmeasured: absent`. */
export function parseBashToolResources(rec: AgentHistoryRecord): ToolResourceParse {
  if (!isBashToolResult(rec)) return { status: "not_applicable" };
  const last = rec.content.at(-1);
  if (last?.contentType === "OBJECT") {
    const parsed = parseToolResourcesObject(last.object);
    if (parsed) return parsed;
  }
  return { status: "unmeasured", reason: "absent" };
}

/** Effective cores (cpu / wall), or `null` when wall time is 0 — never divide by zero. */
export function effectiveCores(m: Pick<ToolResourceMeasurement, "cpuUs" | "wallUs">): number | null {
  return m.wallUs > 0 ? m.cpuUs / m.wallUs : null;
}

/** Aggregate over Bash results: additive CPU/wall, `max` RSS (never summed), and coverage counts. */
export interface ToolResourceTotals {
  readonly measured: number;
  readonly unmeasured: Readonly<Record<UnmeasuredReason, number>>;
  readonly wallUs: number;
  readonly cpuUs: number;
  /** Highest single-command OS maximum RSS, or `null` when nothing was measured. */
  readonly peakMaxRssBytes: number | null;
}

export function summariseToolResources(parses: Iterable<ToolResourceParse>): ToolResourceTotals {
  const unmeasured: Record<UnmeasuredReason, number> = { absent: 0, unknown_version: 0, malformed: 0 };
  let measured = 0;
  let wallUs = 0;
  let cpuUs = 0;
  let peak: number | null = null;
  for (const p of parses) {
    if (p.status === "unmeasured") unmeasured[p.reason] += 1;
    else if (p.status === "measured") {
      measured += 1;
      wallUs += p.measurement.wallUs;
      cpuUs += p.measurement.cpuUs;
      peak = Math.max(peak ?? 0, p.measurement.maxRssBytes);
    }
  }
  return { measured, unmeasured, wallUs, cpuUs, peakMaxRssBytes: peak };
}
