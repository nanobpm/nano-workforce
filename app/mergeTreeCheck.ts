// nano-workforce — real-collision check for overlapping PRs (issue #1279).
//
// Two PRs that touch the same file usually still merge cleanly together. Before overlap detection
// (app/prOverlap.ts) serialises a pair, it asks git whether the two PR heads merge cleanly against
// their merge base (`git merge-tree --write-tree`). Clean → the overlap is only informational; a
// conflict → today's dependency edge. Any failure (no git, fetch refused, timeout) → `null`, and the
// caller falls back to the file rule.
//
// The objects live in a per-repo bare cache under the OS temp dir, fetched by `refs/pull/<n>/head`
// (works for fork PRs). The fetch authenticates with the token when one is given (an
// `http.extraHeader`, never on the command line of a shell), else with the host git credentials.
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Run git (argv vector, no shell). Resolves exit code + stdout; never throws on a non-zero exit. */
function git(
  args: string[],
  cwd: string | undefined,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : -1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** Pure: the verdict of `git merge-tree --write-tree` from its exit code — 0 clean, 1 conflicted,
 * anything else (usage error, missing object, killed) unknown. */
export function mergeTreeVerdict(code: number): boolean | null {
  if (code === 0) return true;
  if (code === 1) return false;
  return null;
}

/** The env carrying the token as git config (GIT_CONFIG_COUNT/KEY/VALUE), never as argv — argv is
 * world-readable via `ps`/`/proc/<pid>/cmdline`, the environment is not. */
export function authEnv(token: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (!token) return env;
  return {
    ...env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`,
  };
}

/** Pure: whether git's stderr reports an authentication/authorisation failure (bad/absent token,
 * private repo unreadable — GitHub answers 401/403, or "repository not found" for an unreadable private repo). */
export function isAuthFailure(stderr: string): boolean {
  return /authentication failed|could not read username|terminal prompts disabled|\b40[13]\b|permission denied|repository not found|access denied/i.test(stderr);
}

const safeRepo = (repo: string) => /^[\w.-]+\/[\w.-]+$/.test(repo);

/** Whether PRs `a` and `b` of `repo` merge cleanly together: true clean, false conflict, null when
 * the check could not run (the caller then falls back to the file rule). */
export async function prHeadsMergeCleanly(
  repo: string,
  a: number,
  b: number,
  token: string,
  timeoutMs = 60_000,
): Promise<boolean | null> {
  if (!safeRepo(repo) || !Number.isInteger(a) || !Number.isInteger(b)) return null;
  try {
    const dir = join(tmpdir(), "nwf-merge-tree", repo.replace("/", "__"));
    await mkdir(dir, { recursive: true });
    if (!(await isBare(dir, timeoutMs))) {
      if ((await git(["init", "--bare", "--quiet", dir], undefined, timeoutMs)).code !== 0) return null;
    }
    const fetched = await git(
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--force",
        `https://github.com/${repo}.git`,
        `+refs/pull/${a}/head:refs/nwf/pr/${a}`,
        `+refs/pull/${b}/head:refs/nwf/pr/${b}`,
      ],
      dir,
      timeoutMs,
      authEnv(token),
    );
    if (fetched.code !== 0) {
      // Fail closed (#1279 review): an auth failure (e.g. a private repo the token can't read) is
      // NOT "no collision" — return unknown so the caller keeps the file rule (a dependency edge),
      // and log it loudly so a mis-scoped token is visible instead of silently degrading the check.
      if (isAuthFailure(fetched.stderr)) {
        console.warn(`[overlap] ${repo} #${a}+#${b} merge-tree: git fetch authentication failed — treating as a possible collision`);
      }
      return null;
    }
    return await mergeTreeClean(dir, `refs/nwf/pr/${a}`, `refs/nwf/pr/${b}`, timeoutMs);
  } catch {
    return null;
  }
}

/** Whether commits `a` and `b` of the repository at `dir` merge cleanly against their merge base
 * (`git merge-tree --write-tree`): true clean, false conflict, null unknown. */
export async function mergeTreeClean(dir: string, a: string, b: string, timeoutMs = 60_000): Promise<boolean | null> {
  // A missing commit must read as unknown, not as a conflict (merge-tree exits 1 for both).
  for (const ref of [a, b]) {
    if ((await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], dir, timeoutMs)).code !== 0) return null;
  }
  const res = await git(["merge-tree", "--write-tree", "--quiet", a, b], dir, timeoutMs);
  return mergeTreeVerdict(res.code);
}

async function isBare(dir: string, timeoutMs: number): Promise<boolean> {
  const r = await git(["rev-parse", "--is-bare-repository"], dir, timeoutMs);
  return r.code === 0 && r.stdout.trim() === "true";
}
