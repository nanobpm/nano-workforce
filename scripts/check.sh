#!/usr/bin/env bash
# The repo's FAST check command (issue #1947) — what the harness stop gate runs before an implementing
# agent may finish, and what CI runs too. Slow suites stay in CI: this runs lint, typecheck, the contract
# registry check and only the unit tests touched by the change (vs. origin/main).
set -euo pipefail
cd "$(dirname "$0")/.."
npm run --silent lint
npm run --silent typecheck
npm run --silent check:contracts
base="${CHECK_BASE:-origin/main}"
mapfile -t changed < <(git diff --name-only --diff-filter=d "$(git merge-base "$base" HEAD 2>/dev/null || echo HEAD)" -- '*.ts'; git diff --name-only --diff-filter=d -- '*.ts')
tests=()
for f in "${changed[@]}"; do
  case "$f" in
    *.test.ts) t="$f" ;;
    *.ts) t="${f%.ts}.test.ts" ;;
    *) continue ;;
  esac
  [[ -f "$t" ]] && tests+=("$t")
done
if ((${#tests[@]})); then
  mapfile -t tests < <(printf '%s\n' "${tests[@]}" | sort -u)
  node --experimental-strip-types scripts/run-unit-tests.ts "${tests[@]}"
fi
