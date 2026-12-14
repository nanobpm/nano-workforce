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
  const apiPath = `repos/${repo}/compare/${enc(base)}...${enc(head)}`;
  if (await useGh()) return JSON.parse(await runGh(["api", apiPath, "-H", "Accept: application/vnd.github+json"]));
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/${apiPath}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
  });
  if (!r.ok) throw await githubHttpErrorFrom(r);
  return r.json();
}

/** Pure: the PR-side diff from a `compare/<base>...<sha>` body (the diff is merge-base(base, sha)..sha),
 * or null when it is unusable/possibly truncated. */
export function parsePrSideDiff(j: unknown): PrSideDiff | null {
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
    out.set(f.filename, patch === null ? null : JSON.stringify([status, prev, patch]));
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
      return b ? parsePrSideDiff(await compareJson(repo, b, sha, token)) : null;
    },
    mergeOnly: async (from, head) => parseMergeOnly(await compareJson(repo, from, head, token), from, head),
  };
}

/** Post the carried-acceptance audit comment (best effort — the decision does not depend on it). */
export async function postAssessmentCarried(repo: string, prNumber: number, marker: string, token: string): Promise<void> {
  await enqueueViaComment(repo, prNumber, token, `${marker}\n\n${NANO_AGENT_COMMENT_MARKER}`).catch(() => null);
}
