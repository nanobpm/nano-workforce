// nano-workforce — wake-on-merge for readiness probe loops (issue #1808).
//
// A run blocked on a prerequisite issue/PR parks in a probe loop whose poll timer backs off with wait
// age (PR #1811), so a run blocked for days re-probes only every few minutes. Without a wake path that
// back-off would delay the dependent run by up to one capped interval after its prerequisite lands.
//
// Every probe loop therefore waits on an EVENT-BASED GATEWAY: its `=probePollEvery` timer (the
// backstop) races the `readiness-wake` message, correlated on the probe's {@link wakeKeyOfProbe}. When
// the app observes a prerequisite land — a PR it merged (`pr.mark-merged`), the issue that PR closed,
// or any probe that saw the dependency close — it publishes `readiness-wake` on that dependency's key
// ({@link wakeDependents}). The woken loop re-runs its ONE canonical probe at once; the wake never
// asserts readiness itself, so a wake for a dependency that is still pending (or a multi-probe gate
// whose other probes are pending) just costs one extra probe and the loop parks again.
//
// The probe result shared between runs waiting on the same prerequisite is the batched dependency
// read's per-handle cache (app/dependencyStates.ts, issue #1509): one GraphQL read per poll window for
// every run blocked on a handle, and a permanent `closed` entry once it lands.
import type { DataLayer } from "@nanobpm/urban";
import { parseIssue } from "./issueParse.ts";
import { parsePr } from "./prParse.ts";
import { handleOfIssueStateCommand } from "./readiness.ts";

/** The message a probe loop's event-based gateway races against its poll timer. */
export const READINESS_WAKE_MESSAGE = "readiness-wake";

/** The wake key of a probe with no wakeable dependency handle (an http/npm/command check, an
 * unresolved target). Nothing ever publishes on it, so such a loop waits for its timer alone. */
export const NO_WAKE_KEY = "readiness-wake:none";

/** The ONE wake-key derivation: `dependency:<owner/repo#N>`, lower-cased (GitHub slugs are
 * case-insensitive). The probe side and the publish side both go through here. */
export function wakeKeyOfHandle(repo: string, number: number): string {
  return `dependency:${repo.toLowerCase()}#${number}`;
}

function handleOf(target: string): { repo: string; number: number } | null {
  const pr = parsePr(target);
  if (pr) return { repo: pr.repo, number: pr.number };
  const issue = parseIssue(target);
  return issue ? { repo: issue.repo, number: issue.number } : null;
}

/** The wake key a probe loop subscribes on: the dependency handle of a desugared `blockedOn` command
 * probe or of an `issue` / `pr` probe; {@link NO_WAKE_KEY} for anything else. Total on any input. */
export function wakeKeyOfProbe(rawProbe: unknown): string {
  if (typeof rawProbe !== "object" || rawProbe === null) return NO_WAKE_KEY;
  const kind = Reflect.get(rawProbe, "kind");
  const target = Reflect.get(rawProbe, "target");
  if (typeof target !== "string" || target.trim() === "") return NO_WAKE_KEY;
  if (kind === "command") {
    const handle = handleOfIssueStateCommand(target);
    const ref = handle ? handleOf(handle) : null;
    return ref ? wakeKeyOfHandle(ref.repo, ref.number) : NO_WAKE_KEY;
  }
  if (kind === "pr" || kind === "issue") {
    const ref = handleOf(target.trim());
    return ref ? wakeKeyOfHandle(ref.repo, ref.number) : NO_WAKE_KEY;
  }
  return NO_WAKE_KEY;
}

/** The engine seam: just the message publish. */
export interface WakeEngine {
  publishMessage(input: { name: string; correlationKey?: string; variables?: Record<string, unknown> }): Promise<void>;
}

/** Wake every probe loop waiting on any of `handles` (`owner/repo#N` or a GitHub URL). Best effort: a
 * failed publish is logged and the loop's backed-off timer remains the backstop. Returns the keys
 * published. */
export async function wakeDependents(
  engine: WakeEngine,
  handles: readonly string[],
  log: (msg: string) => void = (m) => console.warn(m),
): Promise<string[]> {
  const keys: string[] = [];
  for (const h of handles) {
    const ref = handleOf(h);
    if (ref) keys.push(wakeKeyOfHandle(ref.repo, ref.number));
  }
  return wakeKeys(engine, keys, log);
}

/** Publish `readiness-wake` once per distinct key (never on {@link NO_WAKE_KEY}). Best effort. */
export async function wakeKeys(
  engine: WakeEngine,
  wakeKeys: readonly string[],
  log: (msg: string) => void = (m) => console.warn(m),
): Promise<string[]> {
  const keys = new Set(wakeKeys.filter((k) => k !== NO_WAKE_KEY && k.trim() !== ""));
  const published: string[] = [];
  for (const key of keys) {
    try {
      await engine.publishMessage({ name: READINESS_WAKE_MESSAGE, correlationKey: key, variables: {} });
      published.push(key);
    } catch (err) {
      log(`[readiness-wake] publish ${key} failed (the probe timer stays the backstop): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return published;
}

/** The app observed `prKey` merge (`pr.mark-merged`, the ONE verified merge recorder): wake every run
 * waiting on the PR itself and on the issues its feature runs implement (the issue a `Closes #N` PR
 * closes on merge). A wake only re-probes, so an issue the PR did not actually close stays pending. */
export async function wakeOnMerge(
  data: DataLayer,
  engine: WakeEngine,
  prKey: string,
  log: (msg: string) => void = (m) => console.warn(m),
): Promise<string[]> {
  const handles = [prKey];
  try {
    const rows = await data.open().query<{ feature_key: unknown }>("SELECT feature_key FROM feature_runs WHERE pr_key = ?", [prKey]);
    for (const r of rows) if (typeof r.feature_key === "string") handles.push(r.feature_key);
  } catch (err) {
    log(`[readiness-wake] could not read the feature runs of ${prKey}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return wakeDependents(engine, handles, log);
}
