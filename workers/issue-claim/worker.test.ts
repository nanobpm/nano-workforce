// PR #1792 review: a claim-gate job acts for its CALLER's instance, so the claim is fenced against the
// run's current instance and released by the caller — never left unbound.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClaimLedger } from "../../app/issueClaim.ts";
import { awaitCallerBinding, claimInstanceOf } from "./worker.ts";

test("a plain claim job acts for its own instance", async () => {
  assert.equal(await claimInstanceOf({ processInstanceKey: "10", variables: {} }, async () => "1"), "10");
});

test("a claim-gate job acts for its caller (the gate's parent instance)", async () => {
  assert.equal(await claimInstanceOf({ processInstanceKey: "10", variables: { claimForCaller: true } }, async (k) => (k === "10" ? "7" : null)), "7");
});

test("a claim-gate job whose caller cannot be resolved fails instead of claiming unfenced", async () => {
  await assert.rejects(claimInstanceOf({ processInstanceKey: "10", variables: { claimForCaller: true } }, async () => null), /cannot resolve the caller/);
  await assert.rejects(claimInstanceOf({ processInstanceKey: "10", variables: { claimForCaller: true } }, undefined), /cannot resolve the caller/);
});

// PR #1792 review: a relaunch clears the caller's process_key until the replacement binds; a claim in that
// keyless window must fail (and be retried), never run unfenced.
function runLedger(runs: ({ launch: string | null; instance: string | null } | null)[]): ClaimLedger {
  let i = 0;
  // biome-ignore lint/plugin: test double implementing only the fence read
  return { currentRun: async () => runs[Math.min(i++, runs.length - 1)] } as unknown as ClaimLedger;
}
const fast = { attempts: 3, delayMs: 1 };

test("PR #1792: a tracked caller with no bound instance fails the claim for retry", async () => {
  await assert.rejects(awaitCallerBinding(runLedger([{ launch: null, instance: null }]), "plan:p", fast), /no bound instance/);
});

test("PR #1792: the claim proceeds once the relaunched caller binds", async () => {
  await awaitCallerBinding(runLedger([{ launch: null, instance: null }, { launch: null, instance: "9" }]), "plan:p", fast);
});

test("PR #1792: an untracked key or a launch-generation run is left to the fence", async () => {
  await awaitCallerBinding(runLedger([null]), "x", fast);
  await awaitCallerBinding(runLedger([{ launch: "g1", instance: null }]), "rk", fast);
});

test("claimInstanceOf: a gate job acts for the run claimCallerDepth instances up (issue #1795)", async () => {
  const parents: Record<string, string> = { gate: "cell", cell: "plan" };
  const parentOf = async (k: string) => parents[k] ?? null;
  assert.equal(await claimInstanceOf({ processInstanceKey: "gate", variables: { claimForCaller: true } }, parentOf), "cell");
  assert.equal(await claimInstanceOf({ processInstanceKey: "gate", variables: { claimForCaller: true, claimCallerDepth: 2 } }, parentOf), "plan");
  await assert.rejects(claimInstanceOf({ processInstanceKey: "gate", variables: { claimForCaller: true, claimCallerDepth: 3 } }, parentOf), /cannot resolve/);
});
