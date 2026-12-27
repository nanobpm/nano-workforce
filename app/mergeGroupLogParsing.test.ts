// Issue #1734: table tests over realistic merge-group job logs (node:test spec and TAP reporters as
// emitted through scripts/run-unit-tests.ts) — only genuinely FAILING files may be named by the
// excerpt that drives merge-group culprit attribution.
import assert from "node:assert/strict";
import { test } from "node:test";
import { logExcerpt } from "./github.ts";
import { namesAnyFile } from "./mergeGroupSkew.ts";

const TS = "2026-12-20T10:00:00.0000000Z ";
const stamp = (lines: string[]): string => lines.map((l) => `${TS}${l}`).join("\n");

const SPEC_LOG = stamp([
  "##[group]Run npm test",
  "##[endgroup]",
  "ok         1.2s  app/failover.test.ts",
  "FAIL       2.0s  app/merge.test.ts",
  "ok         0.4s  app/failsafe.test.ts",
  "",
  "===== FAILED: app/merge.test.ts",
  "✔ failover is ignored in app/failover.test.ts (0.3ms)",
  "▶ merge",
  "  ✔ inner passes (0.05ms)",
  "  ✖ bad merge (0.04ms)",
  "✖ merge (0.27ms)",
  "﹣ skipped failure path app/failure-skip.test.ts (0.04ms) # SKIP",
  "⚠ todo failing case app/failure-todo.test.ts (0.09ms) # TODO",
  "ℹ tests 5",
  "ℹ pass 2",
  "ℹ fail 1",
  "ℹ cancelled 0",
  "ℹ skipped 1",
  "ℹ todo 1",
  "",
  "✖ failing tests:",
  "",
  "test at app/failure-todo.test.ts:3:3",
  "⚠ todo failing case (0.09ms) # TODO",
  "  1",
  "",
  "test at app/merge.test.ts:4:61",
  "✖ bad merge (0.04ms)",
  "  Error: boom",
  "      at TestContext.<anonymous> (file:///work/app/merge.test.ts:4:83)",
  "",
  "3 files in 9s (concurrency 4); slowest:",
  "     2.0s  app/merge.test.ts",
  "     1.2s  app/failover.test.ts",
  "     0.4s  app/failsafe.test.ts",
  "",
  "1 file(s) failed or timed out: app/merge.test.ts",
]);

const TAP_LOG = [
  "TAP version 13",
  "# Subtest: app/failover.test.ts",
  "    # Subtest: failover ok",
  "    ok 1 - failover ok",
  "      ---",
  "      duration_ms: 0.31",
  "      type: 'test'",
  "      ...",
  "    # Subtest: todo one",
  "    not ok 2 - todo one # TODO",
  "      ---",
  "      duration_ms: 0.09",
  "      location: '/work/app/failover.test.ts:3:3'",
  "      failureType: 'testCodeFailure'",
  "      error: '1'",
  "      code: 'ERR_TEST_FAILURE'",
  "      ...",
  "    # Subtest: skipped",
  "    ok 3 - skipped # SKIP",
  "    1..3",
  "    # tests 3",
  "    # pass 1",
  "    # fail 0",
  "    # cancelled 0",
  "    # skipped 1",
  "    # todo 1",
  "ok 1 - app/failover.test.ts",
  "# Subtest: app/failsafe-todo.test.ts",
  "not ok 2 - app/failsafe-todo.test.ts # TODO not yet",
  "# Subtest: app/merge.test.ts",
  "    # Subtest: nested",
  "        # Subtest: inner",
  "        ok 1 - inner",
  "        # Subtest: bad",
  "        not ok 2 - bad",
  "          ---",
  "          location: '/work/app/merge.test.ts:4:61'",
  "          failureType: 'testCodeFailure'",
  "          error: 'boom'",
  "          ...",
  "        1..2",
  "    not ok 1 - nested",
  "      ---",
  "      location: '/work/app/merge.test.ts:4:1'",
  "      failureType: 'subtestsFailed'",
  "      ...",
  "    1..1",
  "    # fail 1",
  "not ok 3 - app/merge.test.ts",
  "1..3",
].join("\n");

const TAP_TRUNCATED = [
  "TAP version 13",
  "# Subtest: app/failover.test.ts",
  "ok 1 - app/failover.test.ts",
  "# Subtest: app/merge.test.ts",
  "    # Subtest: nested",
  "        # Subtest: bad",
  "        not ok 1 - bad",
  "          ---",
  "          location: '/work/app/merge.test.ts:4:61'",
  "          failureType: 'testCodeFailure'",
].join("\n");

const TAP_ESCAPED_TODO = [
  "TAP version 13",
  "# Subtest: handles a literal \\# TODO marker",
  "not ok 1 - handles a literal \\# TODO marker",
  "  ---",
  "  location: '/work/app/parser.test.ts:3:3'",
  "  failureType: 'testCodeFailure'",
  "  ...",
  "1..1",
  "# fail 1",
].join("\n");

const SPEC_PASSING_SUITE = stamp([
  "▶ app/failover.test.ts",
  "  ✔ failover holds (0.3ms)",
  "✔ app/failover.test.ts (0.5ms)",
  "▶ app/failsafe.test.ts",
  "  ﹣ skipped (0.01ms) # SKIP",
  "﹣ app/failsafe.test.ts (0.02ms) # SKIP",
  "▶ app/merge.test.ts",
  "  ✖ bad merge (0.04ms)",
  "✖ app/merge.test.ts (0.27ms)",
]);

const SPEC_TRUNCATED_SUITE = stamp(["▶ app/failover.test.ts", "  ✔ ok (0.1ms)", "✔ app/failover.test.ts (0.2ms)", "▶ app/merge.test.ts", "  ✖ bad merge (0.04ms)"]);

const TAP_NESTED_TODO_SKIP = [
  "TAP version 13",
  "# Subtest: app/failure-todo.test.ts",
  "    # Subtest: todo suite",
  "        # Subtest: deep failing child",
  "        not ok 1 - deep failing child",
  "          ---",
  "          location: '/work/app/failure-todo.test.ts:5:5'",
  "          failureType: 'testCodeFailure'",
  "          error: 'boom'",
  "          ...",
  "        1..1",
  "    not ok 1 - todo suite # TODO",
  "      ---",
  "      location: '/work/app/failure-todo.test.ts:4:3'",
  "      failureType: 'subtestsFailed'",
  "      ...",
  "        not ok 2 # TODO unnamed",
  "          ---",
  "          location: '/work/app/failure-todo.test.ts:9:9'",
  "          failureType: 'testCodeFailure'",
  "          ...",
  "    1..2",
  "ok 1 - app/failure-todo.test.ts",
  "# Subtest: app/failure-skip.test.ts",
  "    # Subtest: skipped deep",
  "    not ok 1 - skipped deep # SKIP not on ci",
  "      ---",
  "      location: '/work/app/failure-skip.test.ts:3:3'",
  "      failureType: 'testCodeFailure'",
  "      ...",
  "    1..1",
  "ok 2 - app/failure-skip.test.ts",
  "# Subtest: app/merge.test.ts",
  "not ok 3 - app/merge.test.ts",
  "  ---",
  "  location: '/work/app/merge.test.ts:1:1'",
  "  failureType: 'testCodeFailure'",
  "  ...",
  "1..3",
].join("\n");

const SPEC_NESTED_TODO_SKIP = stamp([
  "▶ app/failure-todo.test.ts",
  "  ▶ todo suite",
  "    ✖ deep failing child (0.1ms)",
  "      Error: boom",
  "          at app/failure-todo.test.ts:5:5",
  "  ⚠ todo suite (0.2ms) # TODO",
  "✔ app/failure-todo.test.ts (0.3ms)",
  "▶ app/failure-skip.test.ts",
  "    ﹣ skipped deep (0.01ms) # SKIP",
  "✔ app/failure-skip.test.ts (0.02ms)",
  "▶ app/merge.test.ts",
  "  ✖ bad merge (0.04ms)",
  "✖ app/merge.test.ts (0.27ms)",
]);

// A closed `▶ dup` heading must never be reused by a LATER same-named TODO row (a repeated
// summary row, or a TODO leaf sharing the name): the scan stops at the heading's own same-indent
// result row or an enclosing-scope boundary, so the genuine failure in between survives.
const SPEC_CLOSED_HEADING_REUSE = stamp([
  "▶ dup",
  "  ✔ fine (0.1ms)",
  "✔ dup (0.2ms)",
  "▶ app/merge.test.ts",
  "  ✖ bad merge (0.04ms)",
  "      at app/merge.test.ts:4:83",
  "✖ app/merge.test.ts (0.27ms)",
  "⚠ dup (0.2ms) # TODO",
]);
const SPEC_ENCLOSING_BOUNDARY = stamp([
  "▶ outer",
  "  ▶ dup",
  "    ✔ fine (0.1ms)",
  "✔ outer (0.2ms)",
  "▶ app/merge.test.ts",
  "  ✖ bad merge (0.04ms)",
  "      at app/merge.test.ts:4:83",
  "  ⚠ dup (0.2ms) # TODO",
  "✖ app/merge.test.ts (0.27ms)",
]);
const TAP_CLOSED_HEADING_REUSE = [
  "# Subtest: dup",
  "ok 1 - dup",
  "# Subtest: app/merge.test.ts",
  "not ok 2 - app/merge.test.ts",
  "  ---",
  "  location: '/work/app/merge.test.ts:1:1'",
  "  ...",
  "ok 3 - dup # TODO",
].join("\n");

const PASSING = ["app/failover.test.ts", "app/failsafe.test.ts", "app/failure-skip.test.ts", "app/failure-todo.test.ts", "app/failsafe-todo.test.ts"];

const cases: { name: string; log: string; failing: string[] }[] = [
  { name: "spec reporter via the unit runner (pass/skip/todo/slowest rows)", log: SPEC_LOG, failing: ["app/merge.test.ts"] },
  { name: "TAP reporter merged per file (nested subtests, todo YAML, skip, summaries)", log: TAP_LOG, failing: ["app/merge.test.ts"] },
  { name: "escaped \\# TODO in a failing TAP test title is not a directive", log: TAP_ESCAPED_TODO, failing: ["app/parser.test.ts"] },
  { name: "spec reporter passing/skipped suite headings are not evidence", log: SPEC_PASSING_SUITE, failing: ["app/merge.test.ts"] },
  { name: "truncated spec log never names the closed passing suite", log: SPEC_TRUNCATED_SUITE, failing: [] },
  { name: "nested TAP TODO/SKIP subtests (incl. failing children, unnamed rows) are not evidence", log: TAP_NESTED_TODO_SKIP, failing: ["app/merge.test.ts"] },
  { name: "nested spec TODO/SKIP suites (incl. failing children) are not evidence", log: SPEC_NESTED_TODO_SKIP, failing: ["app/merge.test.ts"] },
  { name: "a closed spec heading is never reused by a later same-named TODO row", log: SPEC_CLOSED_HEADING_REUSE, failing: ["app/merge.test.ts"] },
  { name: "a spec TODO scan stops at its enclosing-scope boundary", log: SPEC_ENCLOSING_BOUNDARY, failing: ["app/merge.test.ts"] },
  { name: "a closed TAP subtest heading is never reused by a later same-named TODO row", log: TAP_CLOSED_HEADING_REUSE, failing: ["app/merge.test.ts"] },
  { name: "truncated TAP log (no closing result rows)", log: TAP_TRUNCATED, failing: ["app/merge.test.ts"] },
];

for (const c of cases) {
  test(`logExcerpt names only genuinely failing files: ${c.name} (issue #1734)`, () => {
    const out = logExcerpt(c.log, Number.POSITIVE_INFINITY);
    for (const f of c.failing) assert.ok(namesAnyFile(out, [f]), `expected ${f} named:\n${out}`);
    for (const f of PASSING) assert.equal(namesAnyFile(out, [f]), false, `passing ${f} named as failure evidence:\n${out}`);
  });
}
