// GitHub I/O for carrying a human assessment across merge-only heads (issue #1052). The decision is
// pure (`acceptanceFor` in app/humanAssessment.ts); this module only reads the compare API and posts
// the audit marker, so both the converge-gate and the merge backstop share one reader.
import { enqueueViaComment, fetchPrBase, runGh, useGh } from "./github.ts";
import { githubFetch, githubHttpErrorFrom } from "./githubTransient.ts";
import type { AssessmentCarryReader, PrSideDiff } from "./humanAssessment.ts";
import { NANO_AGENT_COMMENT_MARKER } from "./operatorFeedback.ts";

/** GitHub caps a compare's `files` at 300 — a list that long may be truncated, so it is inconclusive. */
const MAX_COMPARE_FILES = 300;

async function compareJson(repo: string, base: string, head: string, token: string): Promise<unknown> {
  const enc = (r: string) => r.split("/").map(encodeURIComponent).join("/");
  return apiJson(`repos/${repo}/compare/${enc(base)}...${enc(head)}`, token);
}

async function apiJson(apiPath: string, token: string): Promise<unknown> {
  if (await useGh()) return JSON.parse(await runGh(["api", apiPath, "-H", "Accept: application/vnd.github+json"], { site: "assessment-carry.api-json" }));
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/${apiPath}`, { site: "assessment-carry.api-json",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
  });
  if (!r.ok) throw await githubHttpErrorFrom(r);
  return r.json();
}

/** Bounded cache of IMMUTABLE, SHA-keyed GitHub reads (PR #1502 review): a commit's tree and a
 * sha...sha compare never change, so a waiting PR re-polled every pass must not re-download them.
 * Only SUCCESSFUL, parseable results are cached; mutable reads (the base ref) are never cached. */
const IMMUTABLE_CACHE_MAX = 256;
const FULL_SHA = /^[0-9a-f]{40}$/i;

/** Whether `ref` is a full commit SHA (an immutable cache key). Exported for tests. */
export function isFullSha(ref: string): boolean {
  return FULL_SHA.test(ref);
}

/** Insertion-ordered LRU bounded at `max` entries. Exported for tests. */
export class BoundedCache<T> {
  private readonly m = new Map<string, T>();
  private readonly max: number;
  constructor(max: number = IMMUTABLE_CACHE_MAX) {
    this.max = max;
  }
  get size(): number {
    return this.m.size;
  }
  clear(): void {
    this.m.clear();
  }
  /** Memoize `read` under `key`; only results `keep` accepts (e.g. non-null) are cached. */
  async through(key: string, read: () => Promise<T>, keep: (v: T) => boolean): Promise<T> {
    const hit = this.m.get(key);
    if (hit !== undefined) {
      this.m.delete(key);
      this.m.set(key, hit);
      return hit;
    }
    const v = await read();
    if (keep(v)) {
      this.m.set(key, v);
      while (this.m.size > this.max) {
        const oldest = this.m.keys().next().value;
        if (oldest === undefined) break;
        this.m.delete(oldest);
      }
    }
    return v;
  }
}

/** The process-wide immutable caches (exported so tests can inspect/clear them). */
export const treeModesCache = new BoundedCache<TreeModes | null>();
export const mergeOnlyCache = new BoundedCache<boolean | null>();

/** Path → git file mode for one commit's tree. */
export type TreeModes = ReadonlyMap<string, string>;

/** Pure: path → mode from a `git/trees/<sha>?recursive=1` body; null when unreadable or truncated
 * (a truncated tree could hide a mode change, so the caller fails closed). */
export function parseTreeModes(j: unknown): TreeModes | null {
  if (j === null || typeof j !== "object" || !("tree" in j) || !Array.isArray(j.tree)) return null;
  if (!("truncated" in j) || j.truncated !== false) return null;
  const out = new Map<string, string>();
  for (const e of j.tree) {
    if (e === null || typeof e !== "object" || !("path" in e) || typeof e.path !== "string") return null;
    if (!("mode" in e) || typeof e.mode !== "string") return null;
    out.set(e.path, e.mode);
  }
  return out;
}

/** Pure: the merge-base sha a compare body reports, or null. */
export function compareMergeBase(j: unknown): string | null {
  if (j === null || typeof j !== "object" || !("merge_base_commit" in j)) return null;
  const m = j.merge_base_commit;
  return m !== null && typeof m === "object" && "sha" in m && typeof m.sha === "string" && m.sha ? m.sha : null;
}

/** Pure: the PR-side diff from a `compare/<base>...<sha>` body (the diff is merge-base(base, sha)..sha),
 * or null when it is unusable/possibly truncated. GitHub's JSON `patch` carries no file-mode headers,
 * so the file modes of the merge-base (`modes.base`) and head (`modes.head`) trees are folded into each
 * compared value — a mode change (e.g. a dropped executable bit) alongside an unchanged patch never
 * compares equal. Missing modes (null) fail closed. */
export function parsePrSideDiff(j: unknown, modes: { base: TreeModes; head: TreeModes } | null): PrSideDiff | null {
  if (modes === null) return null;
  if (j === null || typeof j !== "object" || !("files" in j) || !Array.isArray(j.files)) return null;
  if (j.files.length >= MAX_COMPARE_FILES) return null;
  const out = new Map<string, string | null>();
  for (const f of j.files) {
    if (f === null || typeof f !== "object" || !("filename" in f) || typeof f.filename !== "string") return null;
    const patch = "patch" in f && typeof f.patch === "string" ? f.patch : null;
    const status = "status" in f && typeof f.status === "string" ? f.status : "";
    const prev = "previous_filename" in f && typeof f.previous_filename === "string" ? f.previous_filename : "";
    // Key on the CURRENT filename (unique per compare, readable in a conflict list) and fold the
    // structured status + previous filename into the compared value, so emptying vs deleting a file,
    // or a rename `a`→`b` vs an edit to a file literally named `a -> b`, never compare equal. An
    // omitted patch is ALWAYS inconclusive (fail closed) — a binary can hide a content change.
    if (out.has(f.filename)) return null; // never overwrite: a discarded entry could hide a change
    const baseMode = modes.base.get(prev || f.filename) ?? "";
    const headMode = modes.head.get(f.filename) ?? "";
    out.set(f.filename, patch === null ? null : JSON.stringify([status, prev, baseMode, headMode, patch]));
  }
  return out;
}

/** Pure: from a `compare/<from>...<head>` body — walks head's FIRST-PARENT chain back to `from`: true
 * when every commit on it is a merge, false when it reaches a non-merge commit, null ONLY when GitHub
 * verifiably reports head is not a descendant (`behind`/`diverged`, e.g. a rebase). Any unreadable or
 * unverifiable shape (malformed body, truncated/missing commits, broken chain) THROWS, so the caller
 * fails closed instead of treating it as a rebase. Base commits merged in are second parents (ignored). */
export function parseMergeOnly(j: unknown, from: string, head: string): boolean | null {
  const unreadable = (why: string): never => {
    throw new Error(`merge-only ancestry unreadable: ${why}`);
  };
  if (j === null || typeof j !== "object" || !("status" in j)) return unreadable("no status");
  if (j.status === "behind" || j.status === "diverged") return null;
  if (j.status !== "ahead" || !("commits" in j) || !Array.isArray(j.commits) || j.commits.length === 0) return unreadable("not ahead");
  const parents = new Map<string, string[]>();
  for (const c of j.commits) {
    if (c === null || typeof c !== "object" || !("sha" in c) || typeof c.sha !== "string") return unreadable("commit sha");
    if (!("parents" in c) || !Array.isArray(c.parents)) return unreadable("commit parents");
    const ps: string[] = [];
    for (const p of c.parents) {
      if (p === null || typeof p !== "object" || !("sha" in p) || typeof p.sha !== "string") return unreadable("parent sha");
      ps.push(p.sha.toLowerCase());
    }
    parents.set(c.sha.toLowerCase(), ps);
  }
  const isFrom = (sha: string) => sha.startsWith(from.toLowerCase()) && from.length >= 7;
  const full = [...parents.keys()].find((k) => k.startsWith(head.toLowerCase()) && head.length >= 7);
  if (full === undefined) return unreadable("head missing");
  let cur = full;
  for (let i = 0; i <= parents.size; i++) {
    const ps = parents.get(cur);
    if (ps === undefined) return unreadable("broken first-parent chain");
    if (ps.length < 2) return false;
    if (isFrom(ps[0])) return true;
    cur = ps[0];
  }
  return unreadable("chain did not reach from");
}

/** The real reader for `repo#prNumber` (the base is read once, lazily). */
export function githubAssessmentCarryReader(repo: string, prNumber: number, token: string): AssessmentCarryReader {
  let base: Promise<string | null> | null = null;
  const readBase = () => {
    base ??= fetchPrBase(repo, prNumber, token);
    return base;
  };
  return {
    prSideDiff: async (sha) => {
      const b = await readBase();
      if (!b) return null;
      const j = await compareJson(repo, b, sha, token);
      const mb = compareMergeBase(j);
      if (mb === null) return null;
      const readTree = async (s: string) => parseTreeModes(await apiJson(`repos/${repo}/git/trees/${encodeURIComponent(s)}?recursive=1`, token));
      const tree = (s: string) => (isFullSha(s) ? treeModesCache.through(`tree:${repo}:${s.toLowerCase()}`, () => readTree(s), (v) => v !== null) : readTree(s));
      const [base, head] = await Promise.all([tree(mb), tree(sha)]);
      return parsePrSideDiff(j, base && head ? { base, head } : null);
    },
    mergeOnly: async (from, head) => {
      const read = async () => parseMergeOnly(await compareJson(repo, from, head, token), from, head);
      return isFullSha(from) && isFullSha(head)
        ? mergeOnlyCache.through(`merge-only:${repo}:${from.toLowerCase()}...${head.toLowerCase()}`, read, (v) => v !== null)
        : read();
    },
  };
}

/** Post the carried-acceptance audit comment (best effort — the decision does not depend on it). */
export async function postAssessmentCarried(repo: string, prNumber: number, marker: string, token: string): Promise<void> {
  await enqueueViaComment(repo, prNumber, token, `${marker}\n\n${NANO_AGENT_COMMENT_MARKER}`).catch(() => null);
}

/** Post a carry comment and REJECT on failure (issue #1502 closer-look): the rebase-carry path writes
 * its once-per-head audit row only after this resolves, so a failed post must surface as a rejection
 * — swallowing it would record the row (the dedupe key) and the comment would never be retried. */
export async function postAssessmentCarriedStrict(repo: string, prNumber: number, marker: string, token: string): Promise<void> {
  const r = await enqueueViaComment(repo, prNumber, token, `${marker}\n\n${NANO_AGENT_COMMENT_MARKER}`);
  if (!r?.ok) throw new Error(`carry comment post failed: ${r ? String(r.error) : "no result"}`);
}
