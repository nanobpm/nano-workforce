/** Per-issue launch lock (issue #810 §A, #1527): serialises every admission for one issue key — a feature
 *  launch, an epic (plan) admission, and automated delivered-issue settlement — so a settle's ownership
 *  check and its closure can never interleave with a new run/plan being admitted for the same issue.
 *  Callers pass the LOWER-CASED issue key so case variants (`Owner/Repo#7` vs `owner/repo#7`) share it.
 *  Lives in its own module so both `feature.ts` and `plan.ts` can import it without a cycle. */
const featureLaunchChains = new Map<string, Promise<void>>();

/** Test seam: drop every held launch chain, as a host restart does (the map is process memory). */
export function resetFeatureLaunchLocksForRestart(): void {
  featureLaunchChains.clear();
}

export function withFeatureLaunchLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = featureLaunchChains.get(key) ?? Promise.resolve();
  // Chain after the previous holder SETTLES (fulfilled or rejected), so one failed launch never wedges the key.
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  featureLaunchChains.set(key, tail);
  tail.then(() => {
    if (featureLaunchChains.get(key) === tail) featureLaunchChains.delete(key);
  });
  return run;
}
