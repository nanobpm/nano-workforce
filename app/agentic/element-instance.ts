// nano-workforce — resolve an agent job's ENGINE ELEMENT-INSTANCE KEY from its jobKey (#544).
//
// The durable correlation store (`./correlation-store.ts`) has historically keyed an agent session's
// engine context on the STATIC BPMN `element_id`. That id is ambiguous across a looping / retried
// activity: every re-activation of the same task id is a DISTINCT element instance sharing one id, so
// a transcript keyed on `element_id` alone cannot say WHICH occupancy produced it. #544 keys on the
// engine's per-occupancy handle instead — the `elementInstanceKey` — which is exactly what Nano
// Explorer addresses runtime position by and what Camunda keys its agent model on.
//
// The engine does not offer a `getJob(jobKey)` lookup, but it DOES surface every parked element
// instance via the element-instance wait-state read (`POST /v2/element-instances/wait-states/search`,
// bound onto the `@nanobpm/urban` EngineClient by nano-ide#473). A service task awaiting a worker is a
// `JOB` park, and that park carries BOTH its `jobKey` AND its owning `elementInstanceKey`. So the join
// is: list the live JOB parks, find the one whose `jobKey` matches the agent job, and read off its
// `elementInstanceKey`. Because a park is keyed to a specific element instance, this is unambiguous
// even when many iterations of the same static element are (or have been) live — each iteration is a
// separate park with a separate jobKey (see the looping/retried-job test).
//
// Invariant fit (ADR 0056): this is an ADVISORY, READ-ONLY engine query — it observes the engine's
// read model to enrich a visibility record. It NEVER activates/completes a job, publishes a message,
// or gates a BPMN sequence flow; the Camunda-8 job protocol (worker⇄engine) is untouched. It is
// deliberately expressed against a narrow reader shape (not the whole EngineClient) so the callers
// that drive it stay structurally decoupled from the engine.
import type { ElementInstanceWaitState, ElementInstanceWaitStateFilter, ProcessInstanceSnapshot } from "@nanobpm/urban";
import { type EngineRest, engineHeaderSource, resolveEngineHeaders } from "../engineAuth.ts";

/**
 * The narrow slice of the engine read model this resolver needs: the element-instance wait-state
 * search. `@nanobpm/urban`'s `EngineClient` satisfies it structurally; a test supplies a fake.
 */
export interface ElementInstanceWaitStateReader {
  searchElementInstanceWaitStates(
    filter?: ElementInstanceWaitStateFilter,
  ): Promise<readonly ElementInstanceWaitState[]>;
  /**
   * The process-instance read (#948), used to resolve a job's ROOT process instance when it runs in a
   * callActivity child. Optional: without it a placement simply carries no root.
   */
  searchProcessInstances?(filter?: { processInstanceKeys?: string[] }): Promise<readonly ProcessInstanceSnapshot[]>;
}

/**
 * Where a live agent job sits in the engine (#544, #948): the element instance its token occupies, the
 * process instance that owns it, its static element id, and — when the job runs in a callActivity child
 * — the root of that call hierarchy. The relay links a job off the wire knowing only its jobKey, so this
 * placement is what lets the cockpit's process focus follow a RUNNING job (the "Transcript" grid link
 * names the root run, while the agent often runs in a child cell such as `implement-cell`).
 */
export interface JobPlacement {
  readonly elementInstanceKey: string;
  readonly processInstanceKey: string;
  readonly elementId: string;
  readonly rootProcessInstanceKey?: string;
}

/**
 * The REQUIRED scope of a job lookup (issue #1509). An unscoped `{ waitStateType: "JOB" }` wait-state
 * search makes the engine collect every open job park across its whole read model — ~10 s per call on
 * a busy engine, holding its read-model lock — so every lookup MUST name the owning process instance.
 * `processInstanceKey` is required (a blank one is refused, never widened to an unscoped search).
 */
export interface JobLookupScope {
  /** The owning process instance — the wait-state search filter. Required and non-blank. */
  readonly processInstanceKey: string;
  /**
   * The element instance the job occupies, when the caller already knows it (an activated job carries
   * it). Together with {@link elementId} it short-circuits the search entirely: the placement is
   * returned as-is. Only pass it where a placement — not liveness — is wanted (a liveness check must
   * search, since a known key says nothing about whether the job is still parked).
   */
  readonly elementInstanceKey?: string;
  /** The job's static element id, completing a short-circuit placement. */
  readonly elementId?: string;
}

/** A job lookup the resolver refused because it could not be scoped to a process instance (#1509). */
export class UnscopedJobLookupError extends Error {
  override name = "UnscopedJobLookupError";
}

/**
 * Resolve the `elementInstanceKey` the agent job identified by `jobKey` occupies, by matching the
 * job against the engine's live `JOB` wait-state parks of its process instance. Returns `undefined`
 * when the job is not (or no longer) parked — e.g. it already completed and released its park, or the
 * jobKey is empty — which the advisory callers treat as "not resolved", never an error.
 *
 * The resolution keys on `jobKey`, NOT `elementId`: that is the whole point of #544. A retried /
 * looping activity has many parks sharing one `elementId` but each with its own `jobKey` and its own
 * `elementInstanceKey`, so matching on `jobKey` returns the correct per-occupancy instance.
 */
export async function resolveElementInstanceKey(
  reader: ElementInstanceWaitStateReader,
  jobKey: string,
  scope: JobLookupScope,
): Promise<string | undefined> {
  if (jobKey === "") return undefined;
  if (scope.elementInstanceKey !== undefined && scope.elementInstanceKey !== "") return scope.elementInstanceKey;
  return (await findJobPark(reader, jobKey, scope))?.elementInstanceKey;
}

/** The live JOB park whose `jobKey` matches, or undefined — the one match both resolvers share. ALWAYS
 * scoped to the job's process instance (#1509): a blank scope throws rather than searching unscoped. */
async function findJobPark(
  reader: ElementInstanceWaitStateReader,
  jobKey: string,
  scope: JobLookupScope,
): Promise<ElementInstanceWaitState | undefined> {
  if (jobKey === "") return undefined;
  const processInstanceKey = scope.processInstanceKey.trim();
  if (processInstanceKey === "") {
    throw new UnscopedJobLookupError(`job ${jobKey}: no process instance known — refusing an unscoped wait-state search`);
  }
  const parks = await reader.searchElementInstanceWaitStates({ waitStateType: "JOB", processInstanceKey });
  return parks.find((park) => park.waitStateType === "JOB" && park.jobKey === jobKey);
}

/**
 * Resolve the full {@link JobPlacement} of the live agent job `jobKey` (#948): the matching JOB park's
 * element instance, process instance and element id, plus — best-effort, when the reader exposes the
 * process-instance read — the root process instance of its call hierarchy. Undefined when the job is
 * not (or no longer) parked. A failed root lookup is advisory: the placement resolves without a root.
 */
export async function resolveJobPlacement(
  reader: ElementInstanceWaitStateReader,
  jobKey: string,
  options: JobLookupScope & { readonly rootCache?: Map<string, string> },
): Promise<JobPlacement | undefined> {
  if (jobKey === "") return undefined;
  let placement: JobPlacement;
  if (options.elementInstanceKey && options.elementId && options.processInstanceKey.trim() !== "") {
    // #1509: the caller already holds the job's placement — no engine search at all.
    placement = {
      elementInstanceKey: options.elementInstanceKey,
      processInstanceKey: options.processInstanceKey.trim(),
      elementId: options.elementId,
    };
  } else {
    const park = await findJobPark(reader, jobKey, options);
    if (park === undefined) return undefined;
    placement = {
      elementInstanceKey: park.elementInstanceKey,
      processInstanceKey: park.processInstanceKey,
      elementId: park.elementId,
    };
  }
  const key = placement.processInstanceKey;
  if (reader.searchProcessInstances === undefined || key === "") return placement;
  // An instance's root never changes, so a cached root spares the engine a read on every periodic
  // reconcile pass (#691 reuses this resolver for its job-state check).
  const cached = options.rootCache?.get(key);
  if (cached !== undefined) return { ...placement, rootProcessInstanceKey: cached };
  try {
    const [instance] = await reader.searchProcessInstances({ processInstanceKeys: [key] });
    const root = instance?.rootProcessInstanceKey;
    if (root === undefined || root === "") return placement;
    if (options.rootCache !== undefined) {
      if (options.rootCache.size >= ROOT_CACHE_MAX) options.rootCache.clear();
      options.rootCache.set(key, root);
    }
    return { ...placement, rootProcessInstanceKey: root };
  } catch {
    return placement;
  }
}

/** Bound on the per-resolver root cache; cleared wholesale when full (entries are cheap to re-read). */
const ROOT_CACHE_MAX = 1000;

/**
 * The narrow, advisory job-placement resolution seam the relay slice fires at link time (#544, #948):
 * given an agent `jobKey` (and its owning `processInstanceKey` when known), resolve its
 * {@link JobPlacement}, or `undefined` when it is not resolvable. A function shape — NOT
 * an `EngineClient` — so the agentic families depend on a capability, not the engine itself; the
 * composition root ({@link file://main.ts}) closes it over the real engine, a test over a fake.
 */
export type ElementInstanceResolver = (jobKey: string, scope: ResolverScope) => Promise<JobPlacement | undefined>;

/**
 * What a resolver caller knows about the job (#1509). `processInstanceKey` is a REQUIRED key whose value
 * may be unknown (`undefined`): the resolver then derives it (see {@link ResolverOptions.processInstanceOf})
 * and, failing that, REJECTS with {@link UnscopedJobLookupError} — never an unscoped engine search. A
 * rejection is "unknown", so a liveness caller keeps the job rather than releasing it.
 */
export interface ResolverScope {
  readonly processInstanceKey: string | undefined;
  /** Short-circuit placement fields (see {@link JobLookupScope.elementInstanceKey}). */
  readonly elementInstanceKey?: string;
  readonly elementId?: string;
}

/** Wiring for {@link makeElementInstanceResolver}. */
export interface ResolverOptions {
  /**
   * The owning process instance of a job the caller could not scope — e.g. the durable agent-job
   * attempt ledger (`agent_job_attempts`, keyed by jobKey), which the activation poll fills from the
   * activated jobs themselves. Undefined/blank when unknown.
   */
  readonly processInstanceOf?: (jobKey: string) => Promise<string | null | undefined>;
}

/**
 * Build an {@link ElementInstanceResolver} bound to an engine wait-state reader — the closure the
 * composition root threads into the agentic channel so the relay slice can resolve an agent job's
 * element instance without holding an engine reference of its own.
 */
export function makeElementInstanceResolver(
  reader: ElementInstanceWaitStateReader,
  options: ResolverOptions = {},
): ElementInstanceResolver {
  const rootCache = new Map<string, string>();
  return async (jobKey, scope) => {
    if (jobKey === "") return undefined;
    let processInstanceKey = scope.processInstanceKey?.trim() ?? "";
    if (processInstanceKey === "" && options.processInstanceOf !== undefined) {
      processInstanceKey = (await options.processInstanceOf(jobKey))?.trim() ?? "";
    }
    return resolveJobPlacement(reader, jobKey, {
      processInstanceKey,
      ...(scope.elementInstanceKey ? { elementInstanceKey: scope.elementInstanceKey } : {}),
      ...(scope.elementId ? { elementId: scope.elementId } : {}),
      rootCache,
    });
  };
}

/**
 * Compose the ONE {@link ResolverOptions.processInstanceOf} seam from ordered sources (issue #1874): the
 * first non-blank answer wins, so a cheap source (the durable attempt ledger) is tried before a costlier
 * one (the keyed engine job lookup). A rejecting source propagates — the relay treats that as "unknown,
 * keep the stream", never a false release.
 */
export function firstProcessInstanceOf(
  ...sources: ReadonlyArray<(jobKey: string) => Promise<string | null | undefined>>
): (jobKey: string) => Promise<string | undefined> {
  return async (jobKey) => {
    for (const source of sources) {
      const key = (await source(jobKey))?.trim() ?? "";
      if (key !== "") return key;
    }
    return undefined;
  };
}

/**
 * The owning process instance of `jobKey` from the engine's job read model (issue #1874): a KEYED
 * `/v2/jobs/search` filtered by `jobKey` — one row, any state (a completed job still resolves, which is
 * what lets the safety-net reconcile release a short job that finished before the activation poll ever
 * ledgered it). This is a key lookup, NOT the unscoped wait-state scan #1509 forbids. A non-2xx response
 * throws (unknown); no matching row resolves `undefined`.
 */
export function jobProcessInstanceFromEngine(
  engineRest: EngineRest,
  fetchImpl: typeof fetch = fetch,
): (jobKey: string) => Promise<string | undefined> {
  const base = engineRest.restAddress.replace(/\/+$/, "");
  const headers = engineHeaderSource({ "content-type": "application/json" }, engineRest.auth);
  return async (jobKey) => {
    if (jobKey.trim() === "") return undefined;
    const res = await fetchImpl(`${base}/jobs/search`, {
      method: "POST",
      headers: await resolveEngineHeaders(headers),
      body: JSON.stringify({ filter: { jobKey }, page: { limit: 1 } }),
    });
    if (!res.ok) throw new Error(`job ${jobKey}: engine job lookup failed (HTTP ${res.status})`);
    const body: unknown = await res.json();
    const items = body !== null && typeof body === "object" ? Reflect.get(body, "items") : undefined;
    if (!Array.isArray(items)) return undefined;
    for (const item of items) {
      if (item === null || typeof item !== "object") continue;
      if (String(Reflect.get(item, "jobKey") ?? "") !== jobKey) continue;
      const pik = Reflect.get(item, "processInstanceKey");
      if ((typeof pik === "string" || typeof pik === "number") && String(pik).trim() !== "") return String(pik).trim();
    }
    return undefined;
  };
}
