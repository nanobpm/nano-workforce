// In-memory emulation of the conditional `fresh_head_run_head` UPDATEs (the owned draft-toggle
// intent, its value-conditional replacement, and the toggle-preserving `recordNudgedHead` write) for test doubles that exercise them.
// Returns `null` for other SQL. The close+reopen intent (issue #1782) is tested on real SQLite instead.
type Row = { pr_key: string; process_key?: unknown; derived_status?: string; status?: string; merge_requested?: unknown; fresh_head_run_head?: string | null; updated_at?: string };

export function execReopenMarkerSql(rows: Row[], sql: string, params: unknown[]): { changed: number } | null {
  if (!/^UPDATE "pull_requests" SET "fresh_head_run_head" = \?, "updated_at" = \? WHERE "pr_key" = \?/.test(sql)) return null;
  const [marker, ts, key, owner, ...rest] = params;
  // The liveness-gated closing write: `AND NOT EXISTS (… tracking … derived_status IN (…))` binds the
  // pr_key then the terminal statuses after the owner.
  const liveGate = /__tracking" t WHERE/.test(sql);
  const terminal = liveGate ? rest.slice(1) : [];
  const expected = liveGate ? [] : rest;
  const match = (x: Row): boolean => {
    if (x.pr_key !== key) return false;
    // The completed toggle nudge's unconditional record (`recordCompletedToggleNudge`).
    if (/WHERE "pr_key" = \?$/.test(sql)) return true;
    // `replaceMarker`: conditional on the value it replaces, not on the owner.
    if (/AND "fresh_head_run_head" IS \?$/.test(sql)) return (x.fresh_head_run_head ?? null) === owner;
    if (/"fresh_head_run_head" IS NULL OR \(/.test(sql)) {
      const v = x.fresh_head_run_head ?? null;
      // Params after pr_key are the `prefix%` LIKE patterns (owner slot onward).
      const prefixes = [owner, ...rest].map((p) => String(p).replace(/%$/, ""));
      return v === null || !prefixes.some((p) => v.startsWith(p));
    }
    if ((x.process_key ?? null) !== owner) return false;
    // `recordOwnedMarker`: a live row that still wants the merge.
    if (/"status" = 'waiting_merge'/.test(sql)) return x.status === "waiting_merge" && x.merge_requested !== 0;
    if (liveGate && terminal.includes(x.derived_status ?? x.status)) return false;
    return !liveGate && / IN \(/.test(sql) ? expected.includes(x.fresh_head_run_head ?? null) : true;
  };
  const r = rows.find(match);
  if (r) Object.assign(r, { fresh_head_run_head: marker, updated_at: ts });
  return { changed: r ? 1 : 0 };
}
