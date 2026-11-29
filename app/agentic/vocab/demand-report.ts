// nano-workforce — the demand×supply report (epic #152 / N1 #145, ADR 0056 §8–10, ADR 0059 revised).
//
// The read-only mirror behind `GET /agentic/registry`. It diffs DEMAND — the routing tokens the
// deployed BPMN models ask for (`zeebe:taskDefinition` leaves, read from the engine's C8 v2 REST API
// via `@nanobpm/agentic/demand`) — against SUPPLY — the live workers on the H1 presence registry
// (#144), resolved through the crew vocab — to surface, per network: the demand×supply rows, the
// MISSING agent types (demanded leaf with no supplier → RED), and the diversity SLO over the
// correlated registry (ADR 0056 §10).
//
// Invariants (ADR 0056): app-tier only, advisory, NEVER a matchmaker — it reports what is demanded /
// supplied / missing and never places work or holds a seat's job. The C8 REST read is an ordinary
// read over a SEPARATE connection; the engine and the C8 job protocol stay frozen.
import {
  computeDemandSupply,
  type DemandSupplyReport,
  httpC8RestReader,
  readDeployedTaskDefinitions,
  type TaskDefinitionLeaf,
} from "@nanobpm/agentic/demand";
import type { RegisteredWorker } from "@nanobpm/agentic/vocab";
import type { DataLayer, Logger } from "@nanobpm/urban";
import type { StaleWorker, RegistryReport as WireRegistryReport } from "../../../nano-generated/api-io.d.ts";
import { engineFetch } from "../../engineAuth.ts";
import { resolveEngineAddress } from "../../enginePreflight.ts";
import { assessWorkersWithAvailability, type HarnessAssessment } from "../../harnessProtocol.ts";
import { currentPresenceRegistry } from "../families/presence.family.ts";
import { CREW_VOCAB_VERSION, crewResolver } from "./crew-vocab.ts";
import { jobTypeToRoutingToken } from "./job-types.ts";

/** The full registry report: the package's demand×supply model plus this app's version/provenance. */
export interface RegistryReport extends DemandSupplyReport {
  /** The crew-vocab version the report was resolved against. */
  readonly version: number;
  /** When the report was computed, ISO-8601. */
  readonly generatedAt: string;
  /**
   * True when the demand side (deployed task definitions) could NOT be read from the engine, so the
   * report reflects supply only (empty demand). Surfaced — not hidden — so the board can flag that
   * demand is unavailable rather than silently showing "no demand".
   */
  readonly demandUnavailable: boolean;
  /**
   * The enrolled workers whose harness is STALE (issue #802) — below the configured minimum protocol,
   * or advertising no version at all — so they may silently swallow AgentInstance / transcript /
   * result-envelope artifacts and should be drained. Empty when every supplied worker is healthy;
   * omitted only when the harness-protocol registry could not be consulted. When non-empty, the
   * overall {@link DemandSupplyReport.status} is folded to `red` (a drain signal), because the board
   * renders only `status` and does not surface this list on its own.
   */
  readonly staleWorkers?: readonly HarnessAssessment[];
}

/**
 * Derive the engine's C8 v2 REST base the demand reader targets. Delegates to
 * the canonical {@link resolveEngineAddress} (the single source of truth shared
 * with `main.ts`) so the precedence — explicit `CAMUNDA_REST_ADDRESS` wins, else
 * `NANOBPMN_BASE_URL` (+ `/v2`), defaulting to `http://localhost:8080/v2` — lives
 * in one place and cannot drift between call sites.
 */
export function engineRestAddress(): string {
  return resolveEngineAddress().restAddress;
}

/** The live supply rows (`{ instance, capability }`) from the H1 presence registry, or none when unmounted. */
export function supplyWorkers(): RegisteredWorker[] {
  return currentPresenceRegistry()?.registeredWorkers() ?? [];
}

/**
 * Read the deployed demand corpus (the models' `taskDefinition` leaves) from the engine over the C8
 * REST API. Returns `undefined` when the read fails so the caller can degrade to a supply-only
 * report rather than surface a hard error — the report is advisory and must never gate control flow.
 */
export async function readDemand(log?: Logger): Promise<TaskDefinitionLeaf[] | undefined> {
  try {
    // Every request authenticates through the ONE engine auth provider (issue #1122) — never a
    // reader-built bearer, which 401s under Basic/OAuth.
    const reader = httpC8RestReader({
      restAddress: engineRestAddress(),
      fetch: (input, init) => engineFetch(String(input), init),
    });
    return await readDeployedTaskDefinitions(reader);
  } catch (err) {
    log?.warn("agentic registry: engine demand read failed — reporting supply only", { err: String(err) });
    return undefined;
  }
}

/** Inputs for {@link buildRegistryReport} (injectable so tests need no live engine or presence store). */
export interface BuildRegistryInput {
  /** The deployed demand leaves, or `undefined` when the engine read failed (supply-only report). */
  readonly taskDefinitions: readonly TaskDefinitionLeaf[] | undefined;
  /** The live supply rows. */
  readonly workers: readonly RegisteredWorker[];
  /** "Now" for `generatedAt`. Defaults to a fresh timestamp. */
  readonly now?: Date;
}

/**
 * Bridge the deployed fleet agent job types onto crew routing tokens so the demand×supply match can
 * see live supply for them. The deployed AGENT tasks are colon-form job types (`senior:feature`,
 * `senior:retro`, …) the crew vocab's dot-form SERVE tokens never string-match; each such leaf is
 * rewritten to the routing token an enrolled worker resolves (`senior:<task>` → `senior`, the bare
 * rank role) via {@link jobTypeToRoutingToken}. Ordinary host jobs (`pr.*`, already dot-form tokens)
 * are not in colon form, so they pass through untouched. Element provenance is preserved. (Issue #323
 * design choice 1b: an app-tier job-type → routing-token derivation, no parallel task-type list.)
 */
export function bridgeDemandLeaves(
  taskDefinitions: readonly TaskDefinitionLeaf[] | undefined,
): readonly TaskDefinitionLeaf[] | undefined {
  if (taskDefinitions === undefined) return undefined;
  return taskDefinitions.map((leaf) => {
    const token = jobTypeToRoutingToken(leaf.taskType);
    return token === undefined ? leaf : { ...leaf, taskType: token };
  });
}

/**
 * Compute the registry report from demand + supply. Pure and deterministic (every list the package
 * emits is sorted), so it is safe to render straight into the board and diff frame-to-frame.
 */
export function buildRegistryReport(input: BuildRegistryInput): RegistryReport {
  const demandUnavailable = input.taskDefinitions === undefined;
  const report = computeDemandSupply({
    taskDefinitions: bridgeDemandLeaves(input.taskDefinitions) ?? [],
    workers: input.workers,
    resolver: crewResolver(),
  });
  return {
    ...report,
    version: CREW_VOCAB_VERSION,
    generatedAt: (input.now ?? new Date()).toISOString(),
    demandUnavailable,
  };
}

/**
 * Project the (deeply-readonly) package report onto the mutable wire shape the OpenAPI response type
 * expects. A structural rebuild — never a cast — so a drift between the package model and the wire
 * schema is caught by the compiler here rather than silently coerced.
 */
export function toWireReport(report: RegistryReport): WireRegistryReport {
  return {
    version: report.version,
    generatedAt: report.generatedAt,
    demandUnavailable: report.demandUnavailable,
    networks: report.networks.map((network) => ({
      network: network.network,
      tokens: network.tokens.map((token) => ({
        token: token.token,
        supply: token.supply,
        instances: [...token.instances],
        satisfied: token.satisfied,
      })),
      missing: [...network.missing],
    })),
    missing: [...report.missing],
    nonAgentic: [...report.nonAgentic],
    diversity: {
      status: report.diversity.status,
      roles: report.diversity.roles.map((role) => ({
        token: role.token,
        seatsDistinctFamily: role.seatsDistinctFamily,
        assignments: role.assignments.map((seat) => {
          const out: WireRegistryReport["diversity"]["roles"][number]["assignments"][number] = {
            seat: seat.seat,
            family: seat.family,
          };
          if (seat.instance !== undefined) out.instance = seat.instance;
          return out;
        }),
        collidingFamilies: [...role.collidingFamilies],
        status: role.status,
      })),
    },
    status: report.status,
    ...(report.staleWorkers !== undefined
      ? {
          staleWorkers: report.staleWorkers.map((w): StaleWorker => {
            const out: StaleWorker = { instance: w.instance, stale: w.stale };
            if (w.harnessProtocol !== undefined) out.harnessProtocol = w.harnessProtocol;
            return out;
          }),
        }
      : {}),
  };
}

/**
 * The composition path the `getAgenticRegistry` operation calls: read demand from the engine, read
 * supply from the presence registry, assess harness staleness (issue #802), and build the report.
 * Never throws for an engine outage — it degrades to a supply-only report; the staleness assessment
 * is best-effort and omitted when no data layer is mounted.
 *
 * `workers` defaults to the live presence feed ({@link supplyWorkers}); it is injectable so a test can
 * drive the full assessment→`staleWorkers` wiring against a real registry without mounting the global
 * presence family.
 */
export async function computeRegistryReport(
  log?: Logger,
  data?: DataLayer,
  workers: readonly RegisteredWorker[] = supplyWorkers(),
): Promise<RegistryReport> {
  const taskDefinitions = await readDemand(log);
  const report = buildRegistryReport({ taskDefinitions, workers });
  if (!data) return report;
  const { registryAvailable, assessments } = await assessWorkersWithAvailability(
    data,
    workers.map((w) => w.instance),
  );
  // The registry could not be consulted (read outage / legacy DB): OMIT `staleWorkers` per the report
  // contract, so an operator cannot mistake "the registry is unavailable" for "every harness is stale"
  // and treat an outage as a fleet-wide drain signal (issue #802).
  if (!registryAvailable) return report;
  const staleWorkers = [...assessments.values()]
    .filter((a) => a.stale)
    .sort((a, b) => a.instance.localeCompare(b.instance));
  // Fold the stale-harness condition into the OVERALL status (issue #802). The board renders only
  // `report.status` as its overall pill and does not surface `staleWorkers`, so without this a
  // healthy-demand report (status `green`/`amber`) would still show green while enrolled harnesses are
  // stale — silently swallowing AgentInstance / transcript / result-envelope artifacts. A stale
  // harness is a drain signal, so any stale worker forces the overall status to `red` (`red` is
  // already the worst grade, so this never downgrades an existing `red`).
  const status = staleWorkers.length > 0 ? "red" : report.status;
  return { ...report, status, staleWorkers };
}
