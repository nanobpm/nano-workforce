// In-memory emulation of the reopen-marker UPDATEs in app/service.ts (PR #1673 review), shared by the
// test doubles that exercise them: the owner-conditional write, the owner- AND marker-conditional
// release (`releaseReopenMarker`), and the no-recovery-marker fallback. Returns `null` for other SQL.
type Row = { pr_key: string; process_key?: unknown; derived_status?: string; status?: string; fresh_head_run_head?: string | null; close_recovery_marker?: string | null; updated_at?: string };

export function execReopenMarkerSql(rows: Row[], sql: string, params: unknown[]): { changed: number } | null {
  // PR #1770 review: the same-head side-evidence upgrade/reuse (`close_recovery_marker IN (?, ?)`).
  if (/^UPDATE "pull_requests" SET "close_recovery_marker" = \?.* AND "close_recovery_marker" IN \(\?, \?\)$/.test(sql)) {
    const [marker, ts, key, a, b] = params;
    const r = rows.find((x) => x.pr_key === key && x.close_recovery_marker != null && (x.close_recovery_marker === a || x.close_recovery_marker === b));
    if (r) Object.assign(r, { close_recovery_marker: marker, updated_at: ts });
    return { changed: r ? 1 : 0 };
  }
  // Issue #1711: the side-slot (`close_recovery_marker`) evidence write and its conditional release.
  if (/^UPDATE "pull_requests" SET "close_recovery_marker" = \?/.test(sql)) {
    const [marker, ts, key, expected, ...likes] = params;
    const prefixes = likes.map((p) => String(p).replace(/%$/, ""));
    const r = rows.find((x) => {
      if (x.pr_key !== key) return false;
      const side = x.close_recovery_marker ?? null;
      if (likes.length === 0) return side === expected; // release: WHERE close_recovery_marker = ?
      if (side !== null && side !== expected) return false;
      const v = x.fresh_head_run_head ?? null;
      return v === null || !prefixes.some((p) => v.startsWith(p));
    });
    if (r) Object.assign(r, { close_recovery_marker: marker, updated_at: ts });
    return { changed: r ? 1 : 0 };
  }
  // Issue #1711 (PR #1770 review): the owner-agnostic, marker-conditional primary-slot settle.
  if (/^UPDATE "pull_requests" SET "fresh_head_run_head" = \?, "updated_at" = \? WHERE "pr_key" = \? AND "fresh_head_run_head" = \?$/.test(sql)) {
    const [marker, ts, key, expected] = params;
    const r = rows.find((x) => x.pr_key === key && (x.fresh_head_run_head ?? null) === expected);
    if (r) Object.assign(r, { fresh_head_run_head: marker, updated_at: ts });
    return { changed: r ? 1 : 0 };
  }
  if (!/^UPDATE "pull_requests" SET "fresh_head_run_head" = \?, "updated_at" = \? WHERE "pr_key" = \?/.test(sql)) return null;
  const [marker, ts, key, owner, ...rest] = params;
  // The liveness-gated closing write: `AND NOT EXISTS (… tracking … derived_status IN (…))` binds the
  // pr_key then the terminal statuses after the owner.
  const liveGate = /__tracking" t WHERE/.test(sql);
  const terminal = liveGate ? rest.slice(1) : [];
  const expected = liveGate ? [] : rest;
  const match = (x: Row): boolean => {
    if (x.pr_key !== key) return false;
    if (/"fresh_head_run_head" IS NULL OR \(/.test(sql)) {
      const v = x.fresh_head_run_head ?? null;
      // Params after pr_key are the `prefix%` LIKE patterns (owner slot onward).
      const prefixes = [owner, ...rest].map((p) => String(p).replace(/%$/, ""));
      return v === null || !prefixes.some((p) => v.startsWith(p));
    }
    if ((x.process_key ?? null) !== owner) return false;
    if (liveGate && terminal.includes(x.derived_status ?? x.status)) return false;
    return !liveGate && / IN \(/.test(sql) ? expected.includes(x.fresh_head_run_head ?? null) : true;
  };
  const r = rows.find(match);
  if (r) Object.assign(r, { fresh_head_run_head: marker, updated_at: ts });
  return { changed: r ? 1 : 0 };
}
