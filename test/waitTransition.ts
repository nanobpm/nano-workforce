// In-memory mirror of `transitionWithReadinessWait`'s owner-fenced row UPDATE (app/readinessWait.ts,
// #1593 review) for mock DataLayers that keep `pull_requests` as JS rows. Returns `null` when `sql` is
// not that statement, so a double can fall through to its other handlers. `waitOf` reads the PR's armed
// wait key (for the same-job replay arm of the generation fence); omitted ⇒ none armed.
import { newerGeneration } from "../app/readinessWait.ts";

type Row = Record<string, unknown>;

const RE = /^UPDATE "pull_requests" SET (.+?) WHERE "pr_key" = \? AND \((.+?)\)( AND "status" = \?)?( AND \("last_progress_job_key" IS NULL\s+OR length.*)?$/s;

export function applyWaitTransition(
  sql: string,
  params: readonly unknown[],
  rowOf: (prKey: string) => Row | undefined,
  write: (prKey: string, patch: Row) => void = (k, patch) => {
    const r = rowOf(k);
    if (r) Object.assign(r, patch);
  },
  waitOf: (prKey: string) => string | undefined = () => undefined,
): { changed: number } | null {
  const m = RE.exec(sql);
  if (!m) return null;
  const cols = [...(m[1] ?? "").matchAll(/"(\w+)" = \?/g)].map((x) => x[1] ?? "");
  const strict = (m[2] ?? "").includes(`"process_key" IS NULL AND ? IS NULL`);
  const prKey = String(params[cols.length]);
  const owner = params[cols.length + 1];
  const status = m[3] ? params[cols.length + 3] : undefined;
  const stampAt = cols.length + 3 + (m[3] ? 1 : 0);
  const row = rowOf(prKey);
  if (!row) return { changed: 0 };
  if (m[4]) {
    const cur = row.last_progress_job_key ?? null;
    const jobKey = String(params[stampAt]);
    const replay = cur === jobKey && row.status === "waiting_review" && params[stampAt + 4] != null && waitOf(prKey) === params[stampAt + 4];
    if (!newerGeneration(jobKey, cur == null ? null : String(cur)) && !replay) return { changed: 0 };
  }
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
