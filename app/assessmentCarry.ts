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
    // A pure rename/removal has a meaningful identity without a patch; anything else needs the patch.
    const key = status === "renamed" ? `${prev} -> ${f.filename}` : f.filename;
    out.set(key, patch ?? (status === "renamed" || status === "removed" ? `[${status}]` : null));
  }
  return out;
}

/** Pure: from a `compare/<from>...<head>` body — true when head strictly descends `from` adding only
 * merge commits, false when it adds a non-merge commit, null when it is not a descendant (rebase). */
export function parseMergeOnly(j: unknown): boolean | null {
  if (j === null || typeof j !== "object" || !("status" in j) || !("commits" in j) || !Array.isArray(j.commits)) return null;
  if (j.status !== "ahead") return null;
  if (j.commits.length === 0) return null;
  return j.commits.every((c: unknown) => c !== null && typeof c === "object" && "parents" in c && Array.isArray(c.parents) && c.parents.length > 1);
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
    mergeOnly: async (from, head) => parseMergeOnly(await compareJson(repo, from, head, token)),
  };
}

/** Post the carried-acceptance audit comment (best effort — the decision does not depend on it). */
export async function postAssessmentCarried(repo: string, prNumber: number, marker: string, token: string): Promise<void> {
  await enqueueViaComment(repo, prNumber, token, `${marker}\n\n${NANO_AGENT_COMMENT_MARKER}`).catch(() => null);
}
