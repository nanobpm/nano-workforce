// Class guard for issue #1252: every worker that reads GitHub through `app/github.ts` must route its
// read failures through the ONE classifier (`classifyGithubError`, app/githubTransient.ts), so a
// quota window is a modelled wait — never an immediate-retry burn into a JOB_NO_RETRIES incident.
//
// Workers not yet migrated are listed in PENDING explicitly: until nano-ide#696 lets the shared read
// path fail a job with `retryBackOff`, their transient incidents are revived by the poller backstop
// (`app/githubIncidentRevival.ts`). The list is a RATCHET: a NEW GitHub-reading worker that does not
// classify fails this test, and a listed worker that now classifies must be removed from the list.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const PENDING = new Set([
  "answer-escalation",
  "delivery-precheck",
  "ensure-base-branch",
  "issue-labelling-apply",
  "issue-labelling-collect",
  "issue-labelling-review",
  "landed-probe",
  "liveness-check",
  "mark-merged",
  "merge-stall-probe",
  "merge",
  "progress-check",
  "reconcile-implement",
  "reconverge",
  "record-feature",
  "record-wave",
  "request-review",
]);

const dir = import.meta.dirname;

function githubReaders(): { name: string; classifies: boolean }[] {
  const out: { name: string; classifies: boolean }[] = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (!name.isDirectory()) continue;
    let src: string;
    try {
      src = readFileSync(join(dir, name.name, "worker.ts"), "utf8");
    } catch {
      continue;
    }
    if (!/from "\.\.\/\.\.\/app\/github\.ts"/.test(src)) continue;
    out.push({ name: name.name, classifies: /\bclassifyGithubError\b/.test(src) });
  }
  return out;
}

test("every GitHub-reading worker classifies its failures through classifyGithubError, or is a listed pending migration (#1252)", () => {
  const readers = githubReaders();
  assert.ok(readers.some((r) => r.name === "capture-head" && r.classifies), "capture-head must classify (#1252)");
  const unguarded = readers.filter((r) => !r.classifies && !PENDING.has(r.name)).map((r) => r.name);
  assert.deepEqual(unguarded, [], "new GitHub-reading worker(s) must route failures through classifyGithubError");
  const stale = readers.filter((r) => r.classifies && PENDING.has(r.name)).map((r) => r.name);
  assert.deepEqual(stale, [], "migrated worker(s) must be removed from PENDING");
  const gone = [...PENDING].filter((n) => !readers.some((r) => r.name === n));
  assert.deepEqual(gone, [], "PENDING lists worker(s) that no longer read GitHub");
});

// Issue #1633: every worker that can reach the GitHub transport (directly or through any app module)
// must export its handler wrapped in `retryingGithubWorker`, so its idempotent GitHub reads are
// retried on a transient i/o timeout / reset / 5xx instead of failing into a JOB_NO_RETRIES incident.
function reachesGithubTransport(file: string, seen: Set<string>): boolean {
  if (seen.has(file)) return false;
  seen.add(file);
  if (/[\\/]app[\\/](github|githubTransient)\.ts$/.test(file)) return true;
  let src: string;
  try {
    src = readFileSync(file, "utf8");
  } catch {
    return false;
  }
  for (const m of src.matchAll(/^\s*(import|export)(?!\s+type\b)[^;]*?\sfrom\s+"(\.[^"]+)"/gm)) {
    const spec = m[2] ?? "";
    if (spec.includes("nano-generated")) continue;
    if (reachesGithubTransport(resolve(dirname(file), spec), seen)) return true;
  }
  return false;
}

test("every GitHub-reaching worker wraps its handler in retryingGithubWorker (#1633)", () => {
  const unwrapped: string[] = [];
  let reaching = 0;
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const file = join(dir, d.name, "worker.ts");
    if (!existsSync(file)) continue;
    if (!reachesGithubTransport(file, new Set())) continue;
    reaching++;
    if (!/\nexport default retryingGithubWorker\(/.test(readFileSync(file, "utf8"))) unwrapped.push(d.name);
  }
  assert.ok(reaching > 20, "the reachability walk must find the GitHub-calling workers");
  assert.deepEqual(unwrapped, [], "wrap the default export: `export default retryingGithubWorker(handler);`");
});
