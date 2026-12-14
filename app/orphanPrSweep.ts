// Orphan-PR sweep (issue #1221). A loop can end believing a PR reached a terminal state that GitHub
// does not confirm (nanobpm/nano-workforce#1137: merge-loop recorded `merged`, the PR stayed OPEN),
// after which nothing owns the PR. Verify-before-terminal closes the known instance of that class;
// this sweep is the SURFACE guard for the whole class: periodically list the open PRs in every repo
// nwf manages, keep those carrying an nwf marker that have no live loop, and raise ONE human
// escalation listing them (deduped on the orphan set, so an unchanged set is not re-raised).
//
// It escalates rather than auto-adopting: an orphan set can hold months-old PRs (28 on 2026-12-14),
// and silently fanning a convergence agent onto each is a decision for a human, who can resubmit the
// ones worth keeping through the normal convergence door.
import type { EngineClient } from "@nanobpm/urban";
import { listOpenPrs, type OpenPrSummary } from "./github.ts";
import { isoDurationToMs } from "./reviewWait.ts";

/** The shared human-escalation cell (resources/processes/human-escalation.bpmn) the sweep raises. */
export const ORPHAN_SWEEP_ESCALATION_PROCESS_ID = "human-escalation";
/** How often the sweep runs at most (it lists every managed repo's open PRs). */
export const ORPHAN_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** `converged` is terminal yet NOT an orphan: a converge-only PR parks open for a human by design. */
const NOT_ORPHAN_TERMINALS = new Set(["converged"]);
const ORPHAN_TERMINALS = new Set(["merged", "abandoned"]);

/** Pure: does an open PR carry an nwf marker (agent comment marker, issue-link marker, or an
 * implement-cell `feat/issue-*` branch)? The canonical `nwf:pr-linked` marker lives on the claimed
 * ISSUE's comment thread, not the PR body — those PRs are matched via the writer's own durable record
 * (`linkedPrKeys`, from `feature_runs.pr_link_*`) in `classifyOrphans`. */
export function hasNwfMarker(pr: Pick<OpenPrSummary, "headRef" | "body">): boolean {
  return (
    pr.headRef.startsWith("feat/issue-") ||
    pr.body.includes("<!-- nano-agent -->") ||
    pr.body.includes("nwf:pr-linked")
  );
}

export interface TrackedRow {
  pr_key: string;
  derived_status: string;
  repo?: string;
}

export interface OrphanPr {
  prKey: string;
  url: string;
  createdAt: string;
  /** Why it is unowned: no tracked row at all, or the row's terminal status GitHub contradicts. */
  reason: string;
}

/** Pure: the orphans among `repo`'s open PRs given the tracked rows. An open, nwf-marked PR is an
 * orphan when it has no tracked row, or its row is terminal `merged`/`abandoned` (a loop recorded a
 * terminal outcome yet the PR is still OPEN). A live (non-terminal) or `converged` row owns it. */
export function classifyOrphans(
  repo: string,
  open: readonly OpenPrSummary[],
  rows: readonly TrackedRow[],
  linkedPrKeys: ReadonlySet<string> = new Set(),
): OrphanPr[] {
  const byKey = new Map(rows.map((r) => [r.pr_key, r.derived_status]));
  const out: OrphanPr[] = [];
  for (const pr of open) {
    const prKey = `${repo}#${pr.number}`;
    if (!hasNwfMarker(pr) && !linkedPrKeys.has(prKey)) continue;
    const status = byKey.get(prKey);
    if (status !== undefined && NOT_ORPHAN_TERMINALS.has(status)) continue;
    if (status !== undefined && !ORPHAN_TERMINALS.has(status)) continue;
    out.push({
      prKey,
      url: pr.url,
      createdAt: pr.createdAt,
      reason: status === undefined ? "no loop ever tracked it" : `its loop recorded "${status}" but it is still OPEN`,
    });
  }
  return out;
}

/** Pure: the single escalation question listing every orphan (full URLs — operators click them). */
export function orphanQuestion(orphans: readonly OrphanPr[]): string {
  const lines = orphans.map((o) => `- ${o.url} (${o.prKey}, opened ${o.createdAt || "?"}): ${o.reason}`);
  return (
    `${orphans.length} open nwf pull request(s) have no live loop (orphan-PR sweep, issue #1221). ` +
    "For each, resubmit it to a convergence loop, merge it, or close it on GitHub; then answer this task.\n" +
    lines.join("\n")
  );
}

/** Durable escalation record (PR #1224 review): the dedupe fingerprint must survive restarts, and the
 * escalation question must be readable by the Tasks inbox enrichment (`pollUserTasks` reads
 * `feature_escalations` keyed on the subject, which for this untracked instance falls back to its own
 * `processInstanceKey`). */
export interface OrphanSweepStore {
  /** Whether an escalation was already raised for this exact orphan-set fingerprint. */
  hasFingerprint(fingerprint: string): Promise<boolean>;
  /** Persist the raised escalation: its fingerprint (dedupe) and its question keyed on the instance. */
  record(fingerprint: string, processInstanceKey: string, question: string): Promise<void>;
}

/** The `feature_escalations.feature_key` under which orphan-set fingerprints are recorded (as `job_key`). */
export const ORPHAN_SWEEP_LEDGER_KEY = "orphan-pr-sweep";

/** The dedupe ledger key for one orphan set in one SLA window. The shared `human-escalation.bpmn`
 * ends its instance on an interrupting SLA timer, so a permanent fingerprint would suppress an
 * unchanged, still-unresolved orphan set forever once its only task timed out. Bucketing by the SLA
 * window re-arms it: `pollOrphanPrSweep` skips when the current OR previous window already holds the
 * fingerprint, so a re-raise happens at least one full SLA after the last raise (the old task has
 * timed out) and at most once per window (no duplicate live tasks). */
export function orphanWindowKeys(fingerprint: string, nowMs: number, slaMs: number): { current: string; previous: string } {
  const bucket = Math.floor(nowMs / Math.max(1, slaMs));
  return { current: `${fingerprint}@${bucket}`, previous: `${fingerprint}@${bucket - 1}` };
}

/** The canonical store over the append-only `feature_escalations` log (migration 048). */
export function featureEscalationsOrphanStore(table: {
  findOne(where: Record<string, unknown>): Promise<unknown>;
  insert(row: Record<string, unknown>): Promise<unknown>;
}): OrphanSweepStore {
  return {
    hasFingerprint: async (fp) => Boolean(await table.findOne({ feature_key: ORPHAN_SWEEP_LEDGER_KEY, job_key: fp })),
    record: async (fp, instanceKey, question) => {
      const created_at = new Date().toISOString();
      // The question row the inbox enrichment reads for this escalation instance.
      await table.insert({ feature_key: instanceKey, question, created_at, job_key: null });
      // The durable dedupe ledger row (UNIQUE(feature_key, job_key) guards it).
      await table.insert({ feature_key: ORPHAN_SWEEP_LEDGER_KEY, question: instanceKey, created_at, job_key: fp });
    },
  };
}

export interface OrphanSweepDeps {
  listOpen?: (repo: string, token: string) => Promise<OpenPrSummary[] | null>;
  /** PR keys the issue-link writer recorded (`feature_runs.pr_link_*`): nwf-linked PRs whose marker
   * lives on the issue thread rather than the PR body. */
  readLinkedPrKeys?: () => Promise<string[]>;
  now?: () => number;
}

let lastSweepAt = 0;

/** Test hook: reset the module throttle state. */
export function resetOrphanSweepState(): void {
  lastSweepAt = 0;
}

/** One throttled orphan-PR sweep pass. Returns the orphans found (or `null` when throttled, or when
 * any repo was unreadable). Raises at most one escalation per distinct orphan set, deduped durably via
 * `store`. Fail-closed on partial reads: if ANY repo read fails, nothing is escalated or recorded, so
 * a transient failure never produces a partial-set escalation. */
export async function pollOrphanPrSweep(
  readRows: () => Promise<TrackedRow[]>,
  engine: Pick<EngineClient, "createInstance">,
  store: OrphanSweepStore,
  token: string,
  escalationSlaTimeout: string,
  deps: OrphanSweepDeps = {},
): Promise<OrphanPr[] | null> {
  const now = (deps.now ?? Date.now)();
  if (lastSweepAt !== 0 && now - lastSweepAt < ORPHAN_SWEEP_INTERVAL_MS) return null;
  lastSweepAt = now;
  const listOpen = deps.listOpen ?? ((repo: string, tok: string) => listOpenPrs(repo, tok));
  const rows = await readRows();
  const linked = new Set(deps.readLinkedPrKeys ? await deps.readLinkedPrKeys() : []);
  const repos = [
    ...new Set(
      [...rows.map((r) => r.repo || r.pr_key.split("#")[0]), ...[...linked].map((k) => k.split("#")[0])].filter((r) =>
        r.includes("/"),
      ),
    ),
  ].sort();
  const orphans: OrphanPr[] = [];
  let incomplete = false;
  for (const repo of repos) {
    try {
      const open = await listOpen(repo, token);
      if (open === null) incomplete = true;
      else orphans.push(...classifyOrphans(repo, open, rows, linked));
    } catch (err) {
      incomplete = true;
      console.error(`[poller] orphan-PR sweep ${repo}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (incomplete) return null;
  if (orphans.length === 0) return orphans;
  const fingerprint = orphans.map((o) => o.prKey).sort().join(",");
  const keys = orphanWindowKeys(fingerprint, now, isoDurationToMs(escalationSlaTimeout, "PT24H"));
  if ((await store.hasFingerprint(keys.current)) || (await store.hasFingerprint(keys.previous))) return orphans;
  const question = orphanQuestion(orphans);
  const created = await engine.createInstance({
    processDefinitionId: ORPHAN_SWEEP_ESCALATION_PROCESS_ID,
    // The form outputs are seeded blank, matching the implement-cell callActivity (#915).
    variables: { question, escalationAssignee: null, escalationSlaTimeout, resolution: null, answer: null },
  });
  await store.record(keys.current, String(created.processInstanceKey), question);
  return orphans;
}
