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
import { listOpenPrs, type OpenPrSummary, sameGithubLogin } from "./github.ts";
import { githubClaimIo } from "./issueClaim.ts";
import { parsePr } from "./prParse.ts";
import { isoDurationToMs } from "./reviewWait.ts";
import { identityOf } from "./unmanagedPrs.ts";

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
  /** Issue #1379: the row's current loop was ended by a COMMITTED operator cancel
   *  (`run_cancellations`) — a deliberate removal, not an accidental loss. */
  operator_cancelled?: boolean;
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
  releasedPrKeys: ReadonlySet<string> = new Set(),
  /** The login nwf runs as (issue #1667). A PR assigned only to OTHER logins is someone else's claim, not
   *  an orphan; `null` (unresolved viewer) applies no assignee filter. */
  self: string | null = null,
): OrphanPr[] {
  // PR identity is case-insensitive (GitHub owner/repo names are): match releases/cancels on identityOf.
  const cancelled = new Set(rows.filter((r) => r.operator_cancelled === true).map((r) => identityOf(r.pr_key)));
  const released = new Set([...releasedPrKeys].map(identityOf));
  const byKey = new Map(rows.map((r) => [r.pr_key, r.derived_status]));
  const out: OrphanPr[] = [];
  for (const pr of open) {
    const prKey = `${repo}#${pr.number}`;
    if (!hasNwfMarker(pr) && !linkedPrKeys.has(prKey)) continue;
    // Issue #1379: a deliberate removal (operator cancel, or a `leave:` answer) is released, not orphaned.
    if (released.has(identityOf(prKey)) || cancelled.has(identityOf(prKey))) continue;
    // Issue #1667: assignment is the cross-instance claim — a PR held only by other logins is theirs.
    if (heldByOthers(pr.assignees ?? [], self)) continue;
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

/** Pure: whether `assignees` is non-empty and excludes `self` (issue #1667). Unknown `self` → false. */
export function heldByOthers(assignees: readonly string[], self: string | null): boolean {
  if (!self || assignees.length === 0) return false;
  return !assignees.some((a) => sameGithubLogin(a, self));
}

/** Pure: the single escalation question listing every orphan (full URLs — operators click them). */
export function orphanQuestion(orphans: readonly OrphanPr[]): string {
  const lines = orphans.map((o) => `- ${o.url} (${o.prKey}, opened ${o.createdAt || "?"}): ${o.reason}`);
  return (
    `${orphans.length} open nwf pull request(s) have no live loop (orphan-PR sweep, issue #1221). ` +
    "For each, resubmit it to a convergence loop, merge it, or close it on GitHub; then answer this task. " +
    "To leave a PR outside nwf on purpose (another tool or person owns it), answer one `leave: <prKey>` " +
    "line per PR — it is then not re-raised until `nwf converge` re-enters it.\n" +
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

/** Pure (issue #1379): the PR keys an orphan-escalation answer releases — one `leave: <prKey>` (or
 * `leave: <PR URL>`) per line; several keys on a line may be comma/space separated. */
export function parseLeaveAnswer(answer: string): string[] {
  const out = new Set<string>();
  for (const line of answer.split(/\r?\n/)) {
    const m = /^\s*leave\s*:\s*(.+)$/i.exec(line);
    if (!m) continue;
    // The ONE PR grammar (parsePr): normalises www./URL suffixes and leading zeros to a canonical prKey.
    for (const tok of m[1].split(/[\s,]+/)) {
      const parsed = parsePr(tok);
      if (parsed) out.add(parsed.prKey);
    }
  }
  return [...out];
}

/** One completed answer on an orphan escalation instance (from the `task_completions` ledger). */
export interface OrphanAnswer {
  completionId: string;
  actor: string;
  answer: string;
  at: string;
}

/** Durable released marks (issue #1379, migration 177 `pr_releases`). */
export interface PrReleaseStore {
  /** Completed answers on orphan-sweep escalation instances (re-reading one is idempotent). */
  readOrphanAnswers(): Promise<OrphanAnswer[]>;
  /** Record a release; a no-op when this (prKey, source) was already recorded — even if since cleared. */
  release(prKey: string, source: string, actor: string, reason: string, at: string): Promise<void>;
  /** PR keys with an uncleared release. */
  releasedPrKeys(): Promise<string[]>;
}

/** Minimal SQL surface (`data.open()`) the release store needs. */
export interface ReleaseQuerier {
  query<T extends object = object>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string, params?: unknown[]): Promise<unknown>;
}

/** The canonical release store over `pr_releases` + `task_completions` + the orphan ledger. */
export function sqlPrReleaseStore(q: ReleaseQuerier): PrReleaseStore {
  return {
    readOrphanAnswers: async () =>
      (
        await q.query<{ id: unknown; actor_id: unknown; variables_json: unknown; created_at: unknown }>(
          `SELECT c.id, c.actor_id, c.variables_json, c.created_at FROM task_completions c
           WHERE c.reverted = 0 AND c.process_instance_key IN
             (SELECT question FROM feature_escalations WHERE feature_key = ?)`,
          [ORPHAN_SWEEP_LEDGER_KEY],
        )
      ).map((r) => {
        let answer = "";
        try {
          const v: unknown = JSON.parse(String(r.variables_json ?? "{}"));
          const a = v && typeof v === "object" ? Reflect.get(v, "answer") : undefined;
          answer = typeof a === "string" ? a : "";
        } catch {
          answer = "";
        }
        return { completionId: String(r.id), actor: String(r.actor_id ?? "operator"), answer, at: String(r.created_at ?? "") };
      }),
    release: async (rawKey, source, actor, reason, at) => {
      // Stored in canonical identity form so matching and clearing agree on case variants.
      const prKey = identityOf(rawKey);
      // A convergence cutoff (written by clearPrRelease) at or after this answer means the operator
      // re-entered the PR AFTER leaving it: an older, not-yet-ingested answer must never release it.
      await q.exec(
        `INSERT OR IGNORE INTO pr_releases (pr_key, source, released_by, reason, released_at)
         SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS
           (SELECT 1 FROM pr_releases WHERE lower(pr_key) = ? AND cleared_at IS NOT NULL AND cleared_at >= ?)`,
        [prKey, source, actor, reason, at, prKey, at],
      );
    },
    releasedPrKeys: async () =>
      (
        // A release whose source completion was since reverted (revertAgentCompletion) is no longer
        // effective; the audit row is kept, it just stops hiding the PR.
        await q.query<{ pr_key: unknown }>(
          // Fail closed: a completion-backed release needs an EXISTING, non-reverted source — a
          // provisional completion rolled back (deleted) after ingestion must not keep hiding the PR.
          `SELECT DISTINCT r.pr_key FROM pr_releases r WHERE r.cleared_at IS NULL AND
             (r.source NOT LIKE 'task_completion:%' OR EXISTS
               (SELECT 1 FROM task_completions c WHERE c.reverted = 0 AND r.source = 'task_completion:' || c.id))`,
        )
      ).map((r) => identityOf(String(r.pr_key))),
  };
}

/** Clear every release mark on a PR — `nwf converge` re-enters it through the normal door (#1379). */
export async function clearPrRelease(q: ReleaseQuerier, rawKey: string, at = new Date().toISOString()): Promise<void> {
  const prKey = identityOf(rawKey);
  // Durable convergence cutoff FIRST: from here on release() refuses any `leave:` answer given at or
  // before `at` (one answered BEFORE this re-entry but not yet ingested — the sweep runs every few
  // hours). Then clear only releases at or before the cutoff, so an ingestion racing between the two
  // statements can never leave an older release active, and newer answers stay effective.
  await q.exec(
    `INSERT OR IGNORE INTO pr_releases (pr_key, source, released_by, reason, released_at, cleared_at) VALUES (?, ?, 'nwf', 'converge cutoff', ?, ?)`,
    [prKey, `converge:${at}`, at, at],
  );
  await q.exec(`UPDATE pr_releases SET cleared_at = ? WHERE lower(pr_key) = ? AND cleared_at IS NULL AND released_at <= ?`, [at, prKey, at]);
}

/** Pure (#1379): whether a `submitPr` outcome re-enters the PR into nwf (clearing releases) — an
 * actual enrollment, or any deliberate public submission; never an internal hand-off that no-ops. */
export function shouldClearReleaseOnSubmit(handoffFrom: string | null, result: object): boolean {
  if (handoffFrom == null) return true;
  return !("alreadyRunning" in result && result.alreadyRunning === true);
}

/** Fold every `leave:` answer into durable release marks; returns the uncleared released set. */
export async function ingestLeaveAnswers(store: PrReleaseStore): Promise<Set<string>> {
  for (const a of await store.readOrphanAnswers()) {
    for (const prKey of parseLeaveAnswer(a.answer)) {
      await store.release(prKey, `task_completion:${a.completionId}`, a.actor, "orphan-sweep leave answer", a.at || new Date().toISOString());
    }
  }
  return new Set(await store.releasedPrKeys());
}

export interface OrphanSweepDeps {
  /** Issue #1379: durable released marks; released PRs are never orphans. */
  releases?: PrReleaseStore;
  listOpen?: (repo: string, token: string) => Promise<OpenPrSummary[] | null>;
  /** PR keys the issue-link writer recorded (`feature_runs.pr_link_*`): nwf-linked PRs whose marker
   * lives on the issue thread rather than the PR body. */
  readLinkedPrKeys?: () => Promise<string[]>;
  /** The login nwf runs as (issue #1667); defaults to the claim IO's cached viewer resolver. */
  viewerLogin?: () => Promise<string | null>;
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
  const released = deps.releases ? await ingestLeaveAnswers(deps.releases) : new Set<string>();
  const repos = [
    ...new Set(
      [...rows.map((r) => r.repo || r.pr_key.split("#")[0]), ...[...linked].map((k) => k.split("#")[0])].filter((r) =>
        r.includes("/"),
      ),
    ),
  ].sort();
  // Resolved lazily: only a repo with an assigned open PR needs to know who "us" is.
  let self: string | null | undefined;
  const viewer = async () => {
    if (self === undefined) self = await (deps.viewerLogin ?? (() => githubClaimIo(token).viewerLogin()))();
    return self;
  };
  const orphans: OrphanPr[] = [];
  let incomplete = false;
  for (const repo of repos) {
    try {
      const open = await listOpen(repo, token);
      if (open === null) {
        incomplete = true;
        continue;
      }
      const assigned = open.some((p) => (p.assignees ?? []).length > 0);
      const me = assigned ? await viewer() : null;
      // Fail closed (PR #1778 review): without the viewer login the "assigned only to others" skip
      // cannot be applied, so a foreign-assigned PR would be escalated as an orphan. Retry next pass.
      if (assigned && !me) {
        incomplete = true;
        continue;
      }
      orphans.push(...classifyOrphans(repo, open, rows, linked, released, me));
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
