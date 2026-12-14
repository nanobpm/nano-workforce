// Engine address resolution + a lightweight, non-rejecting startup preflight
// (nano-workforce#391).
//
// Two jobs, one source of truth:
//   1. `resolveEngineAddress` is the CANONICAL resolver for the engine REST
//      address. Both the engine client (`main.ts`) and the demand reader
//      (`app/agentic/vocab/demand-report.ts`) derive from it, so the precedence
//      lives in exactly one place instead of drifting across call sites.
//   2. `announceEngine` probes `/v2/topology` at boot and reports which engine
//      answered. It is DELIBERATELY informational: Nano Workforce is a
//      first-class Camunda 8 client, so a non-Nano engine is announced, never
//      rejected. It never throws — a boot preflight must not gate startup.
//
// Why: without this, pointing the app at the wrong address (classically another
// service already on :8080) surfaces only later as a cryptic mid-run engine
// error. Echoing the resolved address + which engine answered makes the
// misconfiguration obvious at boot.

import { describeEngineAuth, type EngineAuth, engineAuth, engineFetch } from "./engineAuth.ts";
import { envVar } from "./version.ts";

/** The resolved engine REST address plus a human label for where it came from. */
export interface EngineAddress {
  /** The `/v2` REST base the engine client and demand reader talk to. */
  restAddress: string;
  /** Which input produced `restAddress`, for a legible startup line. */
  source: string;
}

/**
 * Canonical engine REST address resolution — the single source of truth.
 *
 * Precedence (issue #1197):
 *   1. an explicit `CAMUNDA_REST_ADDRESS` (already the `/v2` REST address);
 *   2. `NANOBPMN_BASE_URL` (+ `/v2`) from the process env;
 *   3. the HOSTING engine's address, injected by the console when it launches the app —
 *      the first entry of `NANOBPMN_NODES`, else `http://localhost:${PORT}`;
 *   4. the default `http://localhost:8080`.
 * Trailing slashes are stripped from every input.
 *
 * `read` is injectable so the resolution is testable without mutating
 * `process.env`; it defaults to the app's `envVar` (ADR 0004) accessor.
 */
export function resolveEngineAddress(
  read: (name: string) => string | null = envVar,
): EngineAddress {
  const explicit = read("CAMUNDA_REST_ADDRESS")?.trim().replace(/\/+$/, "");
  if (explicit) return { restAddress: explicit, source: "CAMUNDA_REST_ADDRESS" };
  const base = read("NANOBPMN_BASE_URL")?.trim().replace(/\/+$/, "");
  if (base) return { restAddress: `${base}/v2`, source: "NANOBPMN_BASE_URL" };
  const node = read("NANOBPMN_NODES")
    ?.split(",")
    .map((n) => n.trim().replace(/\/+$/, ""))
    .find((n) => n !== "");
  if (node) return { restAddress: `${node}/v2`, source: "NANOBPMN_NODES (hosting engine)" };
  const port = read("PORT")?.trim();
  if (port && /^\d+$/.test(port)) {
    return { restAddress: `http://localhost:${port}/v2`, source: "PORT (hosting engine)" };
  }
  return { restAddress: `${DEFAULT_ENGINE_BASE_URL}/v2`, source: `default (${DEFAULT_ENGINE_BASE_URL})` };
}

/** The engine base used when nothing — explicit or injected by the hosting engine — names one. */
export const DEFAULT_ENGINE_BASE_URL = "http://localhost:8080";

/**
 * The subset of a `/v2/topology` body we read. A nanobpmn gateway advertises a
 * `nano` object (its own extension) so a single call distinguishes it from a
 * stock Camunda 8 gateway, which returns the same shape without it.
 */
export interface TopologyProbe {
  nano?:
    | {
        engine?: string;
        version?: string;
        falconPath?: string;
        /** Monotonic incarnation / epoch id the engine stamps at boot and re-mints on a
         *  reset/restore/rewind (companion to the versioned snapshot envelope,
         *  Magikcraft/nano-bpm#1068). The app persists the last-seen value; a REGRESSION is the
         *  robust "engine was reset → reconcile" signal (issue #622, app/reconcile.ts). */
        incarnation?: number | string;
        /** Alias for {@link incarnation} — accepted so the app tolerates either spelling the engine
         *  status endpoint settles on without a code change. */
        epoch?: number | string;
      }
    | null;
  gatewayVersion?: string;
}

/**
 * A human-readable identity line for whatever answered `/v2/topology`. Never
 * rejects: a Camunda 8 gateway (no `nano` marker) is a supported target, so it
 * is described, not refused.
 */
export function describeEngine(body: TopologyProbe | null | undefined): string {
  const nano = body?.nano;
  if (nano?.engine) {
    const version = nano.version ? ` v${nano.version}` : "";
    const falcon = nano.falconPath ?? "/falcon";
    return `Nano engine (${nano.engine}${version}) — Falcon streaming at ${falcon}`;
  }
  const gateway = body?.gatewayVersion ? ` (gateway v${body.gatewayVersion})` : "";
  return `Camunda 8${gateway} — REST only (Nano Falcon streaming unavailable)`;
}

/** The logging surface `announceEngine` needs (structurally a `Logger`). */
export interface PreflightLog {
  info(msg: string): void;
  warn(msg: string): void;
}

/**
 * Log the resolved engine address (and its source), then probe `/v2/topology`
 * and announce which engine answered. Informational only — it swallows every
 * failure into a `warn` and never throws, so a slow or absent engine cannot
 * block boot. A missing engine is a `warn` (features will fail to start until
 * it is reachable), not a fatal error.
 *
 * The probe authenticates through the ONE engine auth provider
 * (`app/engineAuth.ts`, issue #1122) — the same credentials the engine client
 * uses — so a secured cluster answers it truthfully. An auth rejection is
 * reported LOUDLY (it means every engine call will fail), naming the strategy.
 */
export async function announceEngine(
  addr: EngineAddress,
  log: PreflightLog,
  opts: { auth?: EngineAuth; fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const auth = opts.auth ?? engineAuth();
  log.info(`Engine address: ${addr.restAddress} (from ${addr.source}); engine auth: ${describeEngineAuth(auth.strategy)}`);
  const url = `${addr.restAddress.replace(/\/+$/, "")}/topology`;
  try {
    const res = await engineFetch(
      url,
      { headers: { accept: "application/json" }, signal: AbortSignal.timeout(3000) },
      { auth, fetchImpl: opts.fetchImpl },
    );
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        // The engine is reachable but rejected the credentials. The probe uses the SAME auth as
        // every engine call, so this is not a hint — every engine call will fail. Say so loudly.
        log.warn(
          `Engine preflight: ${url} returned HTTP ${res.status} — ENGINE AUTHENTICATION FAILED using ` +
            `${describeEngineAuth(auth.strategy)}. Every engine call (start, poll, reconcile) will fail ` +
            `until the engine credentials are fixed: set CAMUNDA_AUTH_STRATEGY=BASIC with ` +
            `CAMUNDA_BASIC_AUTH_USERNAME/CAMUNDA_BASIC_AUTH_PASSWORD, CAMUNDA_AUTH_STRATEGY=OAUTH with ` +
            `CAMUNDA_CLIENT_ID/CAMUNDA_CLIENT_SECRET/CAMUNDA_OAUTH_URL, or CAMUNDA_TOKEN for a static bearer.`,
        );
        return;
      }
      log.warn(
        `Engine preflight: ${url} returned HTTP ${res.status}. ` +
          `Check CAMUNDA_REST_ADDRESS / NANOBPMN_BASE_URL — features will fail to start until the engine is reachable.`,
      );
      return;
    }
    const body: TopologyProbe = await res.json();
    log.info(`Engine: ${describeEngine(body)} at ${addr.restAddress}.`);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.warn(
      `Engine preflight: could not reach ${url} (${reason}). ` +
        `Check CAMUNDA_REST_ADDRESS / NANOBPMN_BASE_URL — features will fail to start until the engine is reachable.`,
    );
  }
}
