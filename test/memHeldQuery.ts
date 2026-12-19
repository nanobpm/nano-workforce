// In-memory emulation of the two read statements `heldQueueWithdrawalCandidates` (app/service.ts)
// issues through `data.open().query`, for the record-store test doubles that back `pollMerges`.
// Mirrors the SQL semantics exactly (held, unmerged, ever-queued, live-or-recent; then a batched
// ledger read by key) so a test double can't silently widen or narrow the bounded scan.
// biome-ignore lint/suspicious/noExplicitAny: test double over untyped in-memory rows
type Row = any;

const TERMINAL = new Set(["converged", "abandoned"]);

export function memHeldQuery(stores: Record<string, Row[]>, sql: string, params: unknown[]): Row[] | null {
  const prs = stores["pull_requests"] ?? [];
  const merges = stores["merges"] ?? [];
  if (/FROM "pull_requests" p WHERE p\."merge_requested" = 0/.test(sql)) {
    const cutoff = String(params[0]);
    return prs
      .filter((p) => p.merge_requested === 0 && p.status !== "merged")
      .filter((p) => !TERMINAL.has(p.status) || String(p.updated_at ?? "") >= cutoff)
      .filter((p) => merges.some((m) => m.pr_key === p.pr_key && (m.outcome === "queued" || m.outcome === "enqueue-posted")))
      .sort((a, b) => String(a.pr_key).localeCompare(String(b.pr_key)));
  }
  if (/FROM "merges" WHERE "pr_key" IN \(/.test(sql)) {
    const keys = new Set(params.map(String));
    return merges.filter((m) => keys.has(String(m.pr_key)));
  }
  // The repo-lock ownership fence (`reacquireParkedPrRunLock` / `parkPrRunSharedHold`, issue #1364
  // review) reads the PR's live stage + owner by key; serve it from the store so the fence sees real rows.
  if (/^SELECT "status", "process_key" FROM "pull_requests" WHERE "pr_key" = \?$/.test(sql.trim())) {
    return prs.filter((p) => p.pr_key === params[0]).map((p) => ({ status: p.status, process_key: p.process_key ?? null }));
  }
  return null;
}
