// Release gate over open `deferred-from-review` follow-ups (issue #1359).
//
// Before a release of a repo, `startReleaseGate` starts resources/processes/release-gate.bpmn:
//   1. `release.deferred-collect` lists the repo's open deferred follow-ups, refreshes the Deferred
//      read model, and keeps those whose source PR merged since the last release (app/deferredFollowUp.ts).
//   2. None, or mode `notes` → the gate clears; in `notes` mode the run carries a "Known limitations"
//      section for the release notes.
//   3. Mode `approval` (the default) with items → a `release-approval` human task lists them; the
//      operator triages each (fixed / waived with a reason / carried forward) and approves or blocks.
//   4. `release.deferred-record` records the outcome on the `release_gates` row.
import { randomUUID } from "node:crypto";
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { withKeyLock } from "./autoAccept.ts";
import {
  defaultDeferredGithub,
  deferredRevision,
  knownLimitationsSection,
  parseDeferredSource,
  type ReleaseGateGithub,
  type ReleaseGateMode,
  releaseGateItems,
  releaseGateListing,
  releaseGateMode,
  type SourceMerge,
  syncDeferredFollowUps,
} from "./deferredFollowUp.ts";
import { derivedTrackingTable } from "./instanceTracking.ts";

import { RELEASE_APPROVAL_ELEMENT, RELEASE_GATE_PROCESS_ID } from "./releaseGateIds.ts";

export { RELEASE_APPROVAL_ELEMENT, RELEASE_GATE_PROCESS_ID };

export interface ReleaseGateRow {
  gate_key: string;
  repo: string;
  mode: string;
  last_release_tag: string | null;
  status: string;
  process_key: string | null;
  item_count: number | null;
  listing: string | null;
  known_limitations: string | null;
  decision: string | null;
  triage: string | null;
  created_at: string;
  updated_at: string;
}

export const releaseGates = (data: DataLayer) => data.table<ReleaseGateRow>("release_gates", "gate_key");

/** A `release_gates` row seen through its ADR-0065 tracking VIEW: `derived_status` folds an
 *  out-of-band cancel/terminate (→ `abandoned`) over the worker-owned transient. */
export type TrackedReleaseGateRow = ReleaseGateRow & { derived_status: string };
/** Read-only accessor over the derived tracking VIEW. Classifying readers (e.g. "which gates still hold
 *  an approval task?") MUST read `derived_status`, so a cancelled gate is never seen as active. Writes
 *  stay on {@link releaseGates}. */
export const releaseGatesTracking = (data: DataLayer) => derivedTrackingTable<TrackedReleaseGateRow>(data, "release_gates", "gate_key");

export class ReleaseGateInputError extends Error {}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** `owner/repo` with no `.`/`..` segment: a dot segment survives the charset check but URL
 *  normalisation collapses `repos/./../issues` to `/issues` (the caller's account-wide issues). */
export function isValidReleaseGateRepo(repo: string): boolean {
  return REPO_RE.test(repo) && repo.split("/").every((seg) => seg !== "." && seg !== "..");
}

/** Start one release-gate run for `repo`. `mode` overrides the per-repo `NANO_RELEASE_GATE_MODES`. */
export async function startReleaseGate(
  deps: { data: DataLayer; engine: EngineClient },
  repoRaw: string,
  opts: { mode?: string } = {},
): Promise<{ gateKey: string; processInstanceKey: string; mode: ReleaseGateMode }> {
  const repo = repoRaw.trim();
  if (!isValidReleaseGateRepo(repo)) throw new ReleaseGateInputError("repo must be owner/repo");
  if (opts.mode !== undefined && opts.mode !== "approval" && opts.mode !== "notes") {
    throw new ReleaseGateInputError("mode must be approval or notes");
  }
  const mode: ReleaseGateMode = opts.mode === "approval" || opts.mode === "notes" ? opts.mode : releaseGateMode(repo);
  const gateKey = `${repo}@${randomUUID()}`;
  const at = new Date().toISOString();
  await releaseGates(deps.data).insert({
    gate_key: gateKey,
    repo,
    mode,
    last_release_tag: null,
    status: "collecting",
    process_key: null,
    item_count: null,
    listing: null,
    known_limitations: null,
    decision: null,
    triage: null,
    created_at: at,
    updated_at: at,
  });
  let processInstanceKey: string;
  try {
    const created = await deps.engine.createInstance({ processDefinitionId: RELEASE_GATE_PROCESS_ID, variables: { gateKey, repo, releaseMode: mode } });
    processInstanceKey = String(created.processInstanceKey);
  } catch (err) {
    await releaseGates(deps.data).update(gateKey, { status: "failed", updated_at: new Date().toISOString() });
    throw err;
  }
  await releaseGates(deps.data).update(gateKey, { process_key: processInstanceKey, updated_at: new Date().toISOString() });
  return { gateKey, processInstanceKey, mode };
}

/** The collect step: list, refresh the read model, compute the gate items. */
export async function collectReleaseGate(
  deps: { data: DataLayer; github: ReleaseGateGithub },
  gate: { gateKey: string; repo: string; mode: ReleaseGateMode },
): Promise<{ deferredCount: number; deferredListing: string; knownLimitations: string; lastReleaseTag: string | null }> {
  // Serialize each repo's whole list-and-sync (review on #1380): two overlapping refreshes could
  // otherwise apply an older snapshot after a newer one started, leaving stale open rows. The write
  // revision is taken BEFORE the read: a follow-up recorded while the list is in flight stays open,
  // and a preceding sync's writes (even in the same millisecond) are still refreshed.
  const open = await withKeyLock(`deferred-sync:${gate.repo.trim().toLowerCase()}`, async () => {
    const asOfRev = deferredRevision(deps.data.source().db);
    const listed = await deps.github.listOpenDeferred(gate.repo);
    syncDeferredFollowUps(deps.data.source().db, gate.repo, listed, asOfRev);
    return listed;
  });
  const release = await deps.github.latestRelease(gate.repo);
  const merged = new Map<string, SourceMerge | null>();
  for (const issue of open) {
    const src = parseDeferredSource(issue.body);
    if (!src) continue;
    const key = `${src.repo}#${src.number}`;
    if (merged.has(key)) continue;
    const pr = await deps.github.prMerge(src.repo, src.number);
    // Inclusion is decided against the last release TAG's commit (in the source PR's repo), never a
    // publication date — a late-published release must not hide a merge its tag does not contain.
    // A source PR in another repo is not part of this repo's tag, so it counts as unreleased.
    const inLastRelease =
      pr !== null && release !== null && src.repo.toLowerCase() === gate.repo.toLowerCase()
        ? await deps.github.tagContains(gate.repo, release.tag, pr.mergeCommitSha)
        : false;
    merged.set(key, pr ? { mergedAt: pr.mergedAt, inLastRelease } : null);
  }
  const items = releaseGateItems(open, (s) => merged.get(`${s.repo}#${s.number}`) ?? null);
  const deferredListing = releaseGateListing(items);
  const knownLimitations = knownLimitationsSection(items);
  const status = items.length === 0 ? "clear" : gate.mode === "notes" ? "noted" : "awaiting_approval";
  await releaseGates(deps.data).update(gate.gateKey, {
    status,
    last_release_tag: release?.tag ?? null,
    item_count: items.length,
    listing: deferredListing,
    known_limitations: knownLimitations,
    updated_at: new Date().toISOString(),
  });
  return { deferredCount: items.length, deferredListing, knownLimitations, lastReleaseTag: release?.tag ?? null };
}

let githubFactory: (token: string) => ReleaseGateGithub = defaultDeferredGithub;

/** Swap the GitHub transport (tests). Returns a restore function. */
export function setReleaseGateGithubFactory(f: (token: string) => ReleaseGateGithub): () => void {
  const prev = githubFactory;
  githubFactory = f;
  return () => {
    githubFactory = prev;
  };
}

export function currentReleaseGateGithub(): ReleaseGateGithub {
  return githubFactory(process.env.GITHUB_TOKEN ?? "");
}

/** Pure: the release-approval task's Decision context. */
export function releaseApprovalQuestion(row: Pick<ReleaseGateRow, "repo" | "last_release_tag" | "item_count" | "listing">): string {
  const since = row.last_release_tag ? `since ${row.last_release_tag}` : "(no previous release)";
  return (
    `Release of ${row.repo}: ${row.item_count ?? 0} open deferred-from-review follow-up(s) whose source PR merged ${since}. ` +
    `Triage each as fixed, waived (with a reason) or carried forward, then approve or block the release.\n\n${row.listing ?? ""}`
  );
}

/** Pure: the issue numbers a gate listing names (one `#N …` line per item, see releaseGateListing). */
export function releaseGateIssueNumbers(listing: string | null | undefined): number[] {
  const out: number[] = [];
  for (const line of (listing ?? "").split("\n")) {
    // A bare `#N` issue-list line (no `owner/repo`), not a PR ref — `[#]` keeps it out of the parsePr grammar guard.
    const m = /^[#](\d+)\s/.exec(line);
    if (m && !out.includes(Number(m[1]))) out.push(Number(m[1]));
  }
  return out;
}

const TRIAGE_LINE = /^[#](\d+)\s*[:\-—]?\s*(fixed|waived|carried forward)\b\s*[:\-—]?\s*(.*)$/i;

/** Pure: validate the release-approval completion. Fails closed: a missing/unknown decision, a
 *  blank triage, a triage that misses any collected issue, an unknown issue/verdict, or a waiver
 *  without a reason is never inferred as approval (the record step only follows the human task, so
 *  incomplete variables — e.g. a direct engine completion — must raise an incident instead).
 *  Triage grammar: one line per issue — `#N fixed`, `#N waived <reason>`, `#N carried forward`. */
export function validateReleaseDecision(
  decision: string | null | undefined,
  triage: string | null | undefined,
  issueNumbers: readonly number[] = [],
): { decision: "approve" | "block"; triage: string } {
  const d = (decision ?? "").trim();
  if (d !== "approve" && d !== "block") {
    throw new ReleaseGateInputError(`release decision must be approve or block (got ${JSON.stringify(decision ?? null)})`);
  }
  const t = (triage ?? "").trim();
  if (t === "") throw new ReleaseGateInputError("release triage is required: triage each item as fixed, waived (with a reason) or carried forward");
  const seen = new Set<number>();
  for (const raw of t.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const m = TRIAGE_LINE.exec(line);
    if (!m) throw new ReleaseGateInputError(`unrecognised triage line ${JSON.stringify(line)}: use "#N fixed", "#N waived <reason>" or "#N carried forward"`);
    const n = Number(m[1]);
    if (!issueNumbers.includes(n)) throw new ReleaseGateInputError(`triage names #${n}, which is not in this release gate`);
    if (seen.has(n)) throw new ReleaseGateInputError(`#${n} is triaged more than once`);
    if (m[2].toLowerCase() === "waived" && m[3].trim() === "") throw new ReleaseGateInputError(`#${n} is waived without a reason`);
    seen.add(n);
  }
  const missing = issueNumbers.filter((n) => !seen.has(n));
  if (missing.length > 0) throw new ReleaseGateInputError(`untriaged item(s): ${missing.map((n) => `#${n}`).join(", ")}`);
  return { decision: d, triage: t };
}

/** Pre-completion guard (issue #1359 review): validate a release-approval form submission against
 *  the gate's collected issues BEFORE the human task completes, so an incomplete triage is returned
 *  to the operator as an input error with the task still open — never closed and then wedged on the
 *  record step's (retained) worker-side validation. Returns the rejection reason, or null when valid.
 *  Fails closed: no gate row for the instance is itself a rejection. */
export async function releaseApprovalRejection(
  data: DataLayer,
  processInstanceKey: string,
  variables: Record<string, unknown>,
): Promise<string | null> {
  const [row] = await releaseGates(data).find({ process_key: processInstanceKey });
  if (!row) return `no release gate is recorded for process instance ${processInstanceKey}`;
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  try {
    validateReleaseDecision(str(variables.releaseDecision), str(variables.releaseTriage), releaseGateIssueNumbers(row.listing));
    return null;
  } catch (e) {
    if (e instanceof ReleaseGateInputError) return e.message;
    throw e;
  }
}

/** The record step: stamp the validated human decision and triage on the gate row. */
export async function recordReleaseGateDecision(
  data: DataLayer,
  gate: { gateKey: string; decision: string | null; triage: string | null },
): Promise<string> {
  const row = await releaseGates(data).get(gate.gateKey);
  const { decision, triage } = validateReleaseDecision(gate.decision, gate.triage, releaseGateIssueNumbers(row?.listing));
  const status = decision === "block" ? "blocked" : "approved";
  await releaseGates(data).update(gate.gateKey, { status, decision, triage, updated_at: new Date().toISOString() });
  return status;
}
