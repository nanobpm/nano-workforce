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
  for (const m of rebasePrompt.matchAll(/`(gh pr [^`]*)`/g)) assert(m[1].includes("--repo"), m[1]);
});

interface ForkFixture {
  root: string;
  base: string;
  fork: string;
  ws: string;
  forkHeadBefore: string;
  baseMain: string;
}

// A base repo and a contributor fork whose `feature` branch conflicts with an advanced base `main`;
// the workspace's `origin` is the fork and `nano-base` (per the brief) maps onto the local base repo.
function forkFixture(): ForkFixture {
  const root = mkdtempSync(join(tmpdir(), "nwf-fork-"));
  const seed = join(root, "seed");
  const base = join(root, "base.git");
  const fork = join(root, "fork.git");
  const ws = join(root, "ws");
  git(root, "init", "-q", "-b", "main", seed);
  commit(seed, "f.txt", "a\nb\nc\n", "init");
  git(root, "clone", "-q", "--bare", seed, base);
  git(root, "clone", "-q", "--bare", seed, fork);
  git(root, "clone", "-q", fork, ws);
  git(ws, "checkout", "-q", "-b", "feature");
  commit(ws, "f.txt", "a\nFORK\nc\n", "fork change");
  git(ws, "push", "-q", "origin", "feature");
  const forkHeadBefore = git(fork, "rev-parse", "feature");
  git(seed, "remote", "add", "base", base);
  commit(seed, "f.txt", "a\nBASE\nc\n", "base change");
  git(seed, "push", "-q", "base", "main");
  const baseMain = git(base, "rev-parse", "main");
  git(ws, "config", `url.${base}.insteadOf`, `https://github.com/${BASE_REPO}.git`);
  // The brief's fetch recipe with <repo>/<base> substituted.
  git(ws, "remote", "add", "nano-base", `https://github.com/${BASE_REPO}.git`);
  git(ws, "fetch", "-q", "nano-base", "main");
  assertEquals(git(ws, "rev-parse", "FETCH_HEAD"), baseMain);
  // origin (the fork) never had the base change: fetching from origin would have been wrong.
  assert(git(ws, "rev-parse", "origin/main") !== baseMain);
  return { root, base, fork, ws, forkHeadBefore, baseMain };
}

function assertBaseUntouched(fx: ForkFixture): void {
  assertEquals(git(fx.base, "rev-parse", "main"), fx.baseMain);
  assert(!git(fx.base, "branch", "--list", "feature"));
}

test("fork PR merge round with real git: base from nano-base, non-force fast-forward push to the fork head", () => {
  const fx = forkFixture();
  const { ws, fork } = fx;
  try {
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
    git(fork, "merge-base", "--is-ancestor", fx.forkHeadBefore, forkHeadAfter);
    git(fork, "merge-base", "--is-ancestor", fx.baseMain, forkHeadAfter);
    assertBaseUntouched(fx);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("fork PR rebase round with real git: base from nano-base, --force-with-lease push of a linear head to the fork", () => {
  const fx = forkFixture();
  const { ws, fork } = fx;
  try {
    try {
      git(ws, "rebase", "FETCH_HEAD");
    } catch {
      /* expected conflict */
    }
    writeFileSync(join(ws, "f.txt"), "a\nBASE\nFORK\nc\n");
    git(ws, "add", "f.txt");
    execFileSync("git", ["-c", "core.editor=true", "rebase", "--continue"], {
      cwd: ws,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1", GIT_EDITOR: "true" },
    });
    // A plain push of the rewritten head is rejected; the lease-guarded force push is required.
    let plainRejected = false;
    try {
      git(ws, "push", "-q", "origin", "feature");
    } catch {
      plainRejected = true;
    }
    assert(plainRejected, "a rewritten head must not fast-forward");
    git(ws, "push", "-q", `--force-with-lease=feature:${fx.forkHeadBefore}`, "origin", "feature");

    const forkHeadAfter = git(fork, "rev-parse", "feature");
    assertEquals(forkHeadAfter, git(ws, "rev-parse", "HEAD"));
    // Linear history on top of the base tip: its single parent is the base tip, no merge commit.
    assertEquals(git(fork, "rev-parse", `${forkHeadAfter}^`), fx.baseMain);
    assertEquals(git(fork, "rev-list", "--merges", `${fx.baseMain}..${forkHeadAfter}`), "");
    assertEquals(git(fork, "show", `${forkHeadAfter}:f.txt`), "a\nBASE\nFORK\nc");
    assertBaseUntouched(fx);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
