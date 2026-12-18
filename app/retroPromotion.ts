// Retro promotion-PR reconcile (issue #1199) — the canonical decision behind `pr.retro-promote-pr`.
//
// The `senior:retro` agent runs in a sandbox whose branch is pushed by the SUPERVISOR only after the
// round, so its own `gh pr create --head <branch>` can fail (the remote head does not exist yet). The
// agent then reports `status: "filed"` with its `branch` and NO `pr` (a pending-PR filed result). This
// step runs AFTER the round, between `synthesize` and `record` in retro.bpmn: it adopts an existing
// open PR on the reported branch, or opens a (ready, human-reviewed) PR from it when the branch was
// pushed ahead of base — so a filed promotion is never silently downgraded to `skipped`.
//
// The GitHub reads/writes are injected so the decision is exhaustively unit-tested.
import type { CreatedPr, HeadPr } from "./github.ts";

export interface RetroPromotionInput {
  status?: unknown;
  pr?: unknown;
  repo?: unknown;
  /** The branch the agent reported (top-level `branch` result key). */
  branch?: unknown;
  /** The harness's reserved result envelope (`io.nanobpm.agentResult`), which may carry `branch`. */
  agentResult?: unknown;
  summary?: unknown;
  issueUrl?: unknown;
  planKey?: unknown;
}

export interface RetroPromotionIo {
  listPrsForHead: (repo: string, head: string, token: string) => Promise<HeadPr[] | null>;
  branchHead: (repo: string, branch: string, token: string) => Promise<string | null>;
  defaultBranch: (repo: string, token: string) => Promise<string | null>;
  compare: (repo: string, base: string, head: string, token: string) => Promise<{ aheadBy: number } | null>;
  createPr: (repo: string, head: string, base: string, title: string, body: string, token: string) => Promise<CreatedPr | null>;
}

export interface RetroPromotionResult extends Record<string, unknown> {
  /** The promotion PR key (`owner/repo#n`), or null when none is observable. */
  pr: string | null;
  /** The branch the PR was looked up / opened from (null when none was reported). */
  retroBranch: string | null;
  /** What this step did: passthrough | adopted | opened | pending. */
  retroPromotion: "passthrough" | "adopted" | "opened" | "pending";
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** The branch the retro agent reported — its own `branch` result key first, else the harness's
 *  `io.nanobpm.agentResult.branch` envelope. */
export function reportedRetroBranch(input: Pick<RetroPromotionInput, "branch" | "agentResult">): string | null {
  const top = str(input.branch);
  if (top) return top;
  const env = input.agentResult;
  if (env !== null && typeof env === "object" && "branch" in env) return str(env.branch);
  return null;
}

/** Normalise a PR ref (`owner/repo#n` or a GitHub PR URL) to `owner/repo#n`. */
function prKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

/** The promotion-authorising outcome vars, cleared to null by every task that hands off to the
 *  `synthesize` agent (pr.conformance-record, pr.conformance-ack). The conformance agent's own
 *  `status: "filed"` (and any `pr`/`branch`) lives in the same process scope, so without this a
 *  synthesis round that completes with commits but no result vars would inherit it and open a
 *  ready promotion PR for partial work. Only synthesis's OWN `filed` may authorise promotion. */
export const CLEARED_RETRO_OUTCOME = { status: null, pr: null, branch: null, "io.nanobpm.agentResult": null } as const;

/** The deterministic promotion branch the harness cuts for a retro run (seeded via the canonical
 *  repository envelope so the supervisor pushes it after the round). One per epic plan key. */
export function retroBranchCreate(planKey: string): string {
  const slug = planKey.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "epic";
  return `retro/${slug}`;
}

export function retroPrTitle(summary: string | null): string {
  const s = (summary ?? "").split("\n")[0].trim();
  const short = s.length > 72 ? `${s.slice(0, 69)}...` : s;
  const subject = short || "promote epic learnings";
  // Conventional PR title (pr-title-lint.yml): a supported type and a lowercase-initial subject.
  return `docs(retro): ${subject.charAt(0).toLowerCase()}${subject.slice(1)}`;
}

export async function reconcileRetroPromotion(
  input: RetroPromotionInput,
  io: RetroPromotionIo,
  token: string,
): Promise<RetroPromotionResult> {
  const existingPr = str(input.pr);
  const branch = reportedRetroBranch(input);
  // Only a FILED result can be pending a PR; a reported PR is authoritative and kept as-is.
  if (str(input.status) !== "filed" || existingPr) {
    return { pr: existingPr, retroBranch: branch, retroPromotion: "passthrough" };
  }
  const repo = str(input.repo);
  if (!repo || !branch) return { pr: null, retroBranch: branch, retroPromotion: "pending" };

  const prs = await io.listPrsForHead(repo, branch, token);
  // Adopt an OPEN promotion PR, else a MERGED one: on a redelivery after the PR merged (and its head
  // was auto-deleted) the branch lookup below would return null and lose the real PR. A merely
  // CLOSED (unmerged) PR is not adopted — it was rejected, so a fresh PR may be opened.
  const list = prs ?? [];
  const adopt =
    list.find((p) => p.state.toUpperCase() === "OPEN") ??
    list.find((p) => p.merged === true || p.state.toUpperCase() === "MERGED");
  if (adopt) return { pr: prKey(repo, adopt.number), retroBranch: branch, retroPromotion: "adopted" };

  if (!(await io.branchHead(repo, branch, token))) return { pr: null, retroBranch: branch, retroPromotion: "pending" };
  const base = await io.defaultBranch(repo, token);
  if (!base) return { pr: null, retroBranch: branch, retroPromotion: "pending" };
  const cmp = await io.compare(repo, base, branch, token);
  if (!cmp || cmp.aheadBy <= 0) return { pr: null, retroBranch: branch, retroPromotion: "pending" };

  const summary = str(input.summary);
  const body = [
    summary ?? "Epic retrospective: promote recurring lessons.",
    "",
    str(input.issueUrl) ? `Refs ${str(input.issueUrl)}` : "",
    str(input.planKey) ? `Retro for epic ${str(input.planKey)}.` : "",
    "",
    "_Opened by the retro process after the supervisor pushed the agent's promotion branch (issue #1199). Human-reviewed — do not auto-merge._",
  ].filter((l, i, a) => l !== "" || (i > 0 && a[i - 1] !== "")).join("\n");
  const created = await io.createPr(repo, branch, base, retroPrTitle(summary), body, token);
  if (!created) return { pr: null, retroBranch: branch, retroPromotion: "pending" };
  return { pr: prKey(repo, created.number), retroBranch: branch, retroPromotion: "opened" };
}
