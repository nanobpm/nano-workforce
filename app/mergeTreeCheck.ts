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
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Run git (argv vector, no shell). Resolves exit code + stdout; never throws on a non-zero exit. */
function git(
  args: string[],
  cwd: string | undefined,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  input?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  // A cancelled check never starts a later stage (#1279 review): the caller's lock is gone.
  if (signal?.aborted) return Promise.resolve({ code: -1, stdout: "", stderr: "aborted" });
  return new Promise((resolve) => {
    const child = execFile("git", args, { cwd, env, signal, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : -1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
    // Paths go over stdin NUL-delimited (`--stdin -z`): raw bytes, never C-quoted or argv-bounded.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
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
 * world-readable via `ps`/`/proc/<pid>/cmdline`, the environment is not.
 *
 * Issue #1427: GitHub's git-over-HTTPS endpoint authenticates every token kind (classic/fine-grained
 * PAT, App installation token) with HTTP Basic `x-access-token:<token>`; a `Bearer` header is
 * rejected for classic PATs, so a valid token read as an auth failure and over-serialised the pair.
 * When a token is given, host credential helpers are also cleared so a stale stored credential can't
 * shadow it, and any GIT_CONFIG_* entries already in the environment are preserved (appended to).
 * `http.extraHeader` is multi-valued, so an empty GitHub-scoped entry is appended first: it resets
 * the list, dropping any inherited Authorization header that would otherwise be sent alongside ours. */
export function authEnv(token: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: "0" };
  if (!token) return env;
  const existing = Number.parseInt(base.GIT_CONFIG_COUNT ?? "0", 10);
  const n = Number.isInteger(existing) && existing > 0 ? existing : 0;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    ...env,
    GIT_CONFIG_COUNT: String(n + 3),
    [`GIT_CONFIG_KEY_${n}`]: "credential.helper",
    [`GIT_CONFIG_VALUE_${n}`]: "",
    [`GIT_CONFIG_KEY_${n + 1}`]: "http.https://github.com/.extraHeader",
    [`GIT_CONFIG_VALUE_${n + 1}`]: "",
    [`GIT_CONFIG_KEY_${n + 2}`]: "http.https://github.com/.extraHeader",
    [`GIT_CONFIG_VALUE_${n + 2}`]: `Authorization: Basic ${basic}`,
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
  signal?: AbortSignal,
  source: MergeCheckSource = {},
): Promise<boolean | null> {
  // ONE deadline for the whole fetch + merge sequence (#1279 review), not a fresh timeout per stage,
  // and a shared signal that kills the active git child and skips every later stage on expiry — so a
  // timed-out check can't outlive the caller's repo-wide overlap lock and race a later fetch.
  const deadlineAt = Date.now() + timeoutMs;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const onAbort = () => ctl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) ctl.abort();
  try {
    return await runMergeCheck(repo, a, b, token, deadlineAt, ctl.signal, source);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Where {@link prHeadsMergeCleanly} fetches from and caches objects (issue #1332 test seam).
 * Production uses the defaults: `https://github.com/<repo>.git` and a per-repo dir under tmpdir. */
export interface MergeCheckSource {
  /** Remote URL to fetch `refs/pull/<n>/head` from. */
  remote?: string;
  /** Root of the per-repo bare caches. */
  cacheRoot?: string;
}

async function runMergeCheck(
  repo: string,
  a: number,
  b: number,
  token: string,
  deadlineAt: number,
  signal: AbortSignal,
  source: MergeCheckSource,
): Promise<boolean | null> {
  const left = () => Math.max(1, deadlineAt - Date.now());
  if (!safeRepo(repo) || !Number.isInteger(a) || !Number.isInteger(b)) return null;
  try {
    const dir = join(source.cacheRoot ?? join(tmpdir(), "nwf-merge-tree"), repo.replace("/", "__"));
    await mkdir(dir, { recursive: true });
    if (!(await isBare(dir, left(), signal))) {
      if ((await git(["init", "--bare", "--quiet", dir], undefined, left(), undefined, signal)).code !== 0) return null;
    }
    const fetched = await git(
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--force",
        source.remote ?? `https://github.com/${repo}.git`,
        `+refs/pull/${a}/head:refs/nwf/pr/${a}`,
        `+refs/pull/${b}/head:refs/nwf/pr/${b}`,
      ],
      dir,
      left(),
      authEnv(token),
      signal,
    );
    if (fetched.code !== 0) {
      // Fail closed (#1279 review): an auth failure (e.g. a private repo the token can't read) is
      // NOT "no collision" — return unknown so the caller keeps the file rule (a dependency edge),
      // and log it loudly so a mis-scoped token is visible instead of silently degrading the check.
      if (isAuthFailure(fetched.stderr)) {
        console.warn(`[overlap] ${repo} #${a}+#${b} merge-tree: git fetch authentication failed — treating as a possible collision`);
      }
      // Issue #1332: never fall through to the cached refs of an EARLIER successful fetch — they may
      // be stale heads, and a verdict over them could retire (or keep) an edge for code that no
      // longer exists. Unknown keeps the file rule; the next (re)submit re-runs the check and
      // recovers the pair once the fetch succeeds again.
      return null;
    }
    return await mergeTreeClean(dir, `refs/nwf/pr/${a}`, `refs/nwf/pr/${b}`, left, signal);
  } catch {
    return null;
  }
}

/** Whether commits `a` and `b` of the repository at `dir` merge cleanly against their merge base
 * (`git merge-tree --write-tree`): true clean, false conflict, null unknown. */
export async function mergeTreeClean(
  dir: string,
  a: string,
  b: string,
  timeoutMs: number | (() => number) = 60_000,
  signal?: AbortSignal,
): Promise<boolean | null> {
  const t = typeof timeoutMs === "function" ? timeoutMs : () => timeoutMs;
  // No `--quiet`: it only exists in newer git (2.44+); on older git it is a usage error (exit 129)
  // and every check would read as unknown. `--name-only --no-messages` keeps the output small.
  // A missing commit must read as unknown, not as a conflict (merge-tree exits 1 for both).
  for (const ref of [a, b]) {
    if ((await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], dir, t(), undefined, signal)).code !== 0) return null;
  }
  const res = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", a, b], dir, t(), undefined, signal);
  const verdict = mergeTreeVerdict(res.code);
  if (verdict !== false) return verdict;
  // Issue #1427: a conflict confined to files the repo's .gitignore ignores (committed build output,
  // generated artefacts) is regenerated, not hand-merged — it is not a real collision. A path must
  // be ignored at BOTH heads, so the verdict is symmetric in (a, b): one side dropping an ignore rule
  // keeps the conflict real whichever PR is scanned first.
  const paths = conflictedPaths(res.stdout);
  if (paths.length === 0) return false;
  for (const ref of [a, b]) {
    const ignored = await ignoredPaths(dir, ref, paths, t, signal);
    if (ignored === null || !paths.every((p) => ignored.has(p))) return false;
  }
  return true;
}

/** Pure: the conflicted paths from `git merge-tree --write-tree --name-only --no-messages -z` output —
 * NUL-delimited raw paths (never C-quoted): the tree OID, then one path per entry until an empty one. */
export function conflictedPaths(stdout: string): string[] {
  const lines = stdout.split("\0");
  const out: string[] = [];
  for (const line of lines.slice(1)) {
    if (line === "") break;
    if (!out.includes(line)) out.push(line);
  }
  return out;
}

/** Pure: every directory (repo-relative, "" for the root) whose .gitignore can affect `paths`. */
export function gitignoreDirs(paths: string[]): string[] {
  const dirs = new Set<string>([""]);
  for (const p of paths) {
    let d = dirname(p);
    while (d !== "." && d !== "" && d !== "/") {
      dirs.add(d);
      d = dirname(d);
    }
  }
  return [...dirs];
}

/** Which of `paths` the .gitignore files committed at `ref` ignore (host global excludes and the
 * cached repo's info/exclude are NOT consulted — only the repo's own committed rules). null when the check could not run (caller keeps the conflict). */
async function ignoredPaths(
  dir: string,
  ref: string,
  paths: string[],
  t: () => number,
  signal?: AbortSignal,
): Promise<Set<string> | null> {
  const work = await mkdtemp(join(tmpdir(), "nwf-ignore-"));
  try {
    const tree = join(work, "tree");
    let any = false;
    for (const d of gitignoreDirs(paths)) {
      const file = `${d === "" ? "" : `${d}/`}.gitignore`;
      // Absent vs unreadable (#1427 review): only a path ls-tree positively reports as missing is an
      // absent .gitignore. Any failure, a non-blob entry, or an unreadable blob means the ignore
      // rules are incomplete — return null so the conflict is kept (fail closed).
      const listed = await git(["ls-tree", "-z", ref, "--", file], dir, t(), undefined, signal);
      if (listed.code !== 0) return null;
      if (listed.stdout === "") continue;
      // Regular files only (100644/100755): Git never reads a symlinked (120000) .gitignore, so its
      // link target must not become ignore rules — fail closed (#1427 review).
      if (!/^100(644|755) blob [0-9a-f]+\t/.test(listed.stdout)) return null;
      const shown = await git(["show", `${ref}:${file}`], dir, t(), undefined, signal);
      if (shown.code !== 0) return null;
      await mkdir(join(tree, d), { recursive: true });
      await writeFile(join(tree, d, ".gitignore"), shown.stdout);
      any = true;
    }
    if (!any) return new Set();
    // Run check-ignore in an ISOLATED repository with an empty template (#1427 review): the cached
    // repo's info/exclude (possibly inherited from a host init template) and host global excludes
    // must never waive a conflict — only the .gitignore files committed at `ref` count.
    const gitDir = join(work, "git");
    if ((await git(["init", "--quiet", "--bare", "--template=", gitDir], undefined, t(), undefined, signal)).code !== 0) return null;
    const res = await git(
      ["-c", "core.excludesFile=/dev/null", `--git-dir=${gitDir}`, `--work-tree=${tree}`, "check-ignore", "--no-index", "--stdin", "-z"],
      tree,
      t(),
      undefined,
      signal,
      paths.map((p) => `${p}\0`).join(""),
    );
    // check-ignore: 0 some ignored, 1 none ignored, anything else an error.
    if (res.code === 1) return new Set();
    if (res.code !== 0) return null;
    return new Set(res.stdout.split("\0").filter((l) => l !== ""));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function isBare(dir: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  const r = await git(["rev-parse", "--is-bare-repository"], dir, timeoutMs, undefined, signal);
  return r.code === 0 && r.stdout.trim() === "true";
}

/** Pure: the conflicted paths from `git merge-tree -z --write-tree --name-only --no-messages` stdout.
 * NUL-delimited (issue #1498): the first field is the result tree OID; on a conflict (exit 1) every
 * following non-empty field is one conflicted path, verbatim (no C-quoting, no trimming — a path may
 * contain spaces, tabs, newlines or non-ASCII). An empty field ends the list. Deduplicated, order kept. */
export function parseMergeTreeConflicts(stdout: string): string[] {
  const fields = stdout.split("\0").slice(1);
  const out: string[] = [];
  for (const path of fields) {
    if (path === "") break;
    if (!out.includes(path)) out.push(path);
  }
  return out;
}

/** Git's branch-name rules (`git check-ref-format --branch`), so any valid base branch — e.g.
 * `release/1.2+hotfix` or a non-ASCII name — is accepted, while anything that could be read as an
 * option or break the refspec is refused. */
export function safeRef(ref: string): boolean {
  if (ref === "" || ref === "@" || ref.startsWith("-") || ref.endsWith("/") || ref.endsWith(".")) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(ref) || ref.includes("..") || ref.includes("@{")) return false;
  return ref.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));
}

/** The files PR `prNumber` of `repo` at exactly `headSha` conflicts on against the tip of `baseRef` (issue #1498), from
 * `git merge-tree`. `[]` when it merges cleanly; `null` when the check could not run (bad input, fetch
 * refused, timeout) — the caller records the conflict without files rather than guessing. Uses its own
 * bare cache so it never races the overlap check's repo-wide lock. */
export async function conflictingFilesAgainstBase(
  repo: string,
  prNumber: number,
  baseRef: string,
  headSha: string,
  token: string,
  timeoutMs = 60_000,
  remote = `https://github.com/${repo}.git`,
): Promise<string[] | null> {
  if (!safeRepo(repo) || !Number.isInteger(prNumber) || !safeRef(baseRef) || !/^[0-9a-f]{40}$/.test(headSha)) return null;
  // Serialise the whole fetch/merge per repository: detached observations of different PRs share
  // this bare cache and the base ref, so concurrent fetches would contend on its lock (PR #1506).
  const prev = conflictFilesChains.get(repo) ?? Promise.resolve();
  const run = prev.then(() => conflictingFilesUnlocked(repo, prNumber, baseRef, headSha, token, timeoutMs, remote));
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  conflictFilesChains.set(repo, tail);
  void tail.then(() => {
    if (conflictFilesChains.get(repo) === tail) conflictFilesChains.delete(repo);
  });
  return run.catch(() => null);
}

/** The cached ref for base branch `baseRef`, digested into ONE fixed-length path component so no
 * cached base ref is ever a prefix directory of another (`feature` vs `feature/x` would otherwise
 * D/F-conflict) and no branch name, however long, exceeds a filesystem's component-length limit. */
export function baseCacheRef(baseRef: string): string {
  return `refs/nwf/base/${createHash("sha256").update(baseRef, "utf8").digest("hex")}`;
}

const conflictFilesChains = new Map<string, Promise<void>>();

async function conflictingFilesUnlocked(
  repo: string,
  prNumber: number,
  baseRef: string,
  headSha: string,
  token: string,
  timeoutMs: number,
  remote: string,
): Promise<string[] | null> {
  const deadlineAt = Date.now() + timeoutMs;
  const left = () => Math.max(1, deadlineAt - Date.now());
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const dir = join(tmpdir(), "nwf-conflict-files", repo.replace("/", "__"));
    await mkdir(dir, { recursive: true });
    if (!(await isBare(dir, left(), ctl.signal))) {
      if ((await git(["init", "--bare", "--quiet", dir], undefined, left(), undefined, ctl.signal)).code !== 0) return null;
    }
    const head = `refs/nwf/pr/${prNumber}`;
    const base = baseCacheRef(baseRef);
    const fetched = await git(
      ["fetch", "--quiet", "--no-tags", "--force", remote, `+refs/pull/${prNumber}/head:${head}`, `+refs/heads/${baseRef}:${base}`],
      dir,
      left(),
      authEnv(token),
      ctl.signal,
    );
    if (fetched.code !== 0) return null;
    // Merge the EXACT observed head, never whatever the PR points at now (a push/rebase mid-flight
    // would misattribute another head's files). Fetch it by SHA if the PR ref has moved on.
    const have = async () => (await git(["rev-parse", "--verify", "--quiet", `${headSha}^{commit}`], dir, left(), undefined, ctl.signal)).code === 0;
    if (!(await have())) {
      await git(["fetch", "--quiet", "--no-tags", remote, headSha], dir, left(), authEnv(token), ctl.signal);
      if (!(await have())) return null;
    }
    const res = await git(["merge-tree", "-z", "--write-tree", "--name-only", "--no-messages", base, headSha], dir, left(), undefined, ctl.signal);
    const verdict = mergeTreeVerdict(res.code);
    if (verdict === null) return null;
    return verdict ? [] : parseMergeTreeConflicts(res.stdout);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
