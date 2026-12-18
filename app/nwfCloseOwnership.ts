// Issue #1257 / PR #1307 review: the ONE rule for whether nwf's close ownership (`nwf_closed_at`) is
// still live. Ownership lasts only while the owning run is live: once the run reaches a terminal edge
// the marker is stale, so recovery must not reopen the PR and overlap edges must not keep blocking on it.

const TERMINAL_RUN_STATUSES: readonly string[] = ["abandoned", "merged", "cancelled", "canceled", "failed"];

/** Whether a PR's owning run is at a terminal edge. `converged` is NOT terminal here: the merge loop
 * runs on a converged PR. */
export function isNwfRecoveryRunTerminal(status: string | null | undefined, derived: string | null | undefined): boolean {
  return TERMINAL_RUN_STATUSES.includes(status ?? "") || TERMINAL_RUN_STATUSES.includes(derived ?? "");
}

/** Whether nwf still owns a CLOSED state for this row: the marker is set AND its run is still live. */
export function holdsNwfCloseOwnership(row: {
  nwf_closed_at?: string | null;
  status?: string | null;
  derived_status?: string | null;
}): boolean {
  if (row.nwf_closed_at == null || row.nwf_closed_at === "") return false;
  return !isNwfRecoveryRunTerminal(row.status, row.derived_status);
}
