// In-memory mirror of `transitionWithReadinessWait`'s owner-fenced row UPDATE (app/readinessWait.ts,
// #1593 review) for mock DataLayers that keep `pull_requests` as JS rows. Returns `null` when `sql` is
// not that statement, so a double can fall through to its other handlers.
type Row = Record<string, unknown>;

const RE = /^UPDATE "pull_requests" SET (.+?) WHERE "pr_key" = \? AND \((.+?)\)( AND "status" = \?)?$/s;

export function applyWaitTransition(
  sql: string,
  params: readonly unknown[],
  rowOf: (prKey: string) => Row | undefined,
  write: (prKey: string, patch: Row) => void = (k, patch) => {
    const r = rowOf(k);
    if (r) Object.assign(r, patch);
  },
): { changed: number } | null {
  const m = RE.exec(sql);
  if (!m) return null;
  const cols = [...(m[1] ?? "").matchAll(/"(\w+)" = \?/g)].map((x) => x[1] ?? "");
  const strict = (m[2] ?? "").includes(`"process_key" IS NULL AND ? IS NULL`);
  const prKey = String(params[cols.length]);
  const owner = params[cols.length + 1];
  const status = m[3] ? params[cols.length + 3] : undefined;
  const row = rowOf(prKey);
  if (!row) return { changed: 0 };
  const pk = row.process_key;
  const ownerOk = strict
    ? owner == null
      ? pk == null
      : pk != null && String(pk) === String(owner)
    : owner == null || pk == null || String(pk) === String(owner);
  if (!ownerOk || (m[3] && row.status !== status)) return { changed: 0 };
  const patch: Row = {};
  cols.forEach((c, i) => {
    patch[c] = params[i];
  });
  write(prKey, patch);
  return { changed: 1 };
}
