// nano-workforce — the fair order of a throttled, capped poller scan.

/** Pure: the `keys` due for a check (never checked, or last checked at least `recheckMs` ago), never-checked
 *  first, then least recently checked; ties keep the given order. A pass that stops at a per-pass cap must
 *  scan in this order: in a fixed order the first keys come due again and use up the cap on every pass, so
 *  the later ones are never read. */
export function dueLeastRecentlyChecked(
  keys: Iterable<string>,
  lastChecked: ReadonlyMap<string, number>,
  nowMs: number,
  recheckMs: number,
): string[] {
  const never: string[] = [];
  const again: { key: string; last: number }[] = [];
  for (const key of keys) {
    const last = lastChecked.get(key);
    if (last === undefined) never.push(key);
    else if (nowMs - last >= recheckMs) again.push({ key, last });
  }
  return [...never, ...again.sort((a, b) => a.last - b.last).map((d) => d.key)];
}
