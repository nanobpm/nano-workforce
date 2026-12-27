// Guard (issue #1473): app/service.ts must not regrow into the monolith that serialised every PR.
//
// The merge loop's overlap gate orders PRs touching the same file one behind another, so a file
// every feature edits makes the merge pipeline single-file. app/service.ts now holds only the
// `pollOnce` scheduler and its wiring; each poller pass lives in its own module (see
// test/serviceModules.ts). A new pass goes in its own module — never back into service.ts.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { SERVICE_PASS_MODULES } from "../test/serviceModules.ts";

const SRC = (name: string): string => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");

/** The line budget for app/service.ts (the issue's "ideally under ~500 lines"). */
const SERVICE_LINE_BUDGET = 500;

/** The scheduler's own top-level `poll*` functions — the only ones sanctioned in service.ts. */
const SCHEDULER_POLL_FNS = ["pollOnce", "pollOncePass", "pollGithubFollowUps"];

test("app/service.ts stays within its line budget (#1473)", () => {
  const lines = SRC("service.ts").split("\n").length;
  assert(
    lines <= SERVICE_LINE_BUDGET,
    `app/service.ts is ${lines} lines (budget ${SERVICE_LINE_BUDGET}) — put new passes/helpers in their own module, not the scheduler`,
  );
});

test("app/service.ts gains no new top-level poll* pass (#1473)", () => {
  const found = [...SRC("service.ts").matchAll(/^(?:export\s+)?(?:async\s+)?function\s+(poll\w*)/gm)].map((m) => m[1]);
  assertEquals(
    found.filter((n) => !SCHEDULER_POLL_FNS.includes(n ?? "")),
    [],
    "a new poller pass belongs in its own module (app/<area>Passes.ts), scheduled from pollOnce",
  );
});

test("the split modules are all present (#1473)", () => {
  for (const f of SERVICE_PASS_MODULES) assert(SRC(f).length > 0, `${f} missing`);
});
