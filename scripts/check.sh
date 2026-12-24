#!/usr/bin/env bash
# The repo's FAST check command (issue #1947) — what the harness stop gate runs before an implementing
# agent may finish, and what CI runs too. Slow suites stay in CI: this runs lint, typecheck, the contract
# registry check and only the unit tests affected by the change (vs. origin/main): a changed file's
# sibling `<x>.test.ts`, a changed test itself, and every test that references a changed file by name
# (TypeScript importers, and tests that load a changed BPMN model / prompt / migration).
set -euo pipefail
cd "$(dirname "$0")/.."
npm run --silent lint
npm run --silent typecheck
npm run --silent check:contracts
base="${CHECK_BASE:-origin/main}"
mapfile -t changed < <({ git diff --name-only --diff-filter=d "$(git merge-base "$base" HEAD 2>/dev/null || echo HEAD)"; git diff --name-only --diff-filter=d; } | sort -u)
mapfile -t all_tests < <(git ls-files '*.test.ts')
tests=()
for f in "${changed[@]}"; do
  [[ -n "$f" ]] || continue
  case "$f" in
    *.test.ts) [[ -f "$f" ]] && tests+=("$f") ;;
    *.ts) [[ -f "${f%.ts}.test.ts" ]] && tests+=("${f%.ts}.test.ts") ;;
  esac
  case "$f" in
    node_modules/* | nano-generated/*) continue ;;
  esac
  name="$(basename "$f")"
  if ((${#all_tests[@]})); then
    mapfile -t refs < <(grep -lF -- "$name" "${all_tests[@]}" 2>/dev/null || true)
    ((${#refs[@]})) && tests+=("${refs[@]}")
  fi
done
if ((${#tests[@]})); then
  mapfile -t tests < <(printf '%s\n' "${tests[@]}" | sort -u)
  node --experimental-strip-types scripts/run-unit-tests.ts "${tests[@]}"
fi
