// nano-workforce — Urban App entrypoint (ADR 0055).
//
// The whole app is declared in `nano.app.json` (models, sqlite datasource, app-hosted record
// workers, the schema-driven pages surface, and the OpenAPI control surface) and materialized by the
// `@nanobpm/urban` runtime via `runFromEnv`:
//   • deploys the BPMN + hosts the `pr.*` record workers (workers/*/worker.ts),
//   • serves the schema-driven page runtime (ADR 0042) from `pages/home.page.json`,
//   • mounts the OpenAPI operations (openapi.yaml → operations/*.ts) — the start/cancel/message
//     control endpoints plus the webhook operations under `/app/api/hooks/*` (ADR 0059).
//
// The only thing that isn't declarative is the review-ready poller: it does arbitrary GitHub
// polling and then correlates the canonical `readiness-ready` wait-gate message (#259). A cron
// trigger can only fire an engine
// start/message action, not this custom I/O glue, so it stays app-side here — driving the same
// engine client the runtime uses, over `app.data`.
//
// The reviewer agent (job type `senior:pr-review`) is deliberately NOT hosted here — it is an
// EXTERNAL worker. Point a coding-agent harness at that job type (the same one that services
// the code-first twin) so the automated review stays decoupled from the orchestration.
import { Server } from "node:http";
import { createNanoSdkEngineClient, runFromEnv, selectHost } from "@nanobpm/urban";
import { startActivationCollector } from "./app/activationCollector.ts";
import { pollAgentActivations, sampleGithubUsage } from "./app/activationPasses.ts";
import { agentJobAttempts } from "./app/agentActivationLedger.ts";
import { type AgenticChannelHandle, mountAgenticChannel } from "./app/agentic/channel.ts";
import { firstProcessInstanceOf, jobProcessInstanceFromEngine, makeElementInstanceResolver } from "./app/agentic/element-instance.ts";
import { currentPresenceRegistry } from "./app/agentic/families/presence.family.ts";
import { mountAgenticModeEndpoint } from "./app/agentic/mode-endpoint.ts";
import { agentProgressTracker } from "./app/agentProgress.ts";
import { createAgentWatchdog } from "./app/agentWatchdog.ts";
import { type AppLease, acquireAppLease, appLeaseTtlMs, databaseLeaseHistory, engineLeaseStore, LeaseRefusedError, NO_LEASE, restartProcess } from "./app/appLease.ts";
import { COMPUTE_COLLECT_INTERVAL_MS, collectComputeUsage, computeCollectEnabled } from "./app/computeCollect.ts";
import { mountConsoleRedirect, resolveConsoleOrigin } from "./app/consoleRedirect.ts";
import { readEnvOr } from "./app/contracts.ts";
import { DEFAULT_APP_DB_URL, fileUrlToDbPath } from "./app/dbBackup.ts";
import { meteredEngineClientFactory } from "./app/engineAuth.ts";
import { announceEngine, resolveEngineAddress } from "./app/enginePreflight.ts";
import { reconcileEscalationInbox } from "./app/escalationPasses.ts";
import { checkGhTransportAtStartup, fetchRateLimit, sampleGhQuota } from "./app/github.ts";
import { admitFullPass, beginGithubQuotaPass, beginGithubReviewQuotaPass, endGithubQuotaPass, endGithubReviewQuotaPass, fullPassDelayForQuotas, githubPassDue, githubQuotaPools, markReviewSweep, reviewPassAllowed, reviewSweepDue, scheduleNextGithubPass } from "./app/githubTransient.ts";
import { withGithubStage } from "./app/githubUsage.ts";
import { withCompleteFailureClassifier } from "./app/jobLock.ts";
import { ESCALATION_SLA_TIMEOUT } from "./app/plan.ts";
import { registerPullRequestTrackingReadModel } from "./app/prTrackingReadModel.ts";
import { runEngineReconcile } from "./app/reconcile.ts";
import { catchUpBeforeStart, describeCatchUp } from "./app/restoreCatchUp.ts";
import { enforceHolds } from "./app/restoreHolds.ts";
import { gateStarts, guardPrWrites, restorePending } from "./app/restoreSwitch.ts";
import { pollReviews } from "./app/reviewStage.ts";
import { pollOnce } from "./app/service.ts";
import { MAX_ROUNDS } from "./app/serviceConfig.ts";
import { dependencyDrift, envVar } from "./app/version.ts";
import { trackWorkerTransports, watchWorkerTransport } from "./app/workerTransport.ts";

// Issue #959: register the app-owned, merge-aware `pull_requests__tracking` read model BEFORE the
// runtime mounts workers/instance-tracking, so the framework provisions THIS derivation (a landed PR
// reads `merged`, never `abandoned`, however its loop ended) instead of the merge-blind default.
registerPullRequestTrackingReadModel();

const PORT = Number(process.env.PR_REVIEW_PORT ?? 3000);
const POLL_MS = Number(process.env.NANO_PR_POLL_MS ?? 60_000);
const GITHUB_TOKEN = process.env.GITHUB_TOKEN ?? "";

const host = selectHost();

// Dependency-drift tripwire (issue #1008, optional hardening). If an upgrade overlaid
// a new release WITHOUT reinstalling deps, package.json names the new specs while
// node_modules still holds the old tree. Surface that as a boot WARN naming each
// drifted direct dependency, so a stale-install is obvious rather than a silent
// "new version, old code" mismatch. Best-effort and never blocks boot.
try {
  const drift = dependencyDrift();
  if (drift.length > 0) {
    const lines = drift
      .map((d) => `    ${d.name}: declared ${d.declared}, installed ${d.installed ?? "(missing)"}`)
      .join("\n");
    host.log(
      "warn",
      `dependency drift detected — package.json and node_modules disagree (a previous upgrade ` +
        `may not have reinstalled deps). Run \`npm install\` and restart:\n${lines}`,
    );
  }
} catch {
  /* best-effort tripwire — never block boot on a drift probe */
}

// One engine client, shared by the runtime (surfaces/actions/workers) and the poller. The address
// resolution (CAMUNDA_REST_ADDRESS wins, else NANOBPMN_BASE_URL + /v2, else localhost:8080) is the
// canonical `resolveEngineAddress`, shared with the demand reader. A non-rejecting startup preflight
// then echoes the resolved address and announces which engine answered (nano-workforce#391) so a
// misconfigured address is obvious at boot rather than as a cryptic mid-run engine error.
//
// Engine auth (issue #1122) is resolved ONCE, from the SDK's own config (CAMUNDA_AUTH_STRATEGY
// NONE/BASIC/OAUTH, or the CAMUNDA_TOKEN bearer mapping), into ONE SDK client. That client is the
// main engine client AND the process-wide header provider every raw engine fetch uses
// (`app/engineAuth.ts`), so the preflight, reconcile probes, pollers, demand reader and operations
// authenticate exactly like the engine client (and share its OAuth token cache).
const engineAddress = resolveEngineAddress();
// The client is oca-js directly (issue #1486): its native Falcon authenticates the WebSocket upgrade
// with the same auth headers, so every strategy runs the workers on `auto` (Falcon when offered).
const requestedTransport = process.env.CAMUNDA_TRANSPORT ?? "auto";
// Built through urban's `createClient` seam so the client uses urban's MEASURING fetch: the friction
// sweep's paged reads then charge transport-measured `responseBytes`, not a JSON estimate (#1536).
// Issue #1727: every worker's failed `complete` is classified (lock-expired / not-found / conflict /
// transport) and counted at urban's completion seam.
const DB_PATH = fileUrlToDbPath(process.env.NANO_APP_DB_URL ?? DEFAULT_APP_DB_URL);
// After a restore this client starts nothing until an operator ends the recovery (#2041).
const engine = gateStarts(withCompleteFailureClassifier(
  await createNanoSdkEngineClient({
  restAddress: engineAddress.restAddress,
  log: host.log,
  // Track every job worker so the transport they ACTUALLY selected (rest/falcon) is logged and
  // reported on /app/api/version — a REST fallback must be visible.
    // Both oca-js transports send `retryBackOff`; `decrementRetriesOnFail` bounds it off REST (#2084).
    retryBackOff: true,
    createClient: meteredEngineClientFactory({ restAddress: engineAddress.restAddress, transport: requestedTransport }, trackWorkerTransports),
  }),
  host.log,
), DB_PATH);
guardPrWrites(DB_PATH);
await announceEngine(engineAddress, {
  info: (msg) => host.log("info", msg),
  warn: (msg) => host.log("warn", msg),
});

// Issue #2041: one active app per engine. Taken BEFORE the runtime deploys, activates a job or serves a
// page, so a second app (or an old machine coming back with an outdated database) never gets that far.
const leaseTtlMs = appLeaseTtlMs();
let lease: AppLease = NO_LEASE;
if (leaseTtlMs === 0) {
  host.log("warn", "app lease disabled (NANO_APP_LEASE_TTL_MS=0): a second app on this engine will not be detected");
} else {
  try {
    lease = await acquireAppLease({
      store: engineLeaseStore({ restAddress: engineAddress.restAddress }),
      history: databaseLeaseHistory(DB_PATH),
      ttlMs: leaseTtlMs,
      // No drain: every further write would race the app that took over. The engine hands the jobs this
      // process was working on to that app when they time out.
      onLost: (reason) => {
        console.error(`app lease lost: ${reason}. Stopping: two apps must not run against one engine (docs/recovery.md).`);
        process.exit(1);
      },
      // Replacing the process stops every poller and worker at once, and the next boot has to win a new epoch.
      onLapsed: (reason) => {
        console.error(`app lease lapsed: ${reason}. Starting over: another app may have taken over (docs/recovery.md).`);
        restartProcess();
      },
      log: { info: (m) => host.log("info", m), warn: (m) => host.log("warn", m) },
    });
  } catch (err) {
    if (!(err instanceof LeaseRefusedError)) throw err;
    console.error(`nano-workforce did not start: ${err.message}`);
    process.exit(1);
  }
}

// Issue #2041: a restored database is older than the engine. Bring it up to date before the runtime hosts a
// worker or a poller acts on it. An engine that cannot be read aborts the start; the catch-up stays owed.
try {
  const report = await catchUpBeforeStart({ host, engine, dbPath: DB_PATH });
  if (report) {
    const { summary, warnings } = describeCatchUp(report);
    host.log("info", summary);
    for (const w of warnings) host.log("warn", w);
  }
} catch (err) {
  await lease.release();
  throw err;
}

// Issue #2041: until an operator ends the recovery, this process only serves the pages and the API. It hosts no
// worker and runs no poller or collector: each of them is started below only when this is false.
const recovering = restorePending(DB_PATH);
if (recovering) host.log("warn", "restored from a backup: every run is held and nothing starts or merges until an operator ends the recovery (docs/recovery.md)");

// Manage our own shutdown so the poller is stopped and the process exits (the runtime
// signal handler would only stop the HTTP server, leaving the poller keeping us alive).
const app = await runFromEnv({ engine, host, port: PORT, handleSignals: false, ...(recovering ? { mount: { workers: false, triggers: false, instanceTracking: false } } : {}) });
const stopTransportWatch = watchWorkerTransport((msg) => host.log("info", msg), { requested: requestedTransport });

// Agentic visibility channel (ADR 0056, epic #142). Ride the app's OWN HTTP server so the channel
// shares the app port (no sidecar). This is the ONLY main.ts wiring for the whole epic — sibling
// slices (H1/H3/H4) extend it by dropping a family module under `app/agentic/families/`, never here.
//
// Trusted-LAN by default (security opt-in): Nano runs on a trusted network, so the channel is ON BY DEFAULT.
//   - No secret configured  -> LOCAL mode: well-known token, no credential required, honoured from
//     any origin, so a `nano work` worker appears live with zero configuration (trusted-LAN posture;
//     a non-loopback bind REFUSES to start unless NANO_AGENTIC_ALLOW_WIDE_BIND=1, issue #1206).
//   - `NANO_AGENTIC_SECRET` (or `NANO_PR_WEBHOOK_SECRET`) set -> SECURE mode: a shared-secret ADR 0028
//     identity token (the same value on the hub and every peer) required on every upgrade (no
//     capability credential — that was accept-any friction).
//   - `NANO_AGENTIC=off` (or 0/false/no) -> disabled entirely.
// `app.httpServer` is a `node:http` Server once started (undefined on hosts that don't surface one,
// e.g. Deno).
let agentic: AgenticChannelHandle | undefined;
const agenticSecret = envVar("NANO_AGENTIC_SECRET") ?? envVar("NANO_PR_WEBHOOK_SECRET");
const agenticDisabled = /^(0|off|false|no)$/i.test(envVar("NANO_AGENTIC") ?? "");
const httpServer = app.httpServer;
if (httpServer instanceof Server) {
  if (agenticDisabled) {
    app.log.info("agentic channel disabled (NANO_AGENTIC=off)");
  } else {
    const secure = Boolean(agenticSecret);
    agentic = await mountAgenticChannel({
      server: httpServer,
      secret: agenticSecret ?? "",
      secure,
      // Issue #1206: LOCAL mode on a wide bind refuses to start unless explicitly overridden.
      allowWideBind: /^(1|on|true|yes)$/i.test(envVar("NANO_AGENTIC_ALLOW_WIDE_BIND") ?? ""),
      data: app.data,
      // #544: advisory, read-only element-instance resolution over the shared engine's wait-state
      // read model, so the relay slice can key a captured agent session on the element INSTANCE it
      // occupied (unambiguous across a looping / retried job), not just the static element id. A
      // narrow closure — the agentic families never hold the engine handle itself.
      // #1509: every lookup is scoped to the job's process instance — when the relay does not know it,
      // it is read from the durable attempt ledger the activation poll fills from the activated jobs.
      resolveElementInstance: makeElementInstanceResolver(engine, {
        // #1874: the ledger lags stream registration (and a short job may finish before the poll ever
        // records it), so a ledger miss falls back to a KEYED engine job lookup by jobKey.
        processInstanceOf: firstProcessInstanceOf(
          async (jobKey) => {
            const data = app.data;
            return data === undefined ? undefined : (await agentJobAttempts(data).get(jobKey))?.process_instance_key;
          },
          jobProcessInstanceFromEngine({ restAddress: engineAddress.restAddress }),
        ),
      }),
      log: app.log,
    });
    if (!secure) {
      app.log.info(
        "agentic channel mounted in LOCAL mode (on by default, token-only — a well-known token, no " +
          "capability credential). Honoured from any origin, so on a non-loopback bind it is reachable " +
          "off-box on the trusted LAN (a provably wide bind refuses to start unless NANO_AGENTIC_ALLOW_WIDE_BIND=1, which downgrades it to a WARN; it cannot detect exposure " +
          "created by a same-host reverse proxy forwarding /agentic while the app stays loopback-bound). " +
          "Set NANO_AGENTIC_SECRET to require a shared secret (the same value on the hub and every peer), " +
          "or NANO_AGENTIC=off to disable.",
      );
    }
  }
} else if (!agenticDisabled) {
  app.log.warn("agentic channel not mounted: app.httpServer is not a node:http Server on this host");
}

// Loopback-only `GET /agentic/mode` (issue #1211): the nano gateway probes it to decide whether a
// remote peer may reach `/agentic` without gateway credentials. Report the EFFECTIVE mode — SECURE
// only when the channel actually mounted with a secret; LOCAL / disabled / unmounted → `local`, so
// the exemption fails closed.
let agenticModeTeardown: (() => void) | undefined;
if (httpServer instanceof Server) {
  const effectiveMode = agentic !== undefined && agenticSecret ? "secure" : "local";
  agenticModeTeardown = mountAgenticModeEndpoint(httpServer, () => effectiveMode);
}

// Standalone `/console` redirect (issue #771). Running behind the nano console, the console origin
// serves `/console/*` and the reverse proxy strips its app-view prefix before the app ever sees a
// request — but STANDALONE, the UI's `/console` links land on this app's own port, where nothing
// serves them, so the runtime answers a bare 503. Mount a narrow request redirect that rewrites
// `/console/*` to the engine console origin (derived from the CANONICAL engine-address resolution,
// `resolveEngineAddress`, so an explicit `CAMUNDA_REST_ADDRESS` wins over `NANOBPMN_BASE_URL`),
// preserving path + query, and leaves `/app/*`, `/agentic`, and the Workforce page routes untouched.
// Mounted last so it captures every request listener the runtime + agentic channel attached, and
// delegates each non-console request to them unchanged.
let consoleRedirectTeardown: (() => void) | undefined;
if (httpServer instanceof Server) {
  consoleRedirectTeardown = mountConsoleRedirect(httpServer, resolveConsoleOrigin(), app.log);
}

// Engine-reset reconciliation (issues #622, #630). On boot, compare the engine's incarnation epoch
// against the last-seen value; on a REGRESSION (the engine was reset/restored/rewound and re-minted
// its keys, Magikcraft/nano-bpm#1065) drive every dangling engine-backed inflight row to the defined
// `orphaned` terminal WITH PROVENANCE. A second pass also folds any run whose engine instance has
// VANISHED from the read model (no `_urban_instance_state` row, past a grace window — issue #630),
// which the epoch signal alone can't catch — BEFORE the pollers below start projecting off stale,
// dead instances. Guarded: an unreachable engine / an absent projection is a no-op (never orphans
// live work), and any failure degrades to a warn so reconcile can never block boot.
if (app.data && !recovering) {
  try {
    const reconciled = await runEngineReconcile(
      app.data,
      { restAddress: engineAddress.restAddress },
      { log: { info: (m) => app.log.info(m), warn: (m) => app.log.warn(m) } },
    );
    if (reconciled.orphanedCount > 0) {
      app.log.warn(
        `startup reconcile: engine reset detected — orphaned ${reconciled.orphanedCount} engine-backed ` +
          `inflight row(s) [run ${reconciled.runId}].`,
      );
    }
  } catch (err) {
    app.log.warn(`startup reconcile skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Issue #1123: a present-but-too-old host gh (no `gh api --slurp`) must not be silently selected by
// the `auto` transport — flag it loudly at boot with the version found and the minimum required.
await checkGhTransportAtStartup((m) => app.log.error(m)).catch(() => null);

// Review-ready poller. Self-scheduling (not setInterval) so a slow GitHub call can never
// overlap two passes (which could double-signal `readiness-ready`); the next pass is scheduled
// only after the previous one settles.
let shuttingDown = false;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
async function pollLoop(): Promise<void> {
  // Every loop here acts on GitHub or the engine, so each sits out while the lease is unconfirmed (#2041).
  if (!lease.active()) {
    if (!shuttingDown) pollTimer = setTimeout(() => void pollLoop(), POLL_MS);
    return;
  }
  // Local/engine reconciliation (user tasks, incidents, job activation, …) runs every POLL_MS; only
  // the GitHub-consuming stages are paced by the token's quota (issue #1183), so an exhausted pool
  // never delays surfacing new human tasks or incidents.
  // Issue #1421: refresh the quota tracker every tick (free `rate_limit` read; gh hides headers) so
  // both the full-pass admission and the review-sweep eligibility below see the current balance —
  // review-only sweeps spend from the same pools between full passes.
  await sampleGhQuota();
  const due = githubPassDue();
  // A due full pass is re-validated against the live quota (reserve carved out) and deferred if
  // review sweeps have drained what it needs since it was scheduled — bounded, so offset pool resets
  // can never starve it beyond one window (the admitted pass remeasures its cost).
  const github = due && admitFullPass(githubQuotaPools());
  if (due && !github) scheduleNextGithubPass(fullPassDelayForQuotas(POLL_MS, githubQuotaPools()));
  // Review sweeps draw on the reserved budget, so pacing never suppresses them.
  const reviews = github || reviewSweepDue(githubQuotaPools(), POLL_MS);
  if (reviews) markReviewSweep();
  // Measure what this pass spends from each quota pool so pacing derives from the real cost.
  if (github) beginGithubQuotaPass();
  try {
    if (app.data) {
      const data = app.data;
      await withGithubStage("poller", () => pollOnce(data, engine, GITHUB_TOKEN, { restAddress: engineAddress.restAddress }, { github, reviews }));
    }
  } catch (err) {
    console.error("poll error:", err);
  }
  // GitHub quota observability (issue #1345): sample the free `GET /rate_limit` every tick, persist the
  // buffered per-call records, roll up complete hours.
  if (app.data) sampleGithubUsage(app.data, await withGithubStage("poller", () => fetchRateLimit(GITHUB_TOKEN)), Date.now());
  if (github) {
    // gh mode hides response headers, so sample the quota explicitly there.
    await sampleGhQuota();
    endGithubQuotaPass();
    scheduleNextGithubPass(fullPassDelayForQuotas(POLL_MS, githubQuotaPools()));
  }
  if (!shuttingDown) pollTimer = setTimeout(() => void pollLoop(), POLL_MS);
}
// Run the first pass immediately at boot (not after POLL_MS) so the read-model pollers (delivery,
// wait-gate, promotion, lineage) reconcile before the UI is relied upon rather than after up to
// POLL_MS. The Feature Runs grid/tabs now filter the `feature_read_model` VIEW's derived `stage`/
// `list_bucket` (issue #439), computed from each row's own `status`, so no boot-time backfill of a
// stored projection is required.
if (app.data && !recovering) void pollLoop();

// Issue #1717: the shared open-agent-job scan (activation ledger + capacity/pipeline samples) has ONE
// independent owner with an immediate first scan and a fixed 60s start-to-start cadence, so a slow
// reconciliation pass can no longer stretch the sample cadence past the Board's two-minute staleness
// threshold. `pollOnce` no longer runs it. Single-flight, bounded, and stopped on shutdown.
// Issue #891: the same scan drives the agent queue / progress / ceiling budgets.
const agentWatchdog = app.data && !recovering
  ? createAgentWatchdog({
    data: app.data,
    engine,
    tracker: agentProgressTracker,
    isInstanceLive: (instance) => currentPresenceRegistry()?.isInstanceLive(instance) ?? false,
    token: GITHUB_TOKEN,
    escalationSlaTimeout: ESCALATION_SLA_TIMEOUT,
    log: (m) => app.log.warn(`agent budgets: ${m}`),
  })
  : undefined;
const activationCollector = startActivationCollector(
  app.data && !recovering
    ? {
      scan: (signal) => {
        const data = app.data;
        if (!data || !lease.active()) return Promise.resolve("incomplete");
        return pollAgentActivations(data, { restAddress: engineAddress.restAddress }, signal, agentWatchdog);
      },
      log: (m) => app.log.warn(m),
    }
    : null,
);

// Issue #1390: the review-wait pass also runs on its own faster cadence. A full `pollOnce` pass can
// take ~10 minutes across many tracked PRs, so a PR that parked just after its slot was first visited
// 15–20 minutes later and its review-wait timer could beat the poller to a landed review. This loop
// visits every waiting_review PR every NANO_REVIEW_POLL_MS (quota-paced like the GitHub stages;
// `pollReviews` skips itself while another review pass is in flight, so the two never overlap).
const REVIEW_POLL_MS = Number(readEnvOr("NANO_REVIEW_POLL_MS"));
let reviewTimer: ReturnType<typeof setTimeout> | null = null;
async function reviewLoop(): Promise<void> {
  try {
    // Independent, quota-accounted schedule: NOT gated on the full pass being idle or due (a slow
    // unrelated full-pass stage must not starve review checks), only on the shared quota pools.
    // `pollReviews` still skips itself while another review pass is in flight (no overlap).
    // gh mode hides response headers (review reads go through `runGh`), so refresh the quota
    // observation here before the guard — otherwise this loop reuses the full loop's stale
    // `remaining` and keeps spending after exhaustion. No-op on the token transport.
    if (app.data && lease.active()) await sampleGhQuota();
    // Budget on the REVIEW-sweep cost (measured around this call), not the full-poll cost.
    if (app.data && lease.active() && reviewPassAllowed(REVIEW_POLL_MS)) {
      beginGithubReviewQuotaPass();
      try {
        await pollReviews(app.data, engine, GITHUB_TOKEN);
        // gh-transport review reads never refresh the tracker: re-sample before ending the
        // measurement, or the delta reads 0 and under-budgets the sweep (as the full loop does).
        await sampleGhQuota();
      } finally {
        endGithubReviewQuotaPass();
      }
    }
  } catch (err) {
    console.error("review poll error:", err);
  }
  if (!shuttingDown) reviewTimer = setTimeout(() => void reviewLoop(), REVIEW_POLL_MS);
}
if (app.data && !recovering && Number.isFinite(REVIEW_POLL_MS) && REVIEW_POLL_MS > 0) reviewTimer = setTimeout(() => void reviewLoop(), REVIEW_POLL_MS);

// Issue #1479: the escalation inbox has its OWN engine-only reconcile loop, independent of the main
// pass. The main pass runs the GitHub-consuming stages first, so a pass wedged on GitHub timeouts used
// to stop ingesting new escalations entirely (the list drifted to 1 of 38 open engine tasks). This loop
// reads only the engine (no GitHub token → no assessment-marker reads) and is single-flighted with the
// main pass's own `pollUserTasks` call, so the two never run concurrently over the same rows.
let escalationTimer: ReturnType<typeof setTimeout> | null = null;
async function escalationReconcileLoop(): Promise<void> {
  try {
    if (app.data && lease.active()) await reconcileEscalationInbox(app.data, engine, { restAddress: engineAddress.restAddress });
  } catch (err) {
    console.error("escalation reconcile error:", err);
  }
  if (!shuttingDown) escalationTimer = setTimeout(() => void escalationReconcileLoop(), POLL_MS);
}
if (app.data && !recovering) escalationTimer = setTimeout(() => void escalationReconcileLoop(), POLL_MS);

// Issue #1555: compute-usage collection — its OWN loop, on by default, independent of the friction
// sweep and off the workflow critical path. Reads Agent History (bounded) into a SQLite projection.
let computeTimer: ReturnType<typeof setTimeout> | null = null;
async function computeCollectLoop(): Promise<void> {
  try {
    if (app.data && lease.active()) await collectComputeUsage({ db: app.data.source().db, engine, log: { warn: (m, meta) => console.warn(m, meta ?? {}) } });
  } catch (err) {
    console.error("compute collect error:", err);
  }
  if (!shuttingDown) computeTimer = setTimeout(() => void computeCollectLoop(), COMPUTE_COLLECT_INTERVAL_MS);
}
if (app.data && !recovering && computeCollectEnabled()) computeTimer = setTimeout(() => void computeCollectLoop(), COMPUTE_COLLECT_INTERVAL_MS);

// Issue #2041: the only loop of a restored app. It keeps the held runs suspended, and starts the process over as a
// normal one once the operator has ended the recovery.
let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
async function recoveryLoop(): Promise<void> {
  try {
    if (!restorePending(DB_PATH)) {
      host.log("info", "the recovery has ended: starting over with workers and pollers");
      return await drainAndExit(restartProcess);
    }
    if (app.data && lease.active()) await enforceHolds(app.data, engine);
  } catch (err) {
    console.error("recovery error:", err);
  }
  if (!shuttingDown) recoveryTimer = setTimeout(() => void recoveryLoop(), Math.min(POLL_MS, 10_000));
}
if (recovering) void recoveryLoop();

async function drainAndExit(exit: () => never = () => process.exit(0)): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (pollTimer) clearTimeout(pollTimer);
  if (reviewTimer) clearTimeout(reviewTimer);
  if (escalationTimer) clearTimeout(escalationTimer);
  if (computeTimer) clearTimeout(computeTimer);
  if (recoveryTimer) clearTimeout(recoveryTimer);
  try {
    await activationCollector?.stop();
  } catch { /* best-effort collector shutdown */ }
  // Restore the original request listener set (drops the /console redirect wrapper).
  if (consoleRedirectTeardown) {
    try {
      consoleRedirectTeardown();
    } catch { /* best-effort redirect teardown */ }
  }
  if (agenticModeTeardown) {
    try {
      agenticModeTeardown();
    } catch { /* best-effort mode-endpoint teardown */ }
  }
  // Tear the agentic families + hub down (releases the WS clients) before the app stops its HTTP
  // server, which the channel shares.
  if (agentic) {
    try {
      await agentic.teardown();
    } catch { /* best-effort channel shutdown */ }
  }
  stopTransportWatch();
  try {
    await app.stop();
  } catch { /* already stopped */ }
  // Last: the next app may start the moment the lease is free.
  await lease.release();
  exit();
}
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => void drainAndExit());
}

console.log(`nano-workforce serving on :${PORT} (poll ${POLL_MS}ms, maxRounds ${MAX_ROUNDS})`);
