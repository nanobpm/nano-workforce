// Agent progress (issue #891): what counts as PROGRESS of a claimed agent job, observed on the relay's
// `produce` frames, and the durable row the budget checks read.
//
// Progress is new transcript activity. An agent that only repeats recent tool calls with the same
// results is LOOPING: its activity stops counting until a call+result it has not just made. A renewed
// lease never reaches this module, so it is never progress.
import { createHash } from "node:crypto";
import { parseTranscriptEvent } from "@nanobpm/agentic/transcript";
import type { DataLayer } from "@nanobpm/urban";
import { LOOP_REPEAT_THRESHOLD, type OpenToolCall } from "./agentBudgets.ts";

/** How many recent distinct call+result pairs a new pair is compared with, so an agent alternating
 * between a few identical calls still counts as looping. */
const RECENT_PAIRS = 8;
/** Calls without a result yet, kept per job. */
const MAX_OPEN_CALLS = 64;

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex");

interface TrackedJob {
  instance: string;
  /** ISO ts of the latest activity of any kind. */
  activityAt: string;
  /** ISO ts of the latest activity that was not a repeated call. */
  novelAt: string;
  repeatCount: number;
  repeatedCall: string | null;
  recent: string[];
  /** Call hashes (name+args) of `recent`, so a repeat of a known call is recognised before its result. */
  recentCalls: string[];
  openCalls: { id: string | undefined; name: string; hash: string }[];
  /** The latest tool call while it has no result and nothing else happened since. */
  latestCall: { id: string | undefined; name: string; hash: string; startedAt: string } | null;
}

export interface ObservedProgress {
  readonly instance: string;
  readonly progressAt: string;
  readonly repeatCount: number;
  /** The repeated tool, while the agent is looping. */
  readonly repeatedCall: string | null;
  /** The latest tool call, while it has no result yet. */
  readonly openCall: OpenToolCall | null;
}

/** In-memory progress of the jobs whose transcripts are being relayed to this process. */
export class AgentProgressTracker {
  readonly #jobs = new Map<string, TrackedJob>();

  observe(instance: string, jobKey: string, chunk: string, at: string): void {
    const event = parseTranscriptEvent({ offset: 0, chunk });
    if (event.kind === "lifecycle" || (event.kind === "stream-chunk" && chunk.trim() === "")) return;
    let job = this.#jobs.get(jobKey);
    if (!job || job.instance !== instance) {
      job = { instance, activityAt: at, novelAt: at, repeatCount: 0, repeatedCall: null, recent: [], recentCalls: [], openCalls: [], latestCall: null };
      this.#jobs.set(jobKey, job);
    }
    job.activityAt = at;
    if (event.kind === "tool-call") {
      const hash = digest([event.name, event.args ?? null]);
      job.latestCall = { id: event.callId, name: event.name, hash, startedAt: at };
      job.openCalls.push({ id: event.callId, name: event.name, hash });
      if (job.openCalls.length > MAX_OPEN_CALLS) job.openCalls.shift();
    } else if (event.kind === "tool-result") {
      const index = event.callId === undefined
        ? job.openCalls.length - 1
        : job.openCalls.findIndex((c) => c.id === event.callId);
      if (event.callId === undefined || job.latestCall?.id === event.callId) job.latestCall = null;
      const call = index < 0 ? undefined : job.openCalls.splice(index, 1)[0];
      if (!call) return;
      const pair = digest([call.hash, event.ok, event.content ?? ""]);
      if (job.recent.includes(pair)) {
        job.repeatCount++;
        job.repeatedCall = call.name;
      } else {
        job.recent.push(pair);
        job.recentCalls.push(call.hash);
        if (job.recent.length > RECENT_PAIRS) {
          job.recent.shift();
          job.recentCalls.shift();
        }
        job.repeatCount = 0;
        job.repeatedCall = null;
        job.novelAt = at;
      }
    } else {
      // Fresh non-tool output (a report, reasoning, …) is novel: it ends a detected loop, and the
      // agent has moved on from any call still lacking a result.
      job.latestCall = null;
      job.repeatCount = 0;
      job.repeatedCall = null;
      job.novelAt = at;
    }
  }

  get(jobKey: string): ObservedProgress | undefined {
    const job = this.#jobs.get(jobKey);
    if (!job) return undefined;
    const looping = job.repeatCount >= LOOP_REPEAT_THRESHOLD;
    // While looping, a repeat of a known call is part of the loop, not a new long-running call: it
    // must not renew the open-call exemption (`judgeAgentJob`). A genuinely new call keeps it.
    const call = job.latestCall;
    const exempt = call !== null && !(looping && job.recentCalls.includes(call.hash));
    return {
      instance: job.instance,
      progressAt: looping ? job.novelAt : job.activityAt,
      repeatCount: job.repeatCount,
      repeatedCall: looping ? job.repeatedCall : null,
      openCall: exempt ? { name: call.name, startedAt: call.startedAt } : null,
    };
  }

  /** Forget every job that is no longer open. */
  retain(open: ReadonlySet<string>): void {
    for (const key of this.#jobs.keys()) if (!open.has(key)) this.#jobs.delete(key);
  }
}

/** The process-wide tracker: the relay writes it, the watchdog (`app/agentWatchdog.ts`) reads it. */
export const agentProgressTracker = new AgentProgressTracker();

/** One `agent_job_progress` row (migration 296). */
export interface AgentJobProgress {
  job_key: string;
  process_instance_key: string;
  job_type: string;
  element_instance_key: string | null;
  worker_instance: string | null;
  observable: number;
  progress_at: string | null;
  repeat_count: number;
  repeated_call: string | null;
  open_call: string | null;
  open_call_at: string | null;
  updated_at: string;
}

export const agentJobProgress = (data: DataLayer) => data.table<AgentJobProgress>("agent_job_progress", "job_key");

/** A row older than this no longer proves that progress is observable (the sweep runs every minute). */
export const PROGRESS_ROW_FRESH_MS = 5 * 60_000;

/** The job's judged progress time: `null` unless a recent sweep could observe its progress. */
export function observedProgressAt(row: AgentJobProgress | undefined, now: string): string | null {
  if (row?.observable !== 1) return null;
  const age = Date.parse(now) - Date.parse(row.updated_at);
  return Number.isFinite(age) && age <= PROGRESS_ROW_FRESH_MS ? row.progress_at : null;
}

/** The job's open tool call from its row, under the same freshness rule as its progress. */
export function observedOpenCall(row: AgentJobProgress | undefined, now: string): OpenToolCall | null {
  if (!row?.open_call || !row.open_call_at || observedProgressAt(row, now) === null) return null;
  return { name: row.open_call, startedAt: row.open_call_at };
}
