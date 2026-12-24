import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { repoEnvelopeVars } from "./repoEnvelope.ts";
import {
  applyStopGatePrompt,
  isStopGatedJobType,
  resolveCheckCommand,
  runStopGate,
  STOP_GATE_PROMPT_LINE,
  stopGateResultFields,
  stopGateSettingFor,
  tailOutput,
} from "./stopGate.ts";

const CLI = new URL("../scripts/stop-gate.ts", import.meta.url).pathname;

function workspace(script: string | null): { ws: string; state: string } {
  const root = mkdtempSync(join(tmpdir(), "stop-gate-"));
  const ws = join(root, "ws");
  mkdirSync(join(ws, "scripts"), { recursive: true });
  if (script !== null) writeFileSync(join(ws, "scripts/check.sh"), script);
  return { ws, state: join(root, "state.json") };
}

function cli(ws: string, state: string): { status: number | null; stderr: string } {
  const r = spawnSync(process.execPath, ["--experimental-strip-types", CLI, "--workspace", ws, "--state", state], { encoding: "utf8" });
  return { status: r.status, stderr: r.stderr };
}

test("a broken workspace is sent back (exit 2) with the failure tail, then passes (exit 0) once fixed", () => {
  const { ws, state } = workspace("echo 'lint: src/a.ts unused variable'\nexit 1\n");
  const bad = cli(ws, state);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unused variable/);
  assert.match(bad.stderr, /attempt 1\/3/);
  writeFileSync(join(ws, "scripts/check.sh"), "exit 0\n");
  const good = cli(ws, state);
  assert.equal(good.status, 0);
});

test("bounded: after 3 failed attempts the agent may finish with stopGate: exhausted", () => {
  const { ws, state } = workspace("echo boom\nexit 1\n");
  const runs = [1, 2, 3, 4].map(() => runStopGate({ workspace: ws, statePath: state }));
  assert.deepEqual(
    runs.map((r) => r.exitCode),
    [2, 2, 0, 0],
  );
  assert.equal(runs[2].outcome, "exhausted");
  const fields = stopGateResultFields(runs[3].state);
  assert.equal(fields.stopGate, "exhausted");
  assert.equal(fields.stopGateAttempts, 3);
  assert.match(String(fields.stopGateSummary), /boom/);
});

test("infra errors (command not found, timeout) skip — never block — and report friction", () => {
  const { ws, state } = workspace("definitely-not-a-command-xyz\n");
  const r = runStopGate({ workspace: ws, statePath: state });
  assert.equal(r.exitCode, 0);
  assert.equal(r.outcome, "skipped");
  assert.match(String(r.friction), /not runnable/);
  const t = runStopGate({ workspace: ws, statePath: `${state}2`, exec: () => ({ status: null, output: "", error: "timed out" }) });
  assert.equal(t.exitCode, 0);
  assert.equal(t.outcome, "skipped");
});

test("check command derivation: repo script wins, then the setting, then no gate", () => {
  const { ws, state } = workspace(null);
  assert.equal(resolveCheckCommand(ws, null), null);
  assert.equal(runStopGate({ workspace: ws, statePath: state }).outcome, "no-gate");
  assert.deepEqual(resolveCheckCommand(ws, "npm run lint"), { source: "setting", command: "npm run lint" });
  writeFileSync(join(ws, "scripts/check.sh"), "exit 0\n");
  assert.equal(resolveCheckCommand(ws, "npm run lint")?.source, "repo-script");
  assert.equal(stopGateSettingFor("o/r", '{"O/R":"make check"}'), "make check");
  assert.equal(stopGateSettingFor("o/r", "not json"), null);
});

test("tail is capped to 80 lines and 8 KB", () => {
  const text = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
  const t = tailOutput(text);
  assert.equal(t.split("\n").length, 80);
  assert.ok(t.endsWith("line 199"));
  assert.ok(Buffer.byteLength(tailOutput("x".repeat(20000))) <= 8192);
});

test("only code-changing agents are gated; the envelope carries the gate on branch-writing paths only", () => {
  for (const t of ["senior:feature", "senior:review-round", "senior:fix-ci", "senior:rebase"]) assert.ok(isStopGatedJobType(t));
  for (const t of ["senior:adversarial-review", "senior:closer-look-assess", "senior:triage", "senior:plan"]) assert.ok(!isStopGatedJobType(t));
  const writing = repoEnvelopeVars("o/r", "main", null, null, "feat/x")["io.nanobpm.agentTask"];
  assert.ok(writing && typeof writing === "object" && "stopGate" in writing);
  const readOnly = repoEnvelopeVars("o/r", "main")["io.nanobpm.agentTask"];
  assert.ok(readOnly && typeof readOnly === "object" && !("stopGate" in readOnly));
});

test("the gate line is materialised into exactly the gated prompts", () => {
  assert.match(applyStopGatePrompt("feature.md", "# x\n"), new RegExp(STOP_GATE_PROMPT_LINE.slice(0, 30).replace(/\*/g, "\\*")));
  assert.equal(applyStopGatePrompt("triage.md", "# x\n"), "# x\n");
});
