// Issue #1189 review: the escalation-ownership variables are seeded at submit and read to authorize
// later answers. Every agent job in the convergence loop snapshots process-owned variables into
// `guard*` locals and restores them on completion, so an agent's result cannot rewrite them; the
// ownership variables must ride the SAME snapshot/restore, or an agent's job completion could change
// who may answer the run's subsequent escalations.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const OWNERSHIP = ["submittedBy", "escalationAssignee", "escalationCandidateGroup"] as const;
const guardName = (v: string): string => `guard${v[0]?.toUpperCase() ?? ""}${v.slice(1)}`;

/** The service tasks that snapshot process-owned variables (they carry a `guardScopeAnsweredBy` input). */
function guardedTasks(xml: string, marker = 'target="guardScopeAnsweredBy"'): { id: string; body: string }[] {
  return [...xml.matchAll(/<bpmn:serviceTask\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/bpmn:serviceTask>/g)]
    .filter((m) => (m[2] ?? "").includes(marker))
    .map((m) => ({ id: m[1] ?? "?", body: m[2] ?? "" }));
}

function missingOwnership(tasks: { id: string; body: string }[]): string[] {
  const missing: string[] = [];
  for (const t of tasks) {
    for (const v of OWNERSHIP) {
      if (!t.body.includes(`target="${guardName(v)}"`)) missing.push(`${t.id}: snapshot ${v}`);
      if (!t.body.includes(`<zeebe:output source="=${guardName(v)}" target="${v}" />`)) missing.push(`${t.id}: restore ${v}`);
    }
  }
  return missing;
}

test("every guarded agent job snapshots and restores the escalation-ownership variables", () => {
  const xml = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");
  const tasks = guardedTasks(xml);
  assert.ok(tasks.length >= 4, `expected the guarded agent jobs; found ${tasks.map((t) => t.id).join(", ")}`);
  assert.deepEqual(missingOwnership(tasks), []);
});

test("the merge loop's guarded agent jobs (fix-ci, rebase) snapshot and restore the ownership variables too", () => {
  const xml = readFileSync("resources/processes/merge-loop.bpmn", "utf8");
  const tasks = guardedTasks(xml, 'target="guardPrKey"').filter((t) => t.body.includes('type="senior:'));
  assert.deepEqual(tasks.map((t) => t.id).sort(), ["fix-ci", "rebase"]);
  assert.deepEqual(missingOwnership(tasks), []);
});

test("sweep: every guarded senior agent job in every process snapshots and restores the ownership variables", async () => {
  const { readdirSync } = await import("node:fs");
  const missing: string[] = [];
  for (const f of readdirSync("resources/processes").filter((n) => n.endsWith(".bpmn"))) {
    const xml = readFileSync(`resources/processes/${f}`, "utf8");
    const tasks = guardedTasks(xml, 'target="guard').filter((t) => t.body.includes('type="senior:'));
    missing.push(...missingOwnership(tasks).map((m) => `${f} ${m}`));
  }
  assert.deepEqual(missing, []);
});
