// Fork-PR (cross-repo head) conflict-resolution path, simulated end to end with real git (issue #1670).
// A fork PR's workspace has `origin` = the contributor's fork, so the brief must fetch the base through
// the `nano-base` remote, pass `--repo <base repo>` to every `gh` call, and (under `merge`) push to the
// fork head as a plain fast-forward. A live run against a real fork PR is an optional operator check
// (docs/agent-guide.md), not a gate.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { renderConflictStrategyBrief } from "./conflictStrategy.ts";

const BASE_REPO = "acme/app";
const rebasePrompt = readFileSync(new URL("../resources/prompts/rebase.md", import.meta.url), "utf8");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

function commit(cwd: string, file: string, body: string, msg: string): void {
  writeFileSync(join(cwd, file), body);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", msg);
}

for (const strategy of ["merge", "rebase"] as const) {
  test(`fork PR brief (${strategy}): base via nano-base, --repo on gh, push to origin`, () => {
    const brief = renderConflictStrategyBrief(strategy);
    assert(brief.includes("in a fork PR `origin` is the contributor's fork"));
    assert(brief.includes(`git remote add nano-base https://github.com/<repo>.git`));
    assert(brief.includes("git fetch nano-base <base>"));
    assert(brief.includes("Pass `--repo <repo>` to every `gh` call"));
    assert(brief.includes("Pushes still go to `origin` (the PR head)"));
    assert(!/git fetch origin <base>/.test(brief), "base must never be fetched from origin");
    for (const line of brief.split("\n")) {
      for (const m of line.matchAll(/`(gh pr [^`]*)`/g)) assert(m[1].includes("--repo"), `gh call without --repo: ${m[1]}`);
    }
    if (strategy === "merge") assert(brief.includes("**Never force-push**"));
    else assert(brief.includes("--force-with-lease"));
  });
}

test("rebase prompt contract covers the fork-PR path", () => {
  assert(rebasePrompt.includes("nano-base"));
  assert(rebasePrompt.includes('git fetch nano-base "<base>"'));
  assert(rebasePrompt.includes("every `gh` call must pass the base `--repo <repo>`"));
  assert(rebasePrompt.includes("**Never force-push**"));
  for (const m of rebasePrompt.matchAll(/`(gh pr (?:view|edit|comment)[^`]*)`/g)) assert(m[1].includes("--repo"), m[1]);
});

test("fork PR merge round with real git: base from nano-base, non-force fast-forward push to the fork head", () => {
  const root = mkdtempSync(join(tmpdir(), "nwf-fork-"));
  try {
    const seed = join(root, "seed");
    const base = join(root, "base.git");
    const fork = join(root, "fork.git");
    const ws = join(root, "ws");
    git(root, "init", "-q", "-b", "main", seed);
    commit(seed, "f.txt", "a\nb\nc\n", "init");
    git(root, "clone", "-q", "--bare", seed, base);
    git(root, "clone", "-q", "--bare", seed, fork);
    // Contributor branch on the fork.
    git(root, "clone", "-q", fork, ws);
    git(ws, "checkout", "-q", "-b", "feature");
    commit(ws, "f.txt", "a\nFORK\nc\n", "fork change");
    git(ws, "push", "-q", "origin", "feature");
    const forkHeadBefore = git(fork, "rev-parse", "feature");
    // Base advances with a conflicting change (only in the base repo, never in the fork).
    git(seed, "remote", "add", "base", base);
    commit(seed, "f.txt", "a\nBASE\nc\n", "base change");
    git(seed, "push", "-q", "base", "main");
    const baseMain = git(base, "rev-parse", "main");
    // Map the brief's literal https URL onto the local base repo.
    git(ws, "config", `url.${base}.insteadOf`, `https://github.com/${BASE_REPO}.git`);

    // Execute the brief's merge recipe with <repo>/<base> substituted.
    git(ws, "remote", "add", "nano-base", `https://github.com/${BASE_REPO}.git`);
    git(ws, "fetch", "-q", "nano-base", "main");
    assertEquals(git(ws, "rev-parse", "FETCH_HEAD"), baseMain);
    // origin (the fork) never had the base change: fetching from origin would have been wrong.
    assert(git(ws, "rev-parse", "origin/main") !== baseMain);
    try {
      git(ws, "merge", "-q", "FETCH_HEAD");
    } catch {
      /* expected conflict */
    }
    writeFileSync(join(ws, "f.txt"), "a\nBASE\nFORK\nc\n");
    git(ws, "add", "f.txt");
    git(ws, "commit", "-q", "--no-edit");
    git(ws, "push", "-q", "origin", "feature"); // no --force

    const forkHeadAfter = git(fork, "rev-parse", "feature");
    assertEquals(forkHeadAfter, git(ws, "rev-parse", "HEAD"));
    // Fast-forward: the old fork head and the base tip are both ancestors (no history rewrite).
    git(fork, "merge-base", "--is-ancestor", forkHeadBefore, forkHeadAfter);
    git(fork, "merge-base", "--is-ancestor", baseMain, forkHeadAfter);
    // The base repo is untouched by the push.
    assertEquals(git(base, "rev-parse", "main"), baseMain);
    assert(!git(base, "branch", "--list", "feature"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
