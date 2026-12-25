// End-to-end proof that a COMPILED delivery graph deploys and runs ENGINE-NATIVELY on the WASM engine
// + virtual clock (ADR 0005 slice S4) — the integration acceptance the whole slice hinges on. Driven
// via `bootTestApp`, hermetic (deterministic shell-builtin `command` probes, no network, no GitHub;
// the `pr` kind's merge-state semantics are S2's surface, proven there — S4 proves the wait NODE
// executes engine-natively and gates, whatever the probe kind):
//
//   • RUNS END-TO-END + FAN-IN + LATE-BIND: a graph with `agent`, `wait`, `human` and `connector`
//     nodes deploys and runs; the agent job fires, the wait gate resolves, the human task completes,
//     the connector fires — and the graph reaches End only after the wait AND the human both feed the
//     connector (fan-in). The human's emitted `artifact` fact LATE-BINDS into the connector's input.
//   • RESUME NEVER DOUBLE-FIRES: after the connector has fired once, an at-least-once redelivery of the
//     same dispatch (a resume) DEDUPES — the durable ledger still holds exactly one row (Decision 7).
//   • CONCURRENCY-CORRECTNESS: while a `wait` is parked on a never-green probe, completing an UNRELATED
//     parallel human node does NOT falsely resolve the wait (the node polls its OWN target — there is no
//     shared message correlation an unrelated event could trip, inheriting #274/S2); the wait stays
//     parked until its bounded budget elapses, then escalates (bounded → escalate, never wedged).
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { connectorDedupeKey, deliveryConnectorDispatches, dispatchConnector } from "../app/deliveryConnector.ts";
import type { CommandResult } from "../app/readiness.ts";
import { prViewCommand } from "../app/readiness.ts";
import connectorHandler, { readConnectorInput } from "../workers/delivery-connector/worker.ts";
import { deliveryGraphRuns } from "../app/deliveryGraphRun.ts";
import { __setProbeExecForTest } from "../workers/readiness-probe/worker.ts";
import { prepareDeliveryGraph, runDeliveryGraph } from "../app/deliveryRunner.ts";
import { DELIVERY_HUMAN_ELEMENT, isDeliveryEscalationTwin } from "../app/deliveryHuman.ts";
import { deliveryNodeActivationJobType, recordAgentJobObservation } from "../app/agentActivationLedger.ts";
import type { DeliveryGraph } from "../nano-generated/api-io.d.ts";
import { showJobLeased } from "./support/lease.ts";
import { deterministicProbeSeam } from "./support/probe-exec.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const GITHUB_ENV: Record<string, string> = { NANO_PR_GITHUB_TRANSPORT: "token", GITHUB_TOKEN: "" };

interface TakenFlow {
  from: string;
  to: string;
}
function takenFlows(app: TestApp): string[] {
  const snap = app.snapshot();
  const flows = Array.isArray(snap.takenSequenceFlows) ? snap.takenSequenceFlows : [];
  return flows
    .filter((f): f is TakenFlow => typeof f === "object" && f !== null && "from" in f && "to" in f)
    .map((f) => `${f.from}->${f.to}`);
}

/** The `delivery-connector.bpmn` child process (a connector node's call activity) has its own `End`;
 * `takenSequenceFlows` is engine-GLOBAL, so its `connect->End` / `handoff->End` must not count as the
 * GRAPH reaching End. */
const CONNECTOR_CHILD_END_FLOWS = new Set(["connect->End", "handoff->End"]);
function reachedGraphEnd(app: TestApp): boolean {
  return takenFlows(app).some((f) => f.endsWith("->End") && !CONNECTOR_CHILD_END_FLOWS.has(f));
}

/** Read the re-parked `__esc` escalation user task after a resume. The resume-validation gateway's
 * loop-back (esc → gate → esc) is engine-synchronous: `completeUserTask` drains the engine to
 * quiescence, so the fresh task already exists in the read model by the time the completion returns.
 * One `settle()` is the deterministic completion signal — the drain fixpoint absorbs any follow-on
 * scheduling turn — after which the task is read ONCE. No retry loop (AGENTS.md: a test must pass or
 * fail deterministically on a single run), so if the re-park ever regresses this fails loudly instead
 * of masking it behind a retry budget. */
async function waitForEsc(app: TestApp): Promise<{ userTaskKey: string; elementId?: string } | undefined> {
  await app.settle();
  return (await app.engine.searchUserTasks({ state: "CREATED" })).find((t) => t.elementId?.endsWith("__esc"));
}

/** Issue #1016: an agent node's work SLA is ACTIVATION-anchored — the `<el>_slaChk` worker
 * (`pr.agent-sla-check`, manifest-registered, so the testkit drains it) reports `expired` only when the
 * durable activation ledger carries an `activated_at` for the watched job's CURRENT attempt. The
 * testkit boots no `main.ts` poll loop (and its WASM engine exposes no REST `/jobs/search` for the
 * poller to read), so nothing populates that ledger here — a test that parks an agent job and advances
 * the clock past its SLA would otherwise park FOREVER (every check correctly reports "activation
 * unknown → not expired"). This helper plays the poller's role for a timeout-escalation scenario: it
 * shows the watched task's single live job as leased on the engine (issue #891: a job the engine reports as
 * queued is never cancelled) and records it as ACTIVATED on the ledger, so the next SLA check sees the budget
 * elapsed since activation and fires the escalation. Call it AFTER `settle()` (the job exists) and
 * BEFORE the `advanceTime` that should fire the escalation. */
async function activateParkedAgentJob(app: TestApp, processInstanceKey: string, jobType: string): Promise<void> {
  const jobs = (await app.engine.searchJobs({ processInstanceKey, state: "CREATED" })).filter((j) => j.type === jobType);
  assert.equal(jobs.length, 1, `expected exactly one parked ${jobType} job, got ${JSON.stringify(jobs)}`);
  const el = jobs[0].elementId;
  assert.ok(el, "the parked job carries its elementId");
  // The ledger clock must share the engine's VIRTUAL time base: the SLA check compares
  // `activated_at` against the engine's virtual now, so a wall-clock stamp here would be decades
  // "in the future" and the budget would never elapse.
  const now = new Date(app.engine.now).toISOString();
  showJobLeased(app, jobs[0].jobKey, "e2e-activation-seed");
  await recordAgentJobObservation(app.db, {
    processInstanceKey,
    jobType: deliveryNodeActivationJobType(jobType, el),
    worker: "e2e-activation-seed",
    jobKey: jobs[0].jobKey,
    now,
  });
}

/** Advance the virtual clock in 1s steps (each followed by a `settle()`) until the SLA check has
 * escalated the parked node, or `maxMs` elapses. The SLA check runs on its own timer loop and compares
 * against the injected (virtual) clock, so its verdict can land a step after the budget boundary;
 * stepping keeps the assertion exact without guessing that cadence. */
async function advanceUntilEscalated(app: TestApp, maxMs: number): Promise<void> {
  for (let t = 0; t < maxMs; t += 1_000) {
    await app.advanceTime(1_000);
    await app.settle();
    if ((await app.engine.searchUserTasks({ state: "CREATED" })).some((u) => u.elementId?.endsWith("__esc"))) return;
  }
}

/** Boot a fresh app per scenario (the WASM engine's taken-flow snapshot is engine-global cumulative). */
async function boot(dir: string): Promise<TestApp> {
  return bootPreMigrated(APP_ROOT, { env: { ...GITHUB_ENV, NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
}

describe("delivery-graph runner — engine-native execution (S4)", () => {
  const dirs: string[] = [];
  const apps: TestApp[] = [];
  const freshDir = (): string => {
    const d = testTmpDir("nwf-delivery-e2e-");
    dirs.push(d);
    return d;
  };
  const track = (app: TestApp): TestApp => {
    apps.push(app);
    return app;
  };
  // The `wait` nodes drive `command: true`/`false` probes through the shared readiness-probe worker.
  // Inject the deterministic exec so they resolve within the virtual clock's drain fixpoint instead
  // of racing a real subprocess `settle()` cannot await (issue #450).
  const probeSeam = deterministicProbeSeam("delivery-graph e2e");
  before(() => probeSeam.install());
  after(async () => {
    for (const app of apps) await app.stop?.();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    probeSeam.restoreAndAssertHermetic();
  });

  test("runs end-to-end: agent, wait, human execute; edges gate; fan-in works; human fact late-binds into the connector", async () => {
    const app = track(await boot(freshDir()));

    let agentFired = 0;
    let connectorBoundFacts: unknown;
    await app.engine.registerWorker("senior:demo", async () => {
      agentFired++;
      return {};
    });
    // Wrap the REAL connector job path so we can observe the late-bound facts it received. The worker
    // itself is registered from the manifest; here we register a same-type observer stub for the e2e.
    // Mirror the REAL worker's normalization — `readConnectorInput` (trim+require `target`, coerce a
    // wrong-shaped payload/boundFacts) and `connectorDedupeKey` (derive the effective key from the
    // author key OR the engine identity `processInstanceKey:elementId`, fail closed if neither) — so
    // this observer exercises the same fail-closed/derivation behavior the production worker does and
    // a regression in that surface can't hide behind a `String(... ?? "")` coercion.
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        const vars = job.variables as Record<string, unknown>;
        connectorBoundFacts = vars.boundFacts;
        const { target, payload, boundFacts } = readConnectorInput(
          vars as Parameters<typeof readConnectorInput>[0],
        );
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) {
          throw new Error("delivery-connector: no dedupe key (author-supplied or graph-derived) available");
        }
        return await dispatchConnector(
          app.db,
          { dedupeKey, target, payload, boundFacts },
          new Date().toISOString(),
        );
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e end-to-end",
      nodes: [
        { id: "a", kind: "agent", agent: { jobType: "senior:demo" } },
        { id: "w", kind: "wait", wait: { kind: "command", target: "true", poll: { everyMs: 5, backoff: "fixed" } } },
        { id: "h", kind: "human", emits: [{ name: "art", type: "artifact" }] },
        { id: "c", kind: "connector", connector: { target: "slack", dedupeKey: "c-e2e-1" } },
      ],
      edges: [
        { from: "a", to: "h" },
        { from: "h.art", to: "c" },
        { from: "w", to: "c" },
      ],
    };

    const run = await runDeliveryGraph(app.engine, graph, { probeTimeout: "PT2S", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();

    // The agent node executed via its engine-native serviceTask body.
    assert.equal(agentFired, 1, "the agent node's job fired once");

    // The human node scheduled its per-node user task (the isDeliveryHumanElement convention id).
    const open = await app.engine.searchUserTasks({ state: "CREATED" });
    const human = open.find((t) => t.elementId === DELIVERY_HUMAN_ELEMENT);
    assert.ok(human, `a human user task is open, got ${JSON.stringify(open.map((t) => t.elementId))}`);

    // Before the human completes, the connector has NOT fired — the fan-in edge from `h` gates it.
    assert.equal((await deliveryConnectorDispatches(app.db).find({})).length, 0, "connector waits on the human edge");

    // Complete the human with a resolved artifact — its typed emit late-binds downstream. The value is a
    // canonical `pkg@version` handle: the human node's required-artifact completion gate (thread
    // r4198662345) validates the captured handle against the SAME `pkg@version` grammar the canonical
    // `coerceFactValue` enforces, so a non-conforming handle would re-park the task instead of binding.
    await app.engine.completeUserTask(human.userTaskKey, { resolvedArtifact: "pkg@1.0.0", humanOutcome: "completed" });
    await app.settle();

    // The connector fired exactly once (fan-in of the wait AND the human both satisfied), and it
    // received the human's emitted fact as a late-bound input.
    const rows = await deliveryConnectorDispatches(app.db).find({ dedupe_key: "c-e2e-1" });
    assert.equal(rows.length, 1, "the connector fired exactly once");
    assert.equal(rows[0].outcome, "delivered");
    assert.deepEqual(connectorBoundFacts, [{ from: "h", name: "art", value: "pkg@1.0.0" }], "the human fact late-binds into the connector");

    // The graph reached End — the fan-in join released only after BOTH upstream branches completed.
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the graph reached its End event");
  });

  test("#548 wait target LATE-BINDS from an upstream fact via FEEL `context put` (engine-native)", async () => {
    const app = track(await boot(freshDir()));

    // The agent emits a `cmd` fact whose OBSERVED value is the deterministic green probe command
    // ("true"). The downstream wait references that fact as its probe `target` (`a.cmd`) — the compiler
    // rewrites the seeded probe's target via FEEL `context put`, so the probe polls the LATE-BOUND
    // value, not a hardcoded literal. This is the exact mechanism the canonical `agent →
    // connector[converge-merge] → wait[pr, merged]` shape uses to poll the PR the agent opened (#548).
    await app.engine.registerWorker("senior:demo", async () => ({ cmd: "true" }));

    const graph: DeliveryGraph = {
      name: "e2e wait late-bind",
      nodes: [
        { id: "a", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "cmd", type: "string" }] },
        { id: "w", kind: "wait", wait: { kind: "command", target: "a.cmd", poll: { everyMs: 5, backoff: "fixed" } } },
      ],
      edges: [{ from: "a.cmd", to: "w" }],
    };

    const run = await runDeliveryGraph(app.engine, graph, { probeTimeout: "PT2S", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();

    // The wait's probe ran the LATE-BOUND command "true" (green) — had `context put` not resolved the
    // `a.cmd` reference to "true", the probe would have run the literal "a.cmd" (a probe escape the
    // hermetic seam records + fails on), and the gate would never have resolved. The graph reaching End
    // proves the wait released its ready branch off the late-bound target.
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the late-bound wait resolved and the graph reached End");
  });

  test("#876 review: a DOTTED command literal target (check.sh) is NOT misclassified as an unresolved fact-ref — the gate probes it and resolves", async () => {
    const app = track(await boot(freshDir()));

    // PR #876 review finding: the #872 fail-closed guard keyed on a fact-ref SYNTAX test
    // (`isFactRefTarget`), which a valid dotted command target like `check.sh` also satisfies — so the
    // gate would have parked forever without ever running the probe. The fix moves the
    // resolved/unresolved provenance into the COMPILER (an unresolved late-bind writes null), so a
    // dotted literal reaches the probe verbatim. The deterministic seam maps the hermetic `true`/
    // `false` builtins; `check.sh` itself would be an escape, so the upstream agent late-binds the
    // dotted literal — proving it flows through the late-bind machinery to the probe UNTOUCHED.
    let probed: string[] = [];
    const restore = __setProbeExecForTest({
      run(command: string): Promise<CommandResult> {
        probed.push(command);
        // The dotted literal is the probe under test; treat it green so the gate can resolve.
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
      httpGet(): Promise<never> {
        return Promise.reject(new Error("unexpected http probe"));
      },
    });
    try {
      await app.engine.registerWorker("senior:demo", async () => ({ cmd: "check.sh" }));

      const graph: DeliveryGraph = {
        name: "e2e dotted command literal",
        nodes: [
          { id: "a", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "cmd", type: "string" }] },
          { id: "w", kind: "wait", wait: { kind: "command", target: "a.cmd", poll: { everyMs: 5, backoff: "fixed" } } },
        ],
        edges: [{ from: "a.cmd", to: "w" }],
      };

      const run = await runDeliveryGraph(app.engine, graph, { probeTimeout: "PT2S", repoless: true });
      assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
      await app.settle();

      // The dotted late-bound value reached the probe VERBATIM (not parked as an "unresolved fact-ref")
      // and the gate resolved on it — the graph reached End.
      assert.deepEqual(probed, ["check.sh"], "the dotted command target was probed, not misclassified as unresolved");
      assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the dotted-target wait resolved and the graph reached End");
    } finally {
      __setProbeExecForTest(restore);
      probed = [];
    }
  });

  test("#731 producer contract gate: an agent that completes with status=in_progress and a null required emit escalates AT the producer, does NOT thread null downstream, and resumes", async () => {
    const app = track(await boot(freshDir()));

    // The instance-10746 failure mode: the agent's job COMPLETES, but it broke its node contract —
    // it self-reports `status: "in_progress"` and never opened the PR, so its required `pr` emit is
    // null. Before #731 this threaded `open_pr = null` through to the connector, which then failed with
    // a mis-attributed CONSUMER incident. The producer gate must instead park THIS node.
    let agentFired = 0;
    await app.engine.registerWorker("senior:demo", async () => {
      agentFired++;
      return { status: "in_progress", summary: "delegated to a background agent; PR not opened." };
    });
    let connectorFired = 0;
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        connectorFired++;
        const vars = job.variables as Record<string, unknown>;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        // Mirror the real worker's fail-closed contract: an un-dedupable dispatch (no author key AND
        // no engine identity) throws rather than papering over it with a hardcoded fallback that would
        // mask a regression where the connector node stops seeding `dedupeKey`.
        if (!dedupeKey) throw new Error("connector stub: no dedupe key (author-supplied or graph-derived) available");
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e producer gate",
      nodes: [
        { id: "open", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "slack", payload: { pr: "open.pr" }, dedupeKey: "land-731" } },
      ],
      edges: [{ from: "open.pr", to: "land" }],
    };

    const run = await runDeliveryGraph(app.engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();

    // The agent job fired and COMPLETED — but the node did NOT succeed: it parked on its producer
    // contract escalation, the graph never reached End, and the downstream connector never fired on null.
    assert.equal(agentFired, 1, "the agent node's job fired and completed");
    assert.ok(!reachedGraphEnd(app), "the broken producer did NOT thread its result to End");
    assert.equal(connectorFired, 0, "the downstream connector never fired on a null required emit");
    const open = await app.engine.searchUserTasks({ state: "CREATED" });
    const contract = open.find((t) => t.elementId?.startsWith("delivery-human-task__") && t.elementId?.endsWith("__contract"));
    assert.ok(contract, `the producer escalates AT its node on its __contract task, got ${JSON.stringify(open.map((t) => t.elementId))}`);

    // Resumable (the issue's manual unblock): a human/agent supplies the eventually-created PR on the
    // contract task; the subProcess output mapping republishes `open_pr` non-null and the connector runs.
    await app.engine.completeUserTask(contract.userTaskKey, { value: "owner/repo#42", humanOutcome: "completed" });
    await app.settle();
    assert.equal(connectorFired, 1, "resuming the contract escalation with the missing PR unblocks the downstream connector");
    const rows = await deliveryConnectorDispatches(app.db).find({ dedupe_key: "land-731" });
    assert.equal(rows.length, 1, "the connector fired exactly once after resume");
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the resumed producer's result reaches End");
  });

  test("#760 producer contract satisfied: an agent completing with an allowlisted status + its required emit passes the gate with NO __contract escalation and threads onward", async () => {
    const app = track(await boot(freshDir()));

    // The instance-15697 failure mode: the agent DID the work correctly and returned its required emit,
    // but self-reported an out-of-vocabulary `status` (e.g. "success") and so was wrongly parked on a
    // __contract escalation — because the terminal-status vocabulary lived ONLY in the gate. With #760
    // the vocabulary is auto-injected into the agent's appendPrompt (proven in the runner unit tests);
    // here we prove the gate's happy path: a status FROM `AGENT_TERMINAL_SUCCESS_STATUSES` ("opened")
    // WITH the required emit sails through — no escalation, the downstream connector fires.
    let agentFired = 0;
    await app.engine.registerWorker("senior:demo", async () => {
      agentFired++;
      return { status: "opened", pr: "owner/repo#99", summary: "PR opened and green." };
    });
    let connectorFired = 0;
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        connectorFired++;
        const vars = job.variables as Record<string, unknown>;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        // Mirror the real worker's fail-closed contract: an un-dedupable dispatch (no author key AND
        // no engine identity) throws rather than papering over it with a hardcoded fallback that would
        // mask a regression where the connector node stops seeding `dedupeKey`.
        if (!dedupeKey) throw new Error("connector stub: no dedupe key (author-supplied or graph-derived) available");
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e producer gate satisfied",
      nodes: [
        { id: "open", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "slack", payload: { pr: "open.pr" }, dedupeKey: "land-760" } },
      ],
      edges: [{ from: "open.pr", to: "land" }],
    };

    const run = await runDeliveryGraph(app.engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();

    // The producer satisfied its contract (allowlisted status + non-null required emit): NO __contract
    // escalation was raised, the downstream connector fired once, and the graph reached End.
    assert.equal(agentFired, 1, "the agent node's job fired and completed");
    const createdTasks = await app.engine.searchUserTasks({ state: "CREATED" });
    const contract = createdTasks.find((t) => t.elementId?.startsWith("delivery-human-task__") && t.elementId?.endsWith("__contract"));
    assert.ok(!contract, `an allowlisted status + required emit must NOT escalate, got ${JSON.stringify(createdTasks.map((t) => t.elementId))}`);
    assert.equal(connectorFired, 1, "the satisfied producer threads its result to the downstream connector");
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the satisfied producer's result reaches End");
  });

  test("#932 producer contract: an agent reporting status=completed with all required emits routes onward and NEVER reaches a human escalation", async () => {
    const app = track(await boot(freshDir()));

    // Issue #932's observed failure (nano-bpm#1337 → PR #1464 escalation 584376; nano-bpm#1463 →
    // PR #1476 escalation 599960): the agent FULLY delivered — required `pr` emit present, work done,
    // PR later merged — but self-reported the affirmative-completion alias `status: "completed"`,
    // which the #731 gate (accepting only `done`/`opened`/`skipped`) treated as a contract violation
    // and parked on a human "Continue" escalation. With the synonym allowlisted in the ONE canonical
    // vocabulary, the same result must sail through the gate: no __contract task, the downstream
    // connector fires, the graph reaches End.
    let agentFired = 0;
    await app.engine.registerWorker("senior:demo", async () => {
      agentFired++;
      return { status: "completed", pr: "owner/repo#100", summary: "Fully delivered; PR opened and green." };
    });
    let connectorFired = 0;
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        connectorFired++;
        const vars = job.variables as Record<string, unknown>;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) throw new Error("connector stub: no dedupe key (author-supplied or graph-derived) available");
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e producer gate completed synonym",
      nodes: [
        { id: "open", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "slack", payload: { pr: "open.pr" }, dedupeKey: "land-932" } },
      ],
      edges: [{ from: "open.pr", to: "land" }],
    };

    const run = await runDeliveryGraph(app.engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();

    // The `completed` report + all required emits is a terminal success: it routes ONWARD — no
    // producer-contract escalation (and no escalation of any kind), the connector fired once on the
    // real PR, and the graph reached End. A human is never in the loop.
    assert.equal(agentFired, 1, "the agent node's job fired and completed");
    const createdTasks = await app.engine.searchUserTasks({ state: "CREATED" });
    assert.deepEqual(
      createdTasks.map((t) => t.elementId),
      [],
      `a fully-delivered "completed" result must NEVER park a human task, got ${JSON.stringify(createdTasks.map((t) => t.elementId))}`,
    );
    assert.equal(connectorFired, 1, "the satisfied producer threads its result to the downstream connector");
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the completed producer's result reaches End");
  });

  test("#1014 adopt guard: an agent that ADOPTS a stale existing PR without pushing escalates AT the node instead of completing", async () => {
    const app = track(await boot(freshDir()));
    // Release run 60007: the idempotency preflight found a months-stale open PR, the agent returned it
    // UNCHANGED (`pushed: false`, zero commits) with a success status, and the node completed as if the
    // goal were met. The adopt guard in the producer gate must route this to the __contract escalation.
    let agentFired = 0;
    await app.engine.registerWorker("senior:demo", async () => {
      agentFired++;
      return { status: "opened", pr: "owner/repo#9", adopted: true, pushed: false, commits: 0, summary: "Adopted PR #9; it needs to be moved forward to ^0.99.1 before merging." };
    });
    let connectorFired = 0;
    await app.engine.registerWorker("pr.delivery-connector", async () => {
      connectorFired++;
      return { connectorOutcome: "delivered" };
    });
    const graph: DeliveryGraph = {
      name: "e2e adopt guard stale",
      nodes: [
        { id: "open", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "slack", payload: { pr: "open.pr" }, dedupeKey: "land-1014" } },
      ],
      edges: [{ from: "open.pr", to: "land" }],
    };
    const run = await runDeliveryGraph(app.engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();
    assert.equal(agentFired, 1, "the agent node's job fired and completed");
    const createdTasks = await app.engine.searchUserTasks({ state: "CREATED" });
    const contract = createdTasks.find((t) => t.elementId?.startsWith("delivery-human-task__") && t.elementId?.endsWith("__contract"));
    assert.ok(contract, `a stale adopted PR (pushed:false, no goalMet) must escalate, got ${JSON.stringify(createdTasks.map((t) => t.elementId))}`);
    assert.equal(connectorFired, 0, "the unmet goal never threads downstream");
    assert.ok(!reachedGraphEnd(app), "the node did NOT complete the graph");
  });

  test("#1014 adopt guard (fail closed): an adoption with `pushed` OMITTED and no goalMet escalates AT the node", async () => {
    const app = track(await boot(freshDir()));
    await app.engine.registerWorker("senior:demo", async () => ({ status: "opened", pr: "owner/repo#9", adopted: true, summary: "Adopted PR #9." }));
    let connectorFired = 0;
    await app.engine.registerWorker("pr.delivery-connector", async () => {
      connectorFired++;
      return { connectorOutcome: "delivered" };
    });
    const graph: DeliveryGraph = {
      name: "e2e adopt guard omitted pushed",
      nodes: [
        { id: "open", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "slack", payload: { pr: "open.pr" }, dedupeKey: "land-1014c" } },
      ],
      edges: [{ from: "open.pr", to: "land" }],
    };
    const run = await runDeliveryGraph(app.engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();
    const createdTasks = await app.engine.searchUserTasks({ state: "CREATED" });
    assert.ok(createdTasks.some((t) => t.elementId?.startsWith("delivery-human-task__") && t.elementId?.endsWith("__contract")), "an adoption without an affirmative push must escalate");
    assert.equal(connectorFired, 0, "the unproven adoption never threads downstream");
  });

  test("#1014 adopt guard: an adopted PR the agent affirms already meets the goal (goalMet:true) routes onward", async () => {
    const app = track(await boot(freshDir()));
    await app.engine.registerWorker("senior:demo", async () => ({ status: "opened", pr: "owner/repo#9", adopted: true, pushed: false, goalMet: true, summary: "Adopted PR #9; already pins the target." }));
    let connectorFired = 0;
    await app.engine.registerWorker("pr.delivery-connector", async () => {
      connectorFired++;
      return { connectorOutcome: "delivered" };
    });
    const graph: DeliveryGraph = {
      name: "e2e adopt guard met",
      nodes: [
        { id: "open", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "slack", payload: { pr: "open.pr" }, dedupeKey: "land-1014b" } },
      ],
      edges: [{ from: "open.pr", to: "land" }],
    };
    const run = await runDeliveryGraph(app.engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();
    const createdTasks = await app.engine.searchUserTasks({ state: "CREATED" });
    assert.deepEqual(createdTasks.map((t) => t.elementId), [], "a goal-meeting adoption never parks a human task");
    assert.equal(connectorFired, 1, "the adopted PR threads downstream");
  });

  test("#1014 adopt guard: an adoption that pushed but reports goalMet:false escalates AT the node (goal check independent of staleness)", async () => {
    const app = track(await boot(freshDir()));
    await app.engine.registerWorker("senior:demo", async () => ({ status: "opened", pr: "owner/repo#9", adopted: true, pushed: true, goalMet: false, summary: "Adopted PR #9; pushed, goal not met." }));
    let connectorFired = 0;
    await app.engine.registerWorker("pr.delivery-connector", async () => {
      connectorFired++;
      return { connectorOutcome: "delivered" };
    });
    const graph: DeliveryGraph = {
      name: "e2e adopt guard goal unmet",
      nodes: [
        { id: "open", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "slack", payload: { pr: "open.pr" }, dedupeKey: "land-1014d" } },
      ],
      edges: [{ from: "open.pr", to: "land" }],
    };
    const run = await runDeliveryGraph(app.engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();
    const createdTasks = await app.engine.searchUserTasks({ state: "CREATED" });
    assert.ok(createdTasks.some((t) => t.elementId?.startsWith("delivery-human-task__") && t.elementId?.endsWith("__contract")), "goalMet:false must escalate even with an affirmative push");
    assert.ok(!reachedGraphEnd(app), "the unmet goal never reaches End");
    assert.equal(connectorFired, 0, "the unmet goal never threads downstream");
  });

  test("resume never double-fires: an at-least-once redelivery of the connector dedupes", async () => {
    const app = track(await boot(freshDir()));
    // The connector fired once above's-style; here prove the idempotency directly against the ledger a
    // resumed graph shares. First dispatch delivers; a redelivery of the SAME dispatch (the resume) is
    // deduped and the durable ledger still holds exactly ONE row — the side effect never re-fires.
    const first = await dispatchConnector(app.db, { dedupeKey: "resume-1", target: "slack" }, new Date().toISOString());
    assert.equal(first.connectorOutcome, "delivered");
    const replay = await dispatchConnector(app.db, { dedupeKey: "resume-1", target: "slack" }, new Date().toISOString());
    assert.equal(replay.connectorOutcome, "deduped", "a resume redelivery dedupes");
    assert.equal((await deliveryConnectorDispatches(app.db).find({ dedupe_key: "resume-1" })).length, 1, "exactly one durable dispatch");
  });

  test("concurrency-correctness: an unrelated human completion does not falsely resolve a parked wait", async () => {
    const app = track(await boot(freshDir()));
    // Two independent parallel branches: a NEVER-GREEN wait, and an unrelated human. The wait polls its
    // own `false` target (never ready) — there is NO shared correlation an unrelated event could trip.
    const graph: DeliveryGraph = {
      name: "e2e concurrency",
      nodes: [
        { id: "gate", kind: "wait", wait: { kind: "command", target: "false", poll: { everyMs: 5, backoff: "fixed" } } },
        { id: "side", kind: "human", emits: [{ name: "ok", type: "string" }] },
      ],
      edges: [],
    };
    const run = await runDeliveryGraph(app.engine, graph, { probeTimeout: "PT2S", probePollEvery: "PT1S", escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();

    // Complete the UNRELATED human node — an upstream event with no edge to the wait.
    const open = await app.engine.searchUserTasks({ state: "CREATED" });
    const side = open.find((t) => t.elementId === DELIVERY_HUMAN_ELEMENT);
    assert.ok(side, "the unrelated human task is open");
    await app.engine.completeUserTask(side.userTaskKey, { value: "done", humanOutcome: "completed" });
    await app.settle();

    // The wait polls `false` — it can NEVER resolve as ready, so completing the unrelated human could
    // not trip it: the graph never reaches End (the wait never released its "ready" branch). Instead the
    // wait is BOUNDED — its poll budget elapses and it escalates onto a human-completable task, parking
    // for a human rather than silently wedging or falsely resolving.
    assert.ok(!reachedGraphEnd(app), "the wait branch never falsely resolves to End");
    await app.advanceTime(2_100);
    const esc = (await app.engine.searchUserTasks({ state: "CREATED" })).filter((t) => t.elementId !== undefined && isDeliveryEscalationTwin(t.elementId));
    assert.ok(
      esc.length >= 1,
      `the parked wait escalates (bounded), never falsely resolved by the unrelated event, got ${JSON.stringify((await app.engine.searchUserTasks({ state: "CREATED" })).map((t) => t.elementId))}`,
    );
  });

  test("#872 timeout escalation value BINDS the node's emit: a timed-out agent, unstuck with `value`, threads that value downstream (not null)", async () => {
    const app = track(await boot(freshDir()));

    // The instance-216710 failure mode: an agent node that owes a required `pr` emit TIMES OUT (its job
    // never completes). Its bounded `=nodeTimeout` boundary fires and parks the node on its `__esc`
    // timeout escalation. A human/agent unsticks it by supplying the eventually-created PR as `value`.
    // Before #872 the `__esc` had NO resume output mapping, so completing it published `open_pr = null`
    // — the downstream connector then bound `pr = null`. The fix makes the timeout `__esc` resumable:
    // `value` maps onto the node's emit-source var and the subProcess republishes `open_pr` non-null.
    // We deliberately DO NOT register `senior:demo`, so the agent job parks and only the timer fires.
    let connectorBoundFacts: unknown;
    let connectorFired = 0;
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        connectorFired++;
        const vars = job.variables as Record<string, unknown>;
        connectorBoundFacts = vars.boundFacts;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) throw new Error("connector stub: no dedupe key (author-supplied or graph-derived) available");
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e timeout escalation binds emit",
      nodes: [
        { id: "open", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "slack", payload: { pr: "open.pr" }, dedupeKey: "land-872a" } },
      ],
      edges: [{ from: "open.pr", to: "land" }],
    };

    const run = await runDeliveryGraph(app.engine, graph, { nodeTimeout: "PT2S", escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();

    // The job never completed (no worker) and the timer has not elapsed: no escalation yet, no End.
    assert.ok(
      (await app.engine.searchUserTasks({ state: "CREATED" })).every((t) => !t.elementId?.endsWith("__esc")),
      "the timeout escalation has not fired before the SLA elapses",
    );

    // Issue #1016: the work SLA is activation-anchored — record the parked job's activation (the
    // poller's role; the testkit runs no poll loop) so the elapsed budget escalates.
    await activateParkedAgentJob(app, run.handle.processInstanceKey, "senior:demo");

    // Elapse the node SLA → the `=nodeTimeout` boundary fires and parks the node on its timeout `__esc`.
    await advanceUntilEscalated(app, 10_000);
    const esc = (await app.engine.searchUserTasks({ state: "CREATED" })).find((t) => t.elementId?.endsWith("__esc"));
    assert.ok(esc, "the timed-out agent parks on its timeout escalation task");
    assert.equal(connectorFired, 0, "the downstream connector has not fired before the escalation resolves");

    // Unstick it with the missing PR as `value` — the #872 resume output must bind `open_pr` to it.
    await app.engine.completeUserTask(esc.userTaskKey, { value: "owner/repo#872", humanOutcome: "completed" });
    await app.settle();

    assert.equal(connectorFired, 1, "resuming the timeout escalation with `value` unblocks the downstream connector");
    assert.deepEqual(
      connectorBoundFacts,
      [{ from: "open", name: "pr", value: "owner/repo#872" }],
      "the escalation `value` binds the node's `pr` emit and late-binds downstream (NOT null)",
    );
    const rows = await deliveryConnectorDispatches(app.db).find({ dedupe_key: "land-872a" });
    assert.equal(rows.length, 1, "the connector fired exactly once after the resume");
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the resumed node's result reaches End");
  });

  test("#876 review: a timeout escalation resumed with a MISSING or MALFORMED value re-parks (validated), never threads null/garbage downstream", async () => {
    const app = track(await boot(freshDir()));

    // PR #876 review finding: the resumable timeout `__esc` mapped the form's optional `value`
    // straight onto the emit-source var, so completing it with `{}` (or a malformed value) released
    // the downstream consumer with a null/invalid fact. The fix routes the resume through a
    // validation gateway: the task re-publishes to a scratch var, and a per-required-emit FEEL
    // condition binds the emit-source var ONLY when the value is present and type-valid — otherwise
    // the node loops back onto a fresh escalation task (fail closed).
    let connectorFired = 0;
    let connectorBoundFacts: unknown;
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        connectorFired++;
        const vars = job.variables as Record<string, unknown>;
        connectorBoundFacts = vars.boundFacts;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) throw new Error("connector stub: no dedupe key (author-supplied or graph-derived) available");
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e resume validation",
      nodes: [
        { id: "open", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "slack", payload: { pr: "open.pr" }, dedupeKey: "land-876v" } },
      ],
      edges: [{ from: "open.pr", to: "land" }],
    };

    // `senior:demo` is never registered, so the node parks and only its SLA timer fires.
    const run = await runDeliveryGraph(app.engine, graph, { nodeTimeout: "PT2S", escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();
    // Issue #1016: activation-anchored work SLA — record the parked job's activation (the poller's
    // role; the testkit runs no poll loop) so the elapsed budget escalates.
    await activateParkedAgentJob(app, run.handle.processInstanceKey, "senior:demo");
    await advanceUntilEscalated(app, 10_000);
    const esc = (await app.engine.searchUserTasks({ state: "CREATED" })).find((t) => t.elementId?.endsWith("__esc"));
    assert.ok(esc, "the timed-out agent parks on its timeout escalation task");

    // (a) Resume with NO value — the missing required `pr` emit must NOT release downstream.
    await app.engine.completeUserTask(esc.userTaskKey, { humanOutcome: "completed" });
    await app.settle();
    assert.equal(connectorFired, 0, "a value-less resume never fires the downstream connector");
    assert.ok(!reachedGraphEnd(app), "a value-less resume never reaches End");
    const reparked = await waitForEsc(app);
    assert.ok(reparked, "the invalid resume loops back onto a fresh escalation task (fail closed)");

    // (b) Resume with a MALFORMED `pr` value — same fail-closed re-park.
    await app.engine.completeUserTask(reparked.userTaskKey, { value: "not-a-pr-key", humanOutcome: "completed" });
    await app.settle();
    assert.equal(connectorFired, 0, "a malformed resume value never fires the downstream connector");
    const reparked2 = await waitForEsc(app);
    assert.ok(reparked2, "the malformed resume loops back onto a fresh escalation task");

    // (c) Resume with a VALID `pr` value — the gate binds the emit-source var and releases downstream.
    await app.engine.completeUserTask(reparked2.userTaskKey, { value: "owner/repo#876", humanOutcome: "completed" });
    await app.settle();
    assert.equal(connectorFired, 1, "a valid resume value unblocks the downstream connector");
    assert.deepEqual(connectorBoundFacts, [{ from: "open", name: "pr", value: "owner/repo#876" }], "the validated value late-binds downstream");
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the validated resume reaches End");
  });

  test("#876 round-4 'Previously missed': a timeout escalation resumed with a canonical GitHub PR URL binds (the pr grammar aligns with parsePr)", async () => {
    const app = track(await boot(freshDir()));

    // The resume FEEL `pr` branch must accept what `parsePr` accepts — a canonical GitHub PR URL
    // (`https://github.com/owner/repo/pull/N`) in addition to the `owner/repo#N` shorthand — or a
    // timed-out node cannot be resumed with the URL form its normal completion path produces. The
    // bound value is threaded verbatim (the escalation binds the raw `value`), so the URL lands as-is.
    let connectorBoundFacts: unknown;
    let connectorFired = 0;
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        connectorFired++;
        const vars = job.variables as Record<string, unknown>;
        connectorBoundFacts = vars.boundFacts;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) throw new Error("connector stub: no dedupe key (author-supplied or graph-derived) available");
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e resume pr url",
      nodes: [
        { id: "open", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "slack", payload: { pr: "open.pr" }, dedupeKey: "land-876url" } },
      ],
      edges: [{ from: "open.pr", to: "land" }],
    };

    const run = await runDeliveryGraph(app.engine, graph, { nodeTimeout: "PT2S", escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();
    // Issue #1016: activation-anchored work SLA — record the parked job's activation (the poller's
    // role; the testkit runs no poll loop) so the elapsed budget escalates.
    await activateParkedAgentJob(app, run.handle.processInstanceKey, "senior:demo");
    await advanceUntilEscalated(app, 10_000);
    const esc = (await app.engine.searchUserTasks({ state: "CREATED" })).find((t) => t.elementId?.endsWith("__esc"));
    assert.ok(esc, "the timed-out agent parks on its timeout escalation task");

    // Resume with a canonical GitHub PR URL — the aligned pr grammar must accept it (no re-park).
    await app.engine.completeUserTask(esc.userTaskKey, { value: "https://github.com/owner/repo/pull/876", humanOutcome: "completed" });
    await app.settle();
    assert.equal(connectorFired, 1, "a canonical GitHub PR URL resume unblocks the downstream connector");
    assert.deepEqual(
      connectorBoundFacts,
      [{ from: "open", name: "pr", value: "https://github.com/owner/repo/pull/876" }],
      "the canonical PR URL late-binds downstream verbatim",
    );
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the PR-URL resume reaches End");
  });

  test("#876 round-4 review: a timeout escalation resumed with a MIXED-CASE GitHub PR URL binds (the pr grammar is case-insensitive like parsePr's /i)", async () => {
    const app = track(await boot(freshDir()));

    // parsePr matches the PR URL with the `/i` flag, so a mixed-case host/scheme
    // (`https://GitHub.com/...`, `HTTPS://...`) the NORMAL completion path accepts must ALSO resume a
    // timed-out node — before the fix the resume FEEL matched case-sensitively and REJECTED it, re-
    // parking a legitimate value (fail-closed on a value the canonical path takes). The bound value
    // stays verbatim (only the accept/reject test folds to lower case).
    let connectorBoundFacts: unknown;
    let connectorFired = 0;
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        connectorFired++;
        const vars = job.variables as Record<string, unknown>;
        connectorBoundFacts = vars.boundFacts;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) throw new Error("connector stub: no dedupe key (author-supplied or graph-derived) available");
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e resume mixed-case pr url",
      nodes: [
        { id: "open", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "slack", payload: { pr: "open.pr" }, dedupeKey: "land-876mixed" } },
      ],
      edges: [{ from: "open.pr", to: "land" }],
    };

    const run = await runDeliveryGraph(app.engine, graph, { nodeTimeout: "PT2S", escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();
    // Issue #1016: activation-anchored work SLA — record the parked job's activation (the poller's
    // role; the testkit runs no poll loop) so the elapsed budget escalates.
    await activateParkedAgentJob(app, run.handle.processInstanceKey, "senior:demo");
    await advanceUntilEscalated(app, 10_000);
    const esc = (await app.engine.searchUserTasks({ state: "CREATED" })).find((t) => t.elementId?.endsWith("__esc"));
    assert.ok(esc, "the timed-out agent parks on its timeout escalation task");

    // Resume with a MIXED-CASE host + uppercase scheme — the case-insensitive pr grammar must accept it.
    const mixed = "HTTPS://GitHub.com/owner/repo/pull/876";
    await app.engine.completeUserTask(esc.userTaskKey, { value: mixed, humanOutcome: "completed" });
    await app.settle();
    assert.equal(connectorFired, 1, "a mixed-case GitHub PR URL resume unblocks the downstream connector");
    assert.deepEqual(
      connectorBoundFacts,
      [{ from: "open", name: "pr", value: mixed }],
      "the mixed-case PR URL late-binds downstream VERBATIM (only the accept test folds to lower case)",
    );
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the mixed-case PR-URL resume reaches End");
  });

  test("#876 round-4 'Previously missed': a timeout escalation resumed with a SCOPED artifact binds (the artifact grammar aligns with coerceFactValue)", async () => {
    const app = track(await boot(freshDir()));

    // The resume FEEL `artifact` branch must accept what `coerceFactValue` accepts — a SCOPED package
    // handle (`@nanobpm/urban@0.54.0`, split on the LAST `@`) — not just an unscoped `pkg@version`.
    let connectorBoundFacts: unknown;
    let connectorFired = 0;
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        connectorFired++;
        const vars = job.variables as Record<string, unknown>;
        connectorBoundFacts = vars.boundFacts;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) throw new Error("connector stub: no dedupe key (author-supplied or graph-derived) available");
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e resume scoped artifact",
      nodes: [
        { id: "pub", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "artifactRef", type: "artifact" }] },
        { id: "land", kind: "connector", connector: { target: "slack", payload: { a: "pub.artifactRef" }, dedupeKey: "land-876art" } },
      ],
      edges: [{ from: "pub.artifactRef", to: "land" }],
    };

    const run = await runDeliveryGraph(app.engine, graph, { nodeTimeout: "PT2S", escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();
    // Issue #1016: activation-anchored work SLA — record the parked job's activation (the poller's
    // role; the testkit runs no poll loop) so the elapsed budget escalates.
    await activateParkedAgentJob(app, run.handle.processInstanceKey, "senior:demo");
    await advanceUntilEscalated(app, 10_000);
    const esc = (await app.engine.searchUserTasks({ state: "CREATED" })).find((t) => t.elementId?.endsWith("__esc"));
    assert.ok(esc, "the timed-out agent parks on its timeout escalation task");

    // Resume with a SCOPED artifact handle — the aligned artifact grammar must accept it (no re-park).
    await app.engine.completeUserTask(esc.userTaskKey, { value: "@nanobpm/urban@0.54.0", humanOutcome: "completed" });
    await app.settle();
    assert.equal(connectorFired, 1, "a scoped artifact resume unblocks the downstream connector");
    assert.deepEqual(
      connectorBoundFacts,
      [{ from: "pub", name: "artifactRef", value: "@nanobpm/urban@0.54.0" }],
      "the scoped artifact late-binds downstream verbatim",
    );
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the scoped-artifact resume reaches End");
  });

  test("#876 round-4 review: a declared emit named to the OLD flag string does NOT collide with the namespaced resume-valid flag", async () => {
    const app = track(await boot(freshDir()));

    // The pre-fix flag (`<esc>__resumeValid`) was a legal fact name, so a node declaring an emit of
    // that exact name shared ONE variable between the recovered fact value and the boolean flag — a
    // valid resume published `true` instead of the supplied value. The `__flag__` marker namespaces the
    // flag, so a node whose single emit is named to the OLD flag string now binds the fact under its
    // own name AND routes on a DISTINCT flag var — the resume releases the real value downstream.
    const collisionName = "delivery_human_task__open__esc__resumeValid";
    let connectorBoundFacts: unknown;
    let connectorFired = 0;
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        connectorFired++;
        const vars = job.variables as Record<string, unknown>;
        connectorBoundFacts = vars.boundFacts;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) throw new Error("connector stub: no dedupe key (author-supplied or graph-derived) available");
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e resume flag namespace",
      nodes: [
        { id: "open", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: collisionName, type: "string" }] },
        { id: "land", kind: "connector", connector: { target: "slack", payload: { v: `open.${collisionName}` }, dedupeKey: "land-876ns" } },
      ],
      edges: [{ from: `open.${collisionName}`, to: "land" }],
    };

    const run = await runDeliveryGraph(app.engine, graph, { nodeTimeout: "PT2S", escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();
    // Issue #1016: activation-anchored work SLA — record the parked job's activation (the poller's
    // role; the testkit runs no poll loop) so the elapsed budget escalates.
    await activateParkedAgentJob(app, run.handle.processInstanceKey, "senior:demo");
    await advanceUntilEscalated(app, 10_000);
    const esc = (await app.engine.searchUserTasks({ state: "CREATED" })).find((t) => t.elementId?.endsWith("__esc"));
    assert.ok(esc, "the timed-out agent parks on its timeout escalation task");

    // Resume with a real string value. Before the namespacing fix the flag and the fact shared one
    // variable, so the gate would read the flag as the value (or vice versa); now the value binds the
    // fact and the DISTINCT flag routes the resume — the real value releases downstream.
    await app.engine.completeUserTask(esc.userTaskKey, { value: "the-real-value", humanOutcome: "completed" });
    await app.settle();
    assert.equal(connectorFired, 1, "a valid resume on a colliding-named emit still unblocks the downstream connector");
    assert.deepEqual(
      connectorBoundFacts,
      [{ from: "open", name: collisionName, value: "the-real-value" }],
      "the supplied value binds the emit (NOT the boolean flag) despite the collision-shaped name",
    );
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the namespaced-flag resume reaches End");
  });

  test("#872 a wait gate whose target resolves to NULL fails closed: it does NOT pass through, it parks and escalates", async () => {
    const app = track(await boot(freshDir()));

    // The instance-216710 downstream failure: a `wait` gate late-binds its probe `target` from an
    // upstream emit (`up.cmd`). When that upstream fact resolves to NULL, the compiler leaves the
    // authored `<node>.<fact>` reference in place rather than rewriting it to a real handle. Before
    // #872 that null/fact-ref target threaded through as if the gate were satisfiable (it passed
    // through / incidented). The fix makes the readiness worker fail CLOSED on an unresolved target, so
    // the gate stays parked and escalates on its bounded timeout. The upstream here is a CONNECTOR
    // (no producer-contract gate), so its null emit is not caught upstream and genuinely reaches the gate.
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        const vars = job.variables as Record<string, unknown>;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) throw new Error("connector stub: no dedupe key (author-supplied or graph-derived) available");
        // Return the dispatch outcome only — it NEVER sets `cmd`, so the node's `cmd` emit is null.
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e null wait target fails closed",
      nodes: [
        { id: "up", kind: "connector", connector: { target: "noop", dedupeKey: "up-872b" }, emits: [{ name: "cmd", type: "string" }] },
        { id: "w", kind: "wait", wait: { kind: "command", target: "up.cmd", poll: { everyMs: 5, backoff: "fixed" } } },
      ],
      edges: [{ from: "up.cmd", to: "w" }],
    };

    const run = await runDeliveryGraph(app.engine, graph, { probeTimeout: "PT2S", probePollEvery: "PT1S", escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();

    // The upstream connector completed (no gate), threading `up_cmd = null`. Because the fact resolved
    // to null, the compiler writes a literal `null` into the wait probe's `target` (it does NOT preserve
    // the authored `up.cmd` fact-reference), so the worker receives a null target → fails closed → the
    // gate NEVER resolves to ready.
    assert.ok(!reachedGraphEnd(app), "a gate with a null target must NOT pass through to End");

    // Bounded, not wedged: the gate escalates once its poll budget elapses.
    await app.advanceTime(2_100);
    const esc = (await app.engine.searchUserTasks({ state: "CREATED" })).filter((t) => t.elementId?.includes("__esc"));
    assert.ok(esc.length >= 1, `the unresolved-target gate escalates (bounded), got ${JSON.stringify((await app.engine.searchUserTasks({ state: "CREATED" })).map((t) => t.elementId))}`);
  });

  test("#1028 a SKIPPED agent (no PR) lets its converge-merge connector and pr wait complete as skipped — no incident, no escalation, the run ends", async () => {
    const app = track(await boot(freshDir()));

    // A real delivery-run shape: the agent's idempotency preflight found the work already done,
    // so it reports `status: "skipped"` and opens no PR. The REAL connector and readiness-probe workers
    // (manifest-registered) must treat the skipped producer's null `pr` as "nothing to do" — not fail
    // closed into a JOB_NO_RETRIES incident, nor poll a null target until the gate times out.
    await app.engine.registerWorker("senior:demo", async () => ({ status: "skipped", summary: "already fixed on main", pr: null }));

    const graph: DeliveryGraph = {
      name: "e2e skipped agent",
      nodes: [
        { id: "open-1", kind: "agent", agent: { jobType: "senior:demo" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "converge-merge", payload: { pr: "open-1.pr" } } },
        { id: "merged", kind: "wait", wait: { kind: "pr", target: "open-1.pr", match: { prState: "merged" }, poll: { everyMs: 5, backoff: "fixed" } } },
      ],
      edges: [
        { from: "open-1.pr", to: "land" },
        { from: "open-1.pr", to: "merged" },
        { from: "land", to: "merged" },
      ],
    };

    const run = await runDeliveryGraph(app.engine, graph, { probeTimeout: "PT2S", probePollEvery: "PT1S", escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();

    const tasks = await app.engine.searchUserTasks({ state: "CREATED" });
    assert.deepEqual(tasks.map((t) => t.elementId), [], "no escalation for a skipped producer's downstream nodes");
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the run ends normally");
    assert.equal((await deliveryConnectorDispatches(app.db).all()).length, 0, "the skipped connector enrolled nothing");
  });

  test("#1016 the REAL SLA check measures elapsed work on the injected clock: within budget it does NOT escalate", async () => {
    const app = track(await boot(freshDir()));
    const graph: DeliveryGraph = {
      name: "e2e sla within budget",
      nodes: [{ id: "solo", kind: "agent", agent: { jobType: "senior:within-budget" } }],
      edges: [],
    };
    const run = await runDeliveryGraph(app.engine, graph, { nodeTimeout: "PT2S", escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();
    const escalated = async (): Promise<boolean> =>
      (await app.engine.searchUserTasks({ state: "CREATED" })).some((t) => t.elementId?.endsWith("__esc"));

    // Activate 1s in, so the check that runs next sees only ~1s of work — inside the PT2S budget.
    // (A wall-clock `now` in the check would see decades elapsed and escalate here.)
    await app.advanceTime(1_000);
    await activateParkedAgentJob(app, run.handle.processInstanceKey, "senior:within-budget");
    await app.advanceTime(1_100);
    await app.settle();
    assert.equal(await escalated(), false, "a job still within its work budget since activation must NOT escalate");

    // The next check (t=4s) sees ~3s since activation — past budget → escalates.
    await advanceUntilEscalated(app, 10_000);
    await app.settle();
    assert.equal(await escalated(), true, "once the work budget since activation elapses, the check escalates");
  });

  test("#872 a node released with NO per-node timeout gets the default SLA — not a zero-length timer that fires instantly", async () => {
    const app = track(await boot(freshDir()));

    // The instance-216710 third failure: nodes released with `nodeTimeout = null` fired their SLA
    // boundary almost immediately (~0.5s) — a null `=nodeTimeout` duration. The fix makes the
    // bounded-timeout ioMapping fall back to the run-level `runNodeTimeout` (then a `PT1H` literal). We
    // simulate the degenerate seed by nulling the node's per-node `timeout` in the prepared inputs, then
    // deploy + start manually. If the bug were present the `__esc` would appear during `settle()` (an
    // instant timer); with the fallback the node waits the real `runNodeTimeout` SLA first.
    await app.engine.registerWorker("senior:demo", async () => ({}));

    const graph: DeliveryGraph = {
      name: "e2e null nodeTimeout default SLA",
      nodes: [{ id: "solo", kind: "agent", agent: { jobType: "never-registered-so-it-parks" } }],
      edges: [],
    };

    // Run-level SLA PT2S → `runNodeTimeout`. Null the per-node timeout to drive the fallback path.
    const prep = await prepareDeliveryGraph(graph, { nodeTimeout: "PT2S", repoless: true });
    assert.ok(prep.ok, `prepare should succeed, got ${JSON.stringify(prep)}`);
    const { processDefinitionId, bpmn, nodeInputs, runKey, runNodeTimeout } = prep.prepared;
    const agentElement = Object.keys(nodeInputs).find((el) => "jobType" in (nodeInputs[el] as Record<string, unknown>));
    assert.ok(agentElement, "the agent node's element input exists");
    (nodeInputs[agentElement] as Record<string, unknown>).timeout = null;

    await app.engine.deployResources([{ name: `${processDefinitionId}.bpmn`, content: bpmn, contentType: "application/xml" }]);
    const inst = await app.engine.createInstance({ processDefinitionId, variables: { nodeInputs, runKey, runNodeTimeout } });
    // The agent job type is never registered, so the node parks on its service task awaiting the timer.
    await app.settle();

    // A null per-node timeout must NOT fire a zero-length timer: with the fallback the SLA is PT2S, so
    // no escalation yet. (Pre-fix, the `=nodeTimeout` null duration fires here during settle.)
    assert.ok(
      (await app.engine.searchUserTasks({ state: "CREATED" })).every((t) => !t.elementId?.endsWith("__esc")),
      "a null per-node timeout must fall back to the default SLA, NOT fire the boundary instantly",
    );

    // Issue #1016: activation-anchored work SLA — record the parked job's activation (the poller's
    // role; the testkit runs no poll loop) so the elapsed budget escalates.
    await activateParkedAgentJob(app, inst.processInstanceKey, "never-registered-so-it-parks");

    // Elapse the fallback SLA → the boundary fires exactly as a real PT2S timer would.
    await advanceUntilEscalated(app, 10_000);
    const esc = (await app.engine.searchUserTasks({ state: "CREATED" })).filter((t) => t.elementId?.endsWith("__esc"));
    assert.ok(esc.length >= 1, `the fallback SLA eventually escalates the parked node, got ${JSON.stringify((await app.engine.searchUserTasks({ state: "CREATED" })).map((t) => t.elementId))}`);
  });

  test("#872 a legacy instance with BOTH timeouts absent falls back to the literal PT1H default — not a zero-length timer", async () => {
    const app = track(await boot(freshDir()));

    // Covers the FINAL `else PT1H` branch of the bounded-timeout ioMapping, the compatibility path for
    // legacy / hand-seeded instances that predate the runner seeding `runNodeTimeout`. The prior test
    // seeds `runNodeTimeout` (PT2S), so it only exercises the run-level fallback; here we null the
    // per-node timeout AND omit `runNodeTimeout` from the instance entirely, so `=nodeTimeout` resolves
    // to the literal `DELIVERY_NODE_DEFAULT_TIMEOUT` (PT1H). If the literal default did not apply, a null
    // duration would fire the boundary timer instantly during `settle()`.
    await app.engine.registerWorker("senior:demo", async () => ({}));

    const graph: DeliveryGraph = {
      name: "e2e absent timeouts default PT1H SLA",
      nodes: [{ id: "solo", kind: "agent", agent: { jobType: "never-registered-so-it-parks" } }],
      edges: [],
    };

    const prep = await prepareDeliveryGraph(graph, { nodeTimeout: "PT2S", repoless: true });
    assert.ok(prep.ok, `prepare should succeed, got ${JSON.stringify(prep)}`);
    const { processDefinitionId, bpmn, nodeInputs, runKey } = prep.prepared;
    const agentElement = Object.keys(nodeInputs).find((el) => "jobType" in (nodeInputs[el] as Record<string, unknown>));
    assert.ok(agentElement, "the agent node's element input exists");
    (nodeInputs[agentElement] as Record<string, unknown>).timeout = null;

    await app.engine.deployResources([{ name: `${processDefinitionId}.bpmn`, content: bpmn, contentType: "application/xml" }]);
    // Deliberately OMIT `runNodeTimeout` to model a legacy/hand-seeded instance — so neither the per-node
    // nor the run-level source is defined and the FEEL falls to the literal PT1H.
    const inst = await app.engine.createInstance({ processDefinitionId, variables: { nodeInputs, runKey } });
    await app.settle();

    // Both timeout sources absent must NOT fire a zero-length timer: with the literal PT1H default there
    // is no escalation yet. (Pre-fix, the `=nodeTimeout` null duration fired here during settle.)
    assert.ok(
      (await app.engine.searchUserTasks({ state: "CREATED" })).every((t) => !t.elementId?.endsWith("__esc")),
      "both timeouts absent must fall back to the literal PT1H default, NOT fire the boundary instantly",
    );

    // Not fired well before PT1H either (a real hour-long SLA, not an almost-instant timer).
    await app.advanceTime(2_100);
    assert.ok(
      (await app.engine.searchUserTasks({ state: "CREATED" })).every((t) => !t.elementId?.endsWith("__esc")),
      "the literal default is a real PT1H SLA — it has not fired a couple of seconds in",
    );

    // Issue #1016: activation-anchored work SLA — record the parked job's activation (the poller's
    // role; the testkit runs no poll loop) so the elapsed budget escalates. Seeded AFTER the "not
    // fired early" probe above: the check cadence is the run-level PT2S, so an already-activated job
    // would escalate on the first check — long before the PT1H budget this test proves is in force.
    await activateParkedAgentJob(app, inst.processInstanceKey, "never-registered-so-it-parks");

    // Elapse past the literal PT1H → the boundary fires exactly as a real hour-long timer would.
    await app.advanceTime(3_600_000 - 5_000);
    assert.ok(
      (await app.engine.searchUserTasks({ state: "CREATED" })).every((t) => !t.elementId?.endsWith("__esc")),
      "still within the PT1H work budget since activation — no escalation yet",
    );
    await advanceUntilEscalated(app, 15_000);
    const esc = (await app.engine.searchUserTasks({ state: "CREATED" })).filter((t) => t.elementId?.endsWith("__esc"));
    assert.ok(esc.length >= 1, `the literal PT1H default eventually escalates the parked node, got ${JSON.stringify((await app.engine.searchUserTasks({ state: "CREATED" })).map((t) => t.elementId))}`);
  });

  test("#962 the converge+merge policy LOWERS to a real enrollment: the node's PR is enrolled with merge requested, no explicit connector authored", async () => {
    const app = track(await boot(freshDir()));

    // The production `staged-dfc122d107e9f86e` wedge: a `converge: true, merge: true` agent node completed
    // and bound its `pr`, yet NOTHING enrolled the PR — the flags validated but were never lowered into
    // a convergence enrollment. The fix lowers them to an in-body `pr.delivery-connector` task seated
    // after the producer-contract gate, driving the SAME dispatch path an authored `connector[
    // converge-merge]` node uses. This graph carries NO explicit connector node — the enrollment must
    // fire from the flags alone.
    let agentFired = 0;
    await app.engine.registerWorker("senior:demo", async () => {
      agentFired++;
      return { status: "opened", pr: "owner/repo#77", summary: "PR opened." };
    });
    // Observe the enrollment through the REAL connector dispatch path (the same observer-stub the
    // canonical-shape tests use): it must receive the lowered `converge-merge` target, the node's own
    // `pr` as `payload.pr`, and the run-unique `<runKey>:<element>:enrollment` dedupe key.
    const enrollments: { target: string; payload: unknown; dedupeKey: string; boundFacts: unknown }[] = [];
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        const vars = job.variables as Record<string, unknown>;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) throw new Error("connector stub: no dedupe key (author-supplied or graph-derived) available");
        enrollments.push({ target, payload, dedupeKey, boundFacts });
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e policy lowering",
      nodes: [
        { id: "impl", kind: "agent", agent: { jobType: "senior:demo", converge: true, merge: true }, emits: [{ name: "pr", type: "pr" }] },
      ],
      edges: [],
    };

    const run = await runDeliveryGraph(app.engine, graph, { runKey: "run-962-e2e", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();

    assert.equal(agentFired, 1, "the agent node's job fired once");
    // The lowered enrollment fired EXACTLY ONCE, after the contract gate passed, with the merge-requested
    // target and the node's own PR — no authored connector node involved.
    assert.equal(enrollments.length, 1, "the implied enrollment fired exactly once");
    assert.equal(enrollments[0].target, "converge-merge", "converge+merge lowers to the unit-level land target (merge requested)");
    assert.deepEqual(enrollments[0].payload, { pr: "owner/repo#77" }, "the enrollment binds the node's own pr as payload.pr");
    assert.equal(enrollments[0].dedupeKey, "run-962-e2e:n0:enrollment", "the enrollment dedupe key is the run-unique <runKey>:<element>:enrollment");
    assert.deepEqual(enrollments[0].boundFacts, [{ from: "impl", name: "pr", value: "owner/repo#77" }], "the self boundFacts entry carries the node's pr fact");
    // The dispatch ledger recorded the delivery under the run-unique key (at-most-once).
    const rows = await deliveryConnectorDispatches(app.db).find({ dedupe_key: "run-962-e2e:n0:enrollment" });
    assert.equal(rows.length, 1, "the enrollment was recorded in the dispatch ledger");
    assert.equal(rows[0].outcome, "delivered");
    assert.equal(rows[0].target, "converge-merge");
    // The node completed THROUGH the enrollment — the graph reached End.
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the policy-carrying node completed through its enrollment to End");
  });

  // #1029 review: the compiled FEEL must mirror `parsePr` — exact host (a spoofed `githubXcom` must NOT
  // normalise; single regex backslashes were consumed by the FEEL lexer into a wildcard `.`), case-
  // insensitive literals with owner/repo case preserved, leading zeros stripped, whitespace trimmed.
  for (const [label, raw, expected] of [
    ["a PR URL", "https://github.com/owner/repo/pull/1818", "owner/repo#1818"],
    ["a mixed-case URL", "HTTPS://WWW.GitHub.com/Owner/Repo/PULL/1818", "Owner/Repo#1818"],
    ["a leading-zero PR number", "https://github.com/Owner/Repo/pull/0018", "Owner/Repo#18"],
    ["whitespace-padded URL", "  https://github.com/owner/repo/pull/1818/files \n", "owner/repo#1818"],
    ["a spoofed host (verbatim, not normalised)", "https://githubXcom/owner/repo/pull/1818", "https://githubXcom/owner/repo/pull/1818"],
  ] as const) {
  test(`#1029 an agent node with converge+merge and NO declared emits threads its job's pr (${label}) to the enrollment`, async () => {
    const app = track(await boot(freshDir()));

    // The production graph ea02c3162926 wedge: five `converge: true, merge: true` agent nodes with NO
    // explicit `emits` opened PRs, yet every enroll step bound `pr: null` — the job result stayed
    // task-local because the agent task carries an output mapping (the contract gate), and the implied
    // `pr` was never propagated to the node scope the enrollment reads.
    await app.engine.registerWorker("senior:demo", async () => ({ status: "opened", pr: raw, summary: "PR opened." }));
    const enrollments: { payload: unknown; boundFacts: unknown }[] = [];
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        const vars = job.variables as Record<string, unknown>;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) throw new Error("connector stub: no dedupe key available");
        enrollments.push({ payload, boundFacts });
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e implied pr emit",
      nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:demo", converge: true, merge: true } }],
      edges: [],
    };
    const run = await runDeliveryGraph(app.engine, graph, { runKey: "run-1029-e2e", repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();

    assert.equal(enrollments.length, 1, "the implied enrollment fired exactly once");
    assert.deepEqual(enrollments[0].payload, { pr: expected }, "the enrollment binds the node's pr, normalised to owner/repo#N");
    assert.deepEqual(enrollments[0].boundFacts, [{ from: "impl", name: "pr", value: expected }], "the self boundFacts entry carries the node's pr fact");
    assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the node completed through its enrollment to End");
  });
  }

  test("#962 a converge-ONLY policy enrolls review-only (convergeOnly semantics), and a policy-less node enrolls nothing", async () => {
    const app = track(await boot(freshDir()));

    await app.engine.registerWorker("senior:demo", async () => ({ status: "opened", pr: "owner/repo#78" }));
    const targets: string[] = [];
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        const vars = job.variables as Record<string, unknown>;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) throw new Error("connector stub: no dedupe key available");
        targets.push(target);
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    const graph: DeliveryGraph = {
      name: "e2e converge-only policy",
      nodes: [
        { id: "impl", kind: "agent", agent: { jobType: "senior:demo", converge: true }, emits: [{ name: "pr", type: "pr" }] },
        { id: "chore", kind: "agent", agent: { jobType: "senior:demo" } },
      ],
      edges: [],
    };

    const run = await runDeliveryGraph(app.engine, graph, { repoless: true });
    assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
    await app.settle();

    // Exactly ONE enrollment fired — the converge-only node's — with the review-only target; the
    // policy-less `chore` node enrolled nothing.
    assert.deepEqual(targets, ["converge"], "only the policy-carrying node enrolls, with the review-only target");
    assert.ok(takenFlows(app).filter((f) => f.endsWith("->End")).length > 0, "both nodes completed to End");
  });

  test("#962 a contract-escalation RESUME that supplies the missing pr out of band is enrolled too (the policy survives the resume path)", async () => {
    const app = track(await boot(freshDir()));

    // The agent breaks its producer contract (no PR), parks on the __contract escalation, and a human
    // supplies the out-of-band PR on resume. The node's converge+merge policy must STILL enroll that
    // PR — the resume validation gate's valid branch routes through the lowered enrollment, not
    // straight to the node end.
    await app.engine.registerWorker("senior:demo", async () => ({ status: "blocked", summary: "could not open the PR" }));
    const enrollments: string[] = [];
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        const vars = job.variables as Record<string, unknown>;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) throw new Error("connector stub: no dedupe key available");
        enrollments.push(target);
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );

    // #1031: an edge out of a `merge: true` agent must target a merged-PR gate, so the required-emit
    // consumer now sits BEHIND `wait[pr, merged]`. A `pr` probe runs a real `gh pr view`, which this
    // suite's hermetic command-probe seam records as an escape — drive the gate through the seam
    // instead: answer ONLY the expected `gh` read for the resumed PR with a MERGED observation so the
    // gate resolves deterministically inside the drain fixpoint, and DELEGATE every other call to the
    // saved seam exec, so an unexpected command or HTTP probe still lands on the seam's escape ledger
    // and fails the suite teardown (PR #1033 review — an override that swallows non-matching calls
    // would mask a probe escape as a silent not-ready).
    const expectedPrView = prViewCommand("owner/repo", "88");
    const savedProbe = __setProbeExecForTest(undefined);
    __setProbeExecForTest({
      run(command: string, env: Record<string, string | undefined>): Promise<CommandResult> {
        if (command === expectedPrView) {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ state: "MERGED", mergedAt: "2026-11-23T00:00:00Z", mergeCommit: { oid: "deadbeef" } }),
            stderr: "",
          });
        }
        return savedProbe?.run(command, env) ?? Promise.reject(new Error("no probe exec installed"));
      },
      httpGet(url: string, headers: Record<string, string>) {
        return savedProbe?.httpGet(url, headers) ?? Promise.reject(new Error("no probe exec installed"));
      },
    });
    try {
      const graph: DeliveryGraph = {
        name: "e2e policy resume",
        nodes: [
          { id: "impl", kind: "agent", agent: { jobType: "senior:demo", converge: true, merge: true }, emits: [{ name: "pr", type: "pr" }] },
          { id: "landed", kind: "wait", wait: { kind: "pr", target: "impl.pr", match: { prState: "merged" } } },
          // The downstream consumer makes `pr` a REQUIRED emit (a fact-qualified edge is a required
          // data dependency), so the blocked producer (no PR) trips the contract gate and the resume
          // must supply it. It consumes only through the merged-PR gate (#1031).
          { id: "downstream", kind: "agent", agent: { jobType: "senior:demo" } },
        ],
        edges: [
          { from: "impl.pr", to: "landed" },
          { from: "landed", to: "downstream" },
        ],
      };

      const run = await runDeliveryGraph(app.engine, graph, { escalationSlaTimeout: "PT1H", probeTimeout: "PT2S", repoless: true });
      assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
      await app.settle();

      // The broken producer parked on its __contract escalation; nothing enrolled yet.
      const open = await app.engine.searchUserTasks({ state: "CREATED" });
      const contract = open.find((t) => t.elementId?.startsWith("delivery-human-task__") && t.elementId?.endsWith("__contract"));
      assert.ok(contract, `the broken producer parks on its contract escalation, got ${JSON.stringify(open.map((t) => t.elementId))}`);
      assert.equal(enrollments.length, 0, "no enrollment before the contract is met");

      // Resume with the out-of-band PR — the validated resume routes THROUGH the enrollment.
      await app.engine.completeUserTask(contract.userTaskKey, { value: "owner/repo#88", humanOutcome: "completed" });
      await app.settle();
      assert.deepEqual(enrollments, ["converge-merge"], "the resumed producer's PR is enrolled exactly like a first-pass one");
    } finally {
      __setProbeExecForTest(savedProbe);
    }
  });

  /** Observe the lowered #962 enrollment through the canonical connector dispatch path (the same
   * observer-stub shape the canonical-shape tests use), recording what the connector job received. */
  async function observeEnrollments(app: TestApp): Promise<{ target: string; dedupeKey: string; payload: unknown }[]> {
    const seen: { target: string; dedupeKey: string; payload: unknown }[] = [];
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        const vars = job.variables as Record<string, unknown>;
        const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
        const dedupeKey = connectorDedupeKey({
          dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
          processInstanceKey: job.processInstanceKey ?? null,
          elementId: job.elementId ?? null,
        });
        if (!dedupeKey) throw new Error("connector stub: no dedupe key available");
        seen.push({ target, dedupeKey, payload });
        return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
      },
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
    );
    return seen;
  }

  test("#962 an agent result carrying `target`/`dedupeKey` keys can NOT overwrite the enrollment config (PR #964 review)", async () => {
    const app = track(await boot(freshDir()));
    // `target`/`dedupeKey` are valid agent result/emit names. A subProcess-scoped config seed would be
    // clobbered by them — `target: "release"` sends the connector down its acknowledgement-only path
    // without enrolling. The enrollment task binds its config task-locally from nodeInputs instead.
    await app.engine.registerWorker("senior:demo", async () => ({ status: "opened", pr: "owner/repo#91", target: "release", dedupeKey: "hijacked" }));
    const seen = await observeEnrollments(app);
    const graph: DeliveryGraph = {
      name: "e2e emit collision",
      nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:demo", converge: true, merge: true }, emits: [{ name: "pr", type: "pr" }] }],
      edges: [],
    };
    const run = await runDeliveryGraph(app.engine, graph, { runKey: "run-962-collide", repoless: true });
    assert.ok(run.ok, JSON.stringify(run));
    await app.settle();
    assert.equal(seen.length, 1, "the enrollment fired once");
    assert.equal(seen[0].target, "converge-merge", "the agent's `target` result never reaches the enrollment");
    assert.equal(seen[0].dedupeKey, "run-962-collide:n0:enrollment", "the agent's `dedupeKey` result never reaches the enrollment");
  });

  test("#962 a validated TIMEOUT-escalation resume routes through the enrollment (PR #964 review)", async () => {
    const app = track(await boot(freshDir()));
    // No `senior:demo` worker for `impl`: its job never completes, so the node SLA fires the timeout
    // escalation. The operator supplies the PR on Continue — the policy must still enroll it.
    const seen = await observeEnrollments(app);
    // #1031: an edge out of a `merge: true` agent must target a merged-PR gate, so the required-emit
    // consumer sits BEHIND `wait[pr, merged]`. The gate's `pr` probe runs a real `gh pr view` — drive
    // ONLY the expected read for the resumed PR through the seam (a MERGED observation) so it resolves
    // deterministically inside the drain fixpoint, and DELEGATE every other call to the saved seam exec
    // so an unexpected probe still lands on the escape ledger and fails the suite teardown (same shape
    // as the contract-resume test above; PR #1033 review).
    const expectedPrView = prViewCommand("owner/repo", "92");
    const savedProbe = __setProbeExecForTest(undefined);
    __setProbeExecForTest({
      run(command: string, env: Record<string, string | undefined>): Promise<CommandResult> {
        if (command === expectedPrView) {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ state: "MERGED", mergedAt: "2026-11-23T00:00:00Z", mergeCommit: { oid: "deadbeef" } }),
            stderr: "",
          });
        }
        return savedProbe?.run(command, env) ?? Promise.reject(new Error("no probe exec installed"));
      },
      httpGet(url: string, headers: Record<string, string>) {
        return savedProbe?.httpGet(url, headers) ?? Promise.reject(new Error("no probe exec installed"));
      },
    });
    try {
      const graph: DeliveryGraph = {
        name: "e2e timeout resume enrolls",
        nodes: [
          { id: "impl", kind: "agent", agent: { jobType: "senior:never", converge: true, merge: true }, emits: [{ name: "pr", type: "pr" }] },
          { id: "landed", kind: "wait", wait: { kind: "pr", target: "impl.pr", match: { prState: "merged" } } },
          { id: "downstream", kind: "agent", agent: { jobType: "senior:demo" } },
        ],
        edges: [
          { from: "impl.pr", to: "landed" },
          { from: "landed", to: "downstream" },
        ],
      };
      await app.engine.registerWorker("senior:demo", async () => ({ status: "opened" }));
      const run = await runDeliveryGraph(app.engine, graph, { nodeTimeout: "PT2S", escalationSlaTimeout: "PT1H", repoless: true });
      assert.ok(run.ok, JSON.stringify(run));
      await app.settle();
      // Issue #1016: activation-anchored work SLA — record the parked job's activation (the poller's
      // role; the testkit runs no poll loop) so the elapsed budget escalates.
      await activateParkedAgentJob(app, run.handle.processInstanceKey, "senior:never");
      await advanceUntilEscalated(app, 10_000);
      const esc = (await app.engine.searchUserTasks({ state: "CREATED" })).find((t) => t.elementId?.endsWith("__esc"));
      assert.ok(esc, "the timed-out policy agent parks on its timeout escalation");
      assert.equal(seen.length, 0, "nothing enrolled before the resume");
      await app.engine.completeUserTask(esc.userTaskKey, { value: "owner/repo#92", humanOutcome: "completed" });
      await app.settle();
      assert.deepEqual(seen.map((e) => [e.target, e.payload]), [["converge-merge", { pr: "owner/repo#92" }]], "the resumed PR is enrolled");
    } finally {
      __setProbeExecForTest(savedProbe);
    }
  });

  test("#1031 a consumer of a `merge: true` agent stays PARKED while the producer's PR is OPEN and activates once it observes MERGED (engine-backed)", async () => {
    const app = track(await boot(freshDir()));

    // PR #1033 review: neither the compiler test (topological reachability only) nor the resume e2es
    // (the stub returns MERGED immediately) cover the ORIGINAL failure condition — the consumer must
    // NOT activate while the producer's PR is still OPEN. Drive the gate's `pr` probe through a
    // STATEFUL stub: OPEN until the test flips it, then MERGED with a merge-commit oid. Only the
    // expected read for the producer's PR is answered; every other call delegates to the saved seam
    // exec so an unexpected probe still lands on the escape ledger (PR #1033 review).
    const expectedPrView = prViewCommand("owner/repo", "95");
    let prState: "OPEN" | "MERGED" = "OPEN";
    const probeCalls: string[] = [];
    const savedProbe = __setProbeExecForTest(undefined);
    __setProbeExecForTest({
      run(command: string, env: Record<string, string | undefined>): Promise<CommandResult> {
        probeCalls.push(command);
        if (command === expectedPrView) {
          const merged = prState === "MERGED";
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({
              state: prState,
              mergedAt: merged ? "2026-11-23T00:00:00Z" : null,
              mergeCommit: merged ? { oid: "deadbeef" } : null,
            }),
            stderr: "",
          });
        }
        return savedProbe?.run(command, env) ?? Promise.reject(new Error("no probe exec installed"));
      },
      httpGet(url: string, headers: Record<string, string>) {
        return savedProbe?.httpGet(url, headers) ?? Promise.reject(new Error("no probe exec installed"));
      },
    });
    try {
      let consumerFired = 0;
      let consumerMergedSha: unknown;
      await app.engine.registerWorker("senior:producer", async () => ({ status: "opened", pr: "owner/repo#95" }));
      await app.engine.registerWorker("senior:consumer", async (job) => {
        consumerFired++;
        consumerMergedSha = (job.variables as Record<string, unknown>).mergedSha;
        return { status: "completed" };
      });
      // The producer's converge+merge policy lowers an in-body enrollment (`pr.delivery-connector`).
      // Stub it through the canonical dispatch path (the same observer shape the other enrollment
      // tests use) so the producer completes deterministically — the manifest's REAL handler would
      // await a hermetic GitHub fetch past the drain fixpoint and park the producer.
      await app.engine.registerWorker(
        "pr.delivery-connector",
        async (job) => {
          const vars = job.variables as Record<string, unknown>;
          const { target, payload, boundFacts } = readConnectorInput(vars as Parameters<typeof readConnectorInput>[0]);
          const dedupeKey = connectorDedupeKey({
            dedupeKey: (vars.dedupeKey as string | null | undefined) ?? null,
            processInstanceKey: job.processInstanceKey ?? null,
            elementId: job.elementId ?? null,
          });
          if (!dedupeKey) throw new Error("connector stub: no dedupe key available");
          return await dispatchConnector(app.db, { dedupeKey, target, payload, boundFacts }, new Date().toISOString());
        },
        { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload"] },
      );
      const graph: DeliveryGraph = {
        name: "e2e merge gate open-then-merged",
        nodes: [
          { id: "fix", kind: "agent", agent: { jobType: "senior:producer", converge: true, merge: true }, emits: [{ name: "pr", type: "pr" }] },
          { id: "landed", kind: "wait", wait: { kind: "pr", target: "fix.pr", match: { prState: "merged" }, poll: { everyMs: 5, backoff: "fixed" } } },
          { id: "after", kind: "agent", agent: { jobType: "senior:consumer" } },
        ],
        edges: [
          { from: "fix.pr", to: "landed" },
          { from: "landed", to: "after" },
        ],
      };
      const run = await runDeliveryGraph(app.engine, graph, { probeTimeout: "PT30S", escalationSlaTimeout: "PT1H", repoless: true });
      assert.ok(run.ok, `graph should deploy + run, got ${JSON.stringify(run)}`);
      await app.settle();

      // The producer completed and opened its PR; the gate's first probe observes it OPEN — the
      // consumer must NOT have activated, and the gate must still be inside its probe loop (no
      // ready branch taken, no escalation).
      assert.equal(consumerFired, 0, "the consumer never activates while the producer's PR is OPEN");
      const parked = await app.engine.searchJobs({ processInstanceKey: run.handle.processInstanceKey, state: "CREATED" });
      assert.equal(parked.filter((j) => j.type === "senior:consumer").length, 0, "no consumer job exists while the gate is not ready");
      assert.ok(
        (await app.engine.searchUserTasks({ state: "CREATED" })).every((t) => !t.elementId?.endsWith("__esc")),
        "an OPEN observation is 'not ready yet', never an escalation",
      );

      // Poll the OPEN state a few cycles to prove the gate LEVEL-polls (it does not resolve on the
      // first not-ready, and it does not bypass the probe), then flip the observation to MERGED. The
      // poll cadence rounds up to a whole second (`msToIsoDuration`), so step the virtual clock in
      // 1s increments (the same shape `advanceUntilEscalated` uses) — a single coarse jump can land
      // between the engine's timer-fire and the drain that re-arms the next poll.
      for (let tick = 0; tick < 3; tick += 1) {
        await app.advanceTime(1_000);
        await app.settle();
      }
      assert.equal(consumerFired, 0, "the consumer stays parked across repeated OPEN polls");
      const openPolls = probeCalls.filter((c) => c === expectedPrView).length;
      assert.ok(openPolls >= 2, `the gate level-polls the OPEN PR (saw ${openPolls} reads)`);

      prState = "MERGED";
      for (let tick = 0; tick < 5 && consumerFired === 0; tick += 1) {
        await app.advanceTime(1_000);
        await app.settle();
      }

      // The next poll observes MERGED: the gate resolves, binds the merge fact, and ONLY NOW the
      // consumer activates — the exact OPEN→MERGED transition the #1031 gate exists to enforce.
      assert.equal(consumerFired, 1, "the consumer activates once the producer's PR is observed MERGED");
      assert.equal(consumerMergedSha, "deadbeef", "the gate binds the observed merge commit as mergedSha");
      assert.ok(takenFlows(app).some((f) => f.endsWith("->End")), "the graph reached its End event");
    } finally {
      __setProbeExecForTest(savedProbe);
    }
  });

  test("#962 a STALLED enrollment escalates on its own timeout instead of parking forever (PR #964 review)", async () => {
    const app = track(await boot(freshDir()));
    // The agent completes (withdrawing its task's timeout boundary), but the enrollment job never
    // completes — here the connector worker keeps failing (an outage / fail-closed input), parking the
    // job on an incident. The enrollment's own `=nodeTimeout` boundary must fire the node's escalation.
    await app.engine.registerWorker("senior:demo", async () => ({ status: "opened", pr: "owner/repo#93" }));
    await app.engine.registerWorker("pr.delivery-connector", async () => {
      throw new Error("connector outage");
    });
    const graph: DeliveryGraph = {
      name: "e2e stalled enrollment",
      nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:demo", converge: true }, emits: [{ name: "pr", type: "pr" }] }],
      edges: [],
    };
    const run = await runDeliveryGraph(app.engine, graph, { nodeTimeout: "PT2S", escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, JSON.stringify(run));
    await app.settle();
    assert.ok((await app.engine.searchUserTasks({ state: "CREATED" })).every((t) => !t.elementId?.endsWith("__esc")), "no escalation before the SLA");
    await app.advanceTime(2_100);
    const esc = (await app.engine.searchUserTasks({ state: "CREATED" })).find((t) => t.elementId?.endsWith("__esc"));
    assert.ok(esc, "the stalled enrollment escalates onto the node's timeout escalation");
  });

  test("#962 through the REAL connector handler: the lowered enrollment registers the PR converging with merge intent and the run's escalation opt-in (PR #964 review)", async () => {
    // Hermetic: the real enrollment's `submitPr` fetches PR meta — force the token transport with NO
    // token so it returns null without touching the network (mirrors the worker unit tests' withGithubOff).
    const prevMode = process.env.NANO_PR_GITHUB_TRANSPORT;
    const prevTok = process.env.GITHUB_TOKEN;
    process.env.NANO_PR_GITHUB_TRANSPORT = "token";
    delete process.env.GITHUB_TOKEN;
    after(() => {
      if (prevMode === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
      else process.env.NANO_PR_GITHUB_TRANSPORT = prevMode;
      if (prevTok !== undefined) process.env.GITHUB_TOKEN = prevTok;
    });
    const app = track(await boot(freshDir()));
    await app.engine.registerWorker("senior:demo", async () => ({ status: "opened", pr: "owner/repo#94" }));
    const log = { info: () => {}, warn: () => {}, error: () => {} };
    // The REAL `pr.delivery-connector` handler (not the acknowledgement-only dispatch stub): a converge
    // target enrolls via `submitPr`, resolving the steward opt-in from the durable run row.
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => await connectorHandler(job as never, { data: app.db, engine: app.engine, log } as never),
      { fetchVariables: ["boundFacts", "target", "dedupeKey", "payload", "autoResolveEscalations", "deliveryRunKey"] },
    );
    const graph: DeliveryGraph = {
      name: "e2e real enrollment",
      nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:demo", converge: true, merge: true }, emits: [{ name: "pr", type: "pr" }] }],
      edges: [],
    };
    // The durable opted-in run row the connector resolves the opt-in from — claimed BEFORE launch with a
    // NULL process_key and stamped after, exactly as `dispatchDeliveryGraphRun` does in production.
    const ts = new Date().toISOString();
    await deliveryGraphRuns(app.db).insert({ run_key: "run-962-real", digest: "d", status: "running", process_key: null, auto_resolve_escalations: 1, created_at: ts, updated_at: ts } as never);
    const run = await runDeliveryGraph(app.engine, graph, { runKey: "run-962-real", autoResolveEscalations: true, repoless: true });
    assert.ok(run.ok, JSON.stringify(run));
    await deliveryGraphRuns(app.db).update("run-962-real", { process_key: run.handle.processInstanceKey } as never);
    await app.settle();
    // The handler is async past the engine's settle fixpoint (submitPr awaits); drain until the node
    // completes through its enrollment (bounded).
    for (let i = 0; i < 250 && !reachedGraphEnd(app); i++) {
      await new Promise((r) => setTimeout(r, 20));
      await app.settle();
    }
    const prs = app.db.table<{ pr_key: string; status: string; merge_requested: number; auto_resolve_escalations: number; root_request_key: string }>("pull_requests", "pr_key");
    const row = await prs.findOne({ pr_key: "owner/repo#94" });
    assert.ok(row, "the lowered enrollment registered the PR for convergence");
    assert.equal(row?.status, "converging", "the PR is actively converging");
    assert.equal(row?.merge_requested, 1, "converge+merge enrolls with merge intent (convergeOnly=false)");
    assert.equal(row?.auto_resolve_escalations, 1, "the run's escalation opt-in propagates to the enrolled PR");
    const ledger = await deliveryConnectorDispatches(app.db).find({ dedupe_key: "run-962-real:n0:enrollment" });
    assert.equal(ledger.length, 1, "the enrollment dispatch was recorded under the run-unique key");
  });
});
