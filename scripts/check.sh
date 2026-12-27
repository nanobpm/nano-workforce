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
# Changed paths INCLUDE deletions (a removed resource must still select the tests that read it) and
# non-ignored untracked files (a new test/file not yet `git add`ed); scheduling re-checks existence.
mb="$(git merge-base "$base" HEAD 2>/dev/null || echo HEAD)"
mapfile -t changed < <({ git diff --name-only "$mb"; git diff --name-only; git ls-files --others --exclude-standard; } | sort -u)
mapfile -t all_tests < <({ git ls-files '*.test.ts'; git ls-files --others --exclude-standard '*.test.ts'; } | sort -u)
tests=()
for f in "${changed[@]}"; do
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
    mapfile -t refs < <(grep -lF -- "$name" "${all_tests[@]}" 2>/dev/null || true)
    for r in "${refs[@]}"; do if [[ -f "$r" ]]; then tests+=("$r"); fi; done
  fi
done
if ((${#tests[@]})); then
  mapfile -t tests < <(printf '%s\n' "${tests[@]}" | sort -u)
  node --experimental-strip-types scripts/run-unit-tests.ts "${tests[@]}"
fi
