#!/usr/bin/env bash
# The repo's FAST check command (issue #1947) — what the harness stop gate runs before an implementing
# agent may finish, and what CI runs too. Slow suites stay in CI: this runs lint, typecheck, the contract
# registry check and only the unit tests affected by the change (vs. origin/main), as selected (and
# capped) by scripts/select-tests.ts.
set -euo pipefail
cd "$(dirname "$0")/.."
# Exit 126/127 means "the gate itself is not runnable" to the stop gate, which then SKIPS it. This script
# exists and runs, so a missing tool inside it is a failure to fix, never a reason to skip (issue #2042).
on_exit() {
  local rc=$?
  if ((rc == 126 || rc == 127)); then
    echo "check.sh: a command it needs is not runnable (exit $rc, see above); run \`npm ci\` and retry" >&2
    exit 2
  fi
}
trap on_exit EXIT
# Announce each step: when the stop gate times out, the last marker names the step that was running
# (STOP_GATE_STEP_MARKER in app/stopGate.ts).
step() { echo "check.sh: step: $*" >&2; }
# Agent checkouts start without node_modules: install the locked dependencies first. --prefer-offline
# needs no network when the npm cache is warm; --ignore-scripts because no check needs install scripts.
for tool in biome tsc urban; do
  [[ -x "node_modules/.bin/$tool" ]] && continue
  step "npm ci"
  echo "check.sh: node_modules/.bin/$tool is missing; running npm ci" >&2
  if ! npm ci --no-audit --no-fund --ignore-scripts --prefer-offline >&2; then
    echo "check.sh: dependencies are not installed and \`npm ci\` failed (see above); run \`npm ci\` and retry" >&2
    exit 2
  fi
  break
done
step lint
npm run --silent lint
step typecheck
npm run --silent typecheck
step check:contracts
npm run --silent check:contracts
base="${CHECK_BASE:-origin/main}"
# Changed paths INCLUDE deletions (a removed resource must still select the tests that read it), both
# sides of a rename, and non-ignored untracked files (a new test/file not yet `git add`ed).
# Prints `false` with exit 0 outside a work tree, so compare the output.
[[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true ]] || exit 0
mb="$(git merge-base "$base" HEAD 2>/dev/null || echo HEAD)"
changed="$({
  git -c core.quotePath=false diff --no-renames --name-only "$mb" &&
    git -c core.quotePath=false ls-files --others --exclude-standard
} | sort -u)"
[[ -n "$changed" ]] || exit 0
step "select tests"
# A plain assignment, so a failing selector fails the check (a process substitution would hide it).
tests="$(printf '%s\n' "$changed" | node --experimental-strip-types scripts/select-tests.ts)"
[[ -n "$tests" ]] || exit 0
# Stock macOS bash is 3.2: no `mapfile`.
selected=()
while IFS= read -r t; do selected+=("$t"); done <<<"$tests"
step "unit tests (${#selected[@]} files)"
node --experimental-strip-types scripts/run-unit-tests.ts "${selected[@]}"
