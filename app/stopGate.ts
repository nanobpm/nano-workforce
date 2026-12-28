// nano-workforce — the deterministic STOP GATE (issue #1947).
//
// Implementing and fixing agents (`senior:feature`, `senior:pr-review`, `senior:fix-ci`,
// `senior:rebase`) used to be only *told* to run lint/typecheck/tests before finishing. This module is
// the ONE canonical implementation of the enforced version: when such an agent tries to finish, the
// harness installs a per-job nano-coder `[[hooks.Stop]]` hook that runs `scripts/stop-gate.ts` (a thin
// CLI over {@link runStopGate}) in the agent's workspace:
//
//   - the repo's check command passes            → exit 0, the agent may finish;
//   - it fails                                   → exit 2 (nano-coder sends the agent back) with the
//                                                   TAIL of the output (≤ 80 lines, ≤ 8 KB) on stderr;
//   - it failed {@link STOP_GATE_MAX_ATTEMPTS}×  → exit 0 anyway, state `exhausted` (the result carries a
//                                                   `stopGate: "exhausted"` marker so CI + the reviewer
//                                                   still catch it — the run never wedges);
//   - gate infrastructure error (missing command, timeout) → exit 0, state `skipped`, logged as friction.
//     A 126/127 from INSIDE an existing repo script is reported as such, naming the command that was not
//     found: that is a setup gap in the repo's script, not an absent gate (issue #2042).
//
// The check command is DERIVED, never restated here (derivation over duplication): a repo-owned script
// ({@link REPO_CHECK_SCRIPTS}, which CI also runs) wins; otherwise nwf's per-repo setting
// (`NANO_STOP_GATE_COMMANDS`); otherwise there is no gate. nwf ships the config to the harness in the
// agent-task envelope (`io.nanobpm.agentTask.stopGate`, see {@link stopGateEnvelope}).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readEnvOr } from "./contracts.ts";

/** After this many FAILED gate runs the agent may finish anyway (state `exhausted`). */
export const STOP_GATE_MAX_ATTEMPTS = 3;
/** The failing output is fed back as its last N lines … */
export const STOP_GATE_TAIL_LINES = 80;
/** … capped at this many bytes. */
export const STOP_GATE_TAIL_BYTES = 8192;
/** nano-coder's Stop-hook "send the agent back" exit code. */
export const STOP_GATE_EXIT_BLOCK = 2;
/** Default wall-clock bound for one check run; a timeout is an infra error (skip, never block). */
export const STOP_GATE_TIMEOUT_MS = 10 * 60 * 1000;

/** The agent task kinds (the `<task>` of a `<rank>:<task>` job type) that get the gate: the ones that
 * change code. Read-only roles (adversarial-review, closer-look, triage, plan, …) never do. */
export const STOP_GATED_TASKS: readonly string[] = ["feature", "pr-review", "fix-ci", "rebase", "integration-fix"];

/** The prompt files (`resources/prompts/<name>.md`) of those gated job types — the review round's job
 * type is `senior:pr-review` but its prompt is `review-round.md`, so the two lists are distinct. */
export const STOP_GATED_PROMPTS: readonly string[] = ["feature", "review-round", "fix-ci", "rebase", "integration-fix"];

/** Repo-owned check scripts, in precedence order (repo paths relative to the workspace root). */
export const REPO_CHECK_SCRIPTS: readonly string[] = ["scripts/check.sh", ".nwf/check.sh"];

/** Whether an agent job type (`senior:feature`, …) is stop-gated. */
export function isStopGatedJobType(jobType: string): boolean {
  const colon = jobType.indexOf(":");
  return colon > 0 && STOP_GATED_TASKS.includes(jobType.slice(colon + 1));
}

export type CheckCommandSource = "repo-script" | "setting";
export interface CheckCommand {
  source: CheckCommandSource;
  /** A shell command line, run with `bash -c` in the workspace. */
  command: string;
}

/** Resolve the ONE check command for a workspace: repo script, else the per-repo setting, else `null`
 * (no gate). */
export function resolveCheckCommand(workspace: string, setting: string | null | undefined): CheckCommand | null {
  for (const rel of REPO_CHECK_SCRIPTS) {
    if (existsSync(join(workspace, rel))) return { source: "repo-script", command: `bash ${rel}` };
  }
  const s = typeof setting === "string" ? setting.trim() : "";
  return s === "" ? null : { source: "setting", command: s };
}

/** Parse the `NANO_STOP_GATE_COMMANDS` setting (a JSON object `{ "owner/repo": "<command>" }`) and
 * return the command configured for `repo`, or `null`. A malformed setting degrades to no setting. */
export function stopGateSettingFor(repo: string, raw: string = readEnvOr("NANO_STOP_GATE_COMMANDS")): string | null {
  if (raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const v: unknown = Object.entries(parsed).find(([k]) => k.toLowerCase() === repo.toLowerCase())?.[1];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** The `stopGate` slice of the agent-task envelope for a code-changing job on `repo`. The harness reads
 * it to install the per-job Stop hook; `command` is only the per-repo FALLBACK (a repo script wins). */
export function stopGateEnvelope(repo: string): Record<string, unknown> {
  const command = stopGateSettingFor(repo);
  return {
    enabled: true,
    maxAttempts: STOP_GATE_MAX_ATTEMPTS,
    tailLines: STOP_GATE_TAIL_LINES,
    tailBytes: STOP_GATE_TAIL_BYTES,
    jobTypes: STOP_GATED_TASKS.join(","),
    ...(command ? { command } : {}),
  };
}

/** The last {@link STOP_GATE_TAIL_LINES} lines of `text`, further capped to the last
 * {@link STOP_GATE_TAIL_BYTES} bytes (cut on a character boundary). */
export function tailOutput(text: string, lines = STOP_GATE_TAIL_LINES, bytes = STOP_GATE_TAIL_BYTES): string {
  const all = text.replace(/\s+$/, "").split("\n");
  let out = all.slice(-lines).join("\n");
  const buf = Buffer.from(out, "utf8");
  if (buf.length > bytes) {
    out = buf.subarray(buf.length - bytes).toString("utf8").replace(/^\uFFFD+/, "");
  }
  return out;
}

/** The output line naming the command a shell could not run (`sh: 1: biome: not found`), or `null`. A
 * `not found` line wins over the other not-runnable diagnostics, which also occur in benign output. */
export function notRunnableLine(output: string): string | null {
  const lines = output.split("\n").map((l) => l.trim());
  const hit =
    lines.find((l) => /: not found$|command not found/i.test(l)) ??
    lines.find((l) => /permission denied|cannot execute|no such file or directory/i.test(l));
  return hit ? hit.slice(0, 300) : null;
}

/** The line prefix a check script prints on entering a step (`check.sh: step: typecheck`). */
export const STOP_GATE_STEP_MARKER = "check.sh: step: ";

/** The step a check run was in when it was cut off: its last {@link STOP_GATE_STEP_MARKER} line, or `null`. */
export function runningStep(output: string): string | null {
  const last = output.split("\n").findLast((l) => l.startsWith(STOP_GATE_STEP_MARKER));
  return last?.slice(STOP_GATE_STEP_MARKER.length).trim().slice(0, 300) || null;
}

/** An infra error (timeout, killed), naming the step that was running when the output tells. */
function interruptedReason(error: string, output: string): string {
  const step = runningStep(output);
  return step === null ? error : `${error} during step: ${step}`;
}

/** Why a check run that exited 126/127 could not run. A repo script is only picked when it exists, so
 * there the missing command is one INSIDE the script. */
function notRunnableReason(source: CheckCommandSource, status: number, output: string): string {
  const line = notRunnableLine(output);
  const what =
    source === "repo-script"
      ? `the script exists but a command inside it is not runnable (exit ${status}); are its dependencies installed?`
      : `check command not runnable (exit ${status})`;
  return line ? `${what}: ${line}` : what;
}

export type GateOutcome = "passed" | "failed" | "exhausted" | "skipped" | "no-gate";

/** One recorded gate attempt (telemetry). */
export interface GateAttempt {
  at: string;
  outcome: GateOutcome;
  exitCode: number | null;
  durationMs: number;
}

/** The per-job gate state persisted between Stop-hook invocations — also the telemetry record. */
export interface GateState {
  failures: number;
  attempts: GateAttempt[];
  /** The latest terminal outcome. */
  outcome: GateOutcome | null;
  /** The failing tail when exhausted (so the result can carry it). */
  summary?: string;
}

export interface ExecResult {
  status: number | null;
  output: string;
  /** Infra error (spawn failure / timeout) — never blocks. */
  error?: string;
}

export type Exec = (command: string, cwd: string, timeoutMs: number) => ExecResult;

export const defaultExec: Exec = (command, cwd, timeoutMs) => {
  const r = spawnSync("bash", ["-c", `exec 2>&1\n${command}`], { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) {
    const code = "code" in r.error ? String(r.error.code) : "";
    return { status: null, output: r.stdout ?? "", error: code === "ETIMEDOUT" ? `timed out after ${timeoutMs}ms` : r.error.message };
  }
  if (r.signal) return { status: null, output: r.stdout ?? "", error: `killed by ${r.signal}` };
  return { status: r.status, output: r.stdout ?? "" };
};

export function readGateState(path: string): GateState {
  try {
    const v: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (v !== null && typeof v === "object" && "failures" in v && "attempts" in v) {
      const failures = typeof v.failures === "number" ? v.failures : 0;
      const attempts = Array.isArray(v.attempts) ? v.attempts : [];
      const outcome = "outcome" in v && typeof v.outcome === "string" ? v.outcome : null;
      const summary = "summary" in v && typeof v.summary === "string" ? v.summary : undefined;
      return { failures, attempts, outcome: isOutcome(outcome) ? outcome : null, ...(summary ? { summary } : {}) };
    }
  } catch {
    // absent / unreadable → fresh state
  }
  return { failures: 0, attempts: [], outcome: null };
}

function isOutcome(v: unknown): v is GateOutcome {
  return v === "passed" || v === "failed" || v === "exhausted" || v === "skipped" || v === "no-gate";
}

export interface RunStopGateOptions {
  workspace: string;
  /** Where the per-job attempt state lives (outside the workspace, so it is never committed). */
  statePath: string;
  /** The per-repo fallback command (the envelope's `stopGate.command`). */
  setting?: string | null;
  maxAttempts?: number;
  timeoutMs?: number;
  exec?: Exec;
  now?: () => Date;
}

export interface StopGateRun {
  /** The Stop-hook exit code: 0 (may finish) or {@link STOP_GATE_EXIT_BLOCK} (sent back). */
  exitCode: 0 | 2;
  /** What the hook prints on stderr (fed back to the agent on a block). */
  message: string;
  outcome: GateOutcome;
  state: GateState;
  /** Friction note for an infra skip. */
  friction?: string;
}

/** Run the gate once (one Stop-hook invocation) and persist the attempt. */
export function runStopGate(opts: RunStopGateOptions): StopGateRun {
  const max = opts.maxAttempts ?? STOP_GATE_MAX_ATTEMPTS;
  const exec = opts.exec ?? defaultExec;
  const now = opts.now ?? (() => new Date());
  const state = readGateState(opts.statePath);
  const cmd = resolveCheckCommand(opts.workspace, opts.setting);
  // Once exhausted the bound holds: a later Stop never sends the agent back again.
  if (state.outcome === "exhausted") return { exitCode: 0, message: "stop gate: already exhausted", outcome: "exhausted", state };
  const finish = (r: Omit<StopGateRun, "state">, attempt?: GateAttempt): StopGateRun => {
    if (attempt) state.attempts.push(attempt);
    state.outcome = r.outcome;
    try {
      writeFileSync(opts.statePath, `${JSON.stringify(state, null, 2)}\n`);
    } catch (e) {
      // A state-storage failure is gate INFRASTRUCTURE: never break the Stop-hook protocol (an uncaught
      // throw) — degrade to a non-blocking skip with a friction note.
      const friction = `stop gate skipped: cannot persist state to ${opts.statePath} — ${e instanceof Error ? e.message : String(e)}`;
      state.outcome = "skipped";
      return { exitCode: 0, message: `${friction}\n${r.message}`, outcome: "skipped", friction, state };
    }
    return { ...r, state };
  };
  if (!cmd) return finish({ exitCode: 0, message: "stop gate: no check command for this repo", outcome: "no-gate" });
  const started = now().getTime();
  const r = exec(cmd.command, opts.workspace, opts.timeoutMs ?? STOP_GATE_TIMEOUT_MS);
  const attempt = (outcome: GateOutcome): GateAttempt => ({
    at: new Date(started).toISOString(),
    outcome,
    exitCode: r.status,
    durationMs: now().getTime() - started,
  });
  const infra =
    r.error !== undefined
      ? interruptedReason(r.error, r.output)
      : r.status === 126 || r.status === 127
        ? notRunnableReason(cmd.source, r.status, r.output)
        : undefined;
  if (infra) {
    const friction = `stop gate skipped: \`${cmd.command}\` — ${infra}`;
    return finish({ exitCode: 0, message: friction, outcome: "skipped", friction }, attempt("skipped"));
  }
  if (r.status === 0) return finish({ exitCode: 0, message: "stop gate: check passed", outcome: "passed" }, attempt("passed"));
  state.failures += 1;
  const tail = tailOutput(r.output);
  if (state.failures >= max) {
    state.summary = tail;
    return finish(
      { exitCode: 0, message: `stop gate exhausted after ${state.failures} failed attempts — finishing with stopGate: "exhausted"\n${tail}`, outcome: "exhausted" },
      attempt("exhausted"),
    );
  }
  return finish(
    {
      exitCode: STOP_GATE_EXIT_BLOCK,
      message: `stop gate: \`${cmd.command}\` failed (attempt ${state.failures}/${max}). Fix it before finishing.\n\n${tail}`,
      outcome: "failed",
    },
    attempt("failed"),
  );
}

/** The result-variable telemetry the harness merges into the agent's result. `stopGate` is the outcome
 * (`"exhausted"` is the marker CI/the reviewer key on); `stopGateSummary` carries the failing tail. */
export function stopGateResultFields(state: GateState): Record<string, unknown> {
  if (state.outcome === null) return {};
  return {
    stopGate: state.outcome,
    stopGateAttempts: state.attempts.length,
    ...(state.outcome === "exhausted" && state.summary ? { stopGateSummary: state.summary } : {}),
  };
}

export const STOP_GATE_PROMPT_BEGIN = "<!-- stop-gate:begin -->";
export const STOP_GATE_PROMPT_END = "<!-- stop-gate:end -->";
/** The ONE line the code-changing prompts carry instead of prose "run lint/typecheck/tests" rules. */
export const STOP_GATE_PROMPT_LINE =
  "**Checks are enforced by a stop gate:** when you finish, the harness runs the repo's check command (`scripts/check.sh` / `.nwf/check.sh`) and sends you back with its failing output, up to 3 times — run it yourself first.";

/** Materialise the stop-gate line into a stop-gated prompt (feature/review-round/fix-ci/rebase). Idempotent. */
export function applyStopGatePrompt(name: string, md: string): string {
  if (!STOP_GATED_PROMPTS.includes(name.replace(/\.md$/, ""))) return md;
  const block = `${STOP_GATE_PROMPT_BEGIN}\n${STOP_GATE_PROMPT_LINE}\n${STOP_GATE_PROMPT_END}`;
  const b = md.indexOf(STOP_GATE_PROMPT_BEGIN);
  const e = md.indexOf(STOP_GATE_PROMPT_END);
  if (b >= 0 && e > b) return md.slice(0, b) + block + md.slice(e + STOP_GATE_PROMPT_END.length);
  return `${md.replace(/\s*$/, "")}\n\n${block}\n`;
}
