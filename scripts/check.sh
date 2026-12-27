#!/usr/bin/env bash
# The repo's FAST check command (issue #1947) — what the harness stop gate runs before an implementing
# agent may finish, and what CI runs too. Slow suites stay in CI: this runs lint, typecheck, the contract
# registry check and only the unit tests affected by the change (vs. origin/main): a changed file's
# sibling `<x>.test.ts`, a changed test itself, and every test that references a changed file by name
# (TypeScript importers, and tests that load a changed BPMN model / prompt / migration).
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
# Agent checkouts start without node_modules: install the locked dependencies first. --prefer-offline
# needs no network when the npm cache is warm; --ignore-scripts because no check needs install scripts.
for tool in biome tsc urban; do
  [[ -x "node_modules/.bin/$tool" ]] && continue
  echo "check.sh: node_modules/.bin/$tool is missing; running npm ci" >&2
  if ! npm ci --no-audit --no-fund --ignore-scripts --prefer-offline >&2; then
    echo "check.sh: dependencies are not installed and \`npm ci\` failed (see above); run \`npm ci\` and retry" >&2
    exit 2
  fi
  break
done
npm run --silent lint
npm run --silent typecheck
npm run --silent check:contracts
base="${CHECK_BASE:-origin/main}"
# Changed paths INCLUDE deletions (a removed resource must still select the tests that read it) and
# non-ignored untracked files (a new test/file not yet `git add`ed); scheduling re-checks existence.
mb="$(git merge-base "$base" HEAD 2>/dev/null || echo HEAD)"
# Stock macOS bash is 3.2: no `mapfile`, and an EMPTY "${array[@]}" is an unbound variable under `set -u`.
# So read lists with `while read`, and expand a possibly empty array only behind a length check.
all_tests=()
while IFS= read -r f; do all_tests+=("$f"); done < <({ git ls-files '*.test.ts'; git ls-files --others --exclude-standard '*.test.ts'; } | sort -u)
tests=()
while IFS= read -r f; do
  [[ -n "$f" ]] || continue
  case "$f" in
    *.test.ts) [[ -f "$f" ]] && tests+=("$f") ;;
    *.ts) [[ -f "${f%.ts}.test.ts" ]] && tests+=("${f%.ts}.test.ts") ;;
  esac
  # Migrations are discovered by directory scan, never by filename: map the dir explicitly.
  case "$f" in
    db/migrations/*) [[ -f app/migration-upgrade-smoke.test.ts ]] && tests+=(app/migration-upgrade-smoke.test.ts) ;;
  esac
  case "$f" in
    node_modules/* | nano-generated/*) continue ;;
  esac
  name="$(basename "$f")"
  if ((${#all_tests[@]})); then
    while IFS= read -r r; do
      if [[ -f "$r" ]]; then tests+=("$r"); fi
    done < <(grep -lF -- "$name" "${all_tests[@]}" 2>/dev/null || true)
  fi
done < <({ git diff --name-only "$mb"; git diff --name-only; git ls-files --others --exclude-standard; } | sort -u)
if ((${#tests[@]})); then
  selected=()
  while IFS= read -r t; do selected+=("$t"); done < <(printf '%s\n' "${tests[@]}" | sort -u)
  node --experimental-strip-types scripts/run-unit-tests.ts "${selected[@]}"
fi
