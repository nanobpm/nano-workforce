// In-memory mirror of `consumeReview`'s compare-and-set (app/service.ts) for mock DataLayers: the row is
// advanced only while it is still the sampled wait (waiting_review, same cursor, same owning run) —
// succeeding (changed: 1) when every expected value matches and failing (changed: 0) otherwise.
export function reviewCasOpen(rows: Record<string, unknown>[]): () => {
  exec: (sql: string, p: unknown[]) => Promise<{ changed: number }>;
  query: (sql: string, p: unknown[]) => Promise<Record<string, unknown>[]>;
} {
  const exec = (sql: string, p: unknown[]) => {
    // The poller's assessment release (issue #1407): `SET status = 'converging'` fenced on the parked
    // status + owning run (the wait-key predicate is not mirrored: these doubles have no readiness_waits).
    if (!sql.includes("last_review_id = ?")) {
      const [at, key, owner] = p;
      const r = rows.find((x) => x.pr_key === key);
      const ok = r !== undefined && r.status === "waiting_review" && (owner === null ? r.process_key == null : r.process_key != null && String(r.process_key) === owner);
      if (ok) Object.assign(r, { status: "converging", updated_at: at });
      return Promise.resolve({ changed: ok ? 1 : 0 });
    }
    const [id, at, key, lastId, owner] = p;
    const r = rows.find((x) => x.pr_key === key);
    const ok =
      r !== undefined &&
      r.status === "waiting_review" &&
      (r.last_review_id ?? 0) === lastId &&
      // SQL: (? IS NULL AND process_key IS NULL) OR CAST(process_key AS TEXT) = ? — a NULL process_key never equals a non-null owner.
      (owner === null ? r.process_key == null : r.process_key != null && String(r.process_key) === owner);
    if (ok) Object.assign(r, { last_review_id: id, status: "converging", updated_at: at });
    return Promise.resolve({ changed: ok ? 1 : 0 });
  };
  // The close-intent reconcile (issue #1782) reads `pr_close_intents`/attempts: these doubles have no
  // close intents, so every such read is empty (no intent = the pre-#1782 path).
  const query = (_sql: string, _p: unknown[]) => Promise.resolve([] as Record<string, unknown>[]);
  return () => ({ exec, query });
}
