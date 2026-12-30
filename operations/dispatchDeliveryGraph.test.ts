// Integration coverage for the POST /app/api/actions/delivery-graph/dispatch operation
// `dispatchDeliveryGraph` (ADR 0005 Decision 7, issue #460) — the OPERATOR-ONLY dispatch door. The
// cockpit's staged-proposals grid posts the `digest` of the proposal the operator picked; this door
// loads that live `staged` proposal, launches the retained S4 runner for its graph, and marks the
// proposal `dispatched`. There is no replayable token — the operator clicking Dispatch IS the
// approval, and the door is reachable only from the cockpit (the agent compile door returns no
// dispatch handle). These tests drive the REAL door through `bootTestApp`'s api driver against the
// WASM engine: compile-to-stage, then dispatch by digest, asserting the digest is resolved, an
// unknown/consumed digest is refused, and the run launches engine-natively.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { redactFreeText } from "../app/deliveryGraphCompiler.ts";
import { deliveryGraphProposals } from "../app/deliveryGraphProposals.ts";
import { deliveryGraphRuns, LAUNCH_CLAIM_TTL_MS } from "../app/deliveryGraphRun.ts";
import { getRunPriority } from "../app/priority.ts";
import { isEquivalentReStage, stableProposalRunKey } from "./dispatchDeliveryGraph.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const GITHUB_ENV: Record<string, string> = { NANO_PR_GITHUB_TRANSPORT: "token", GITHUB_TOKEN: "" };

const HUMAN_ONLY = {
  name: "manual gate",
  nodes: [{ id: "ack", kind: "human", human: { prompt: "click done when the release is out" } }],
};
const SIDE_EFFECTING = {
  name: "release runbook",
  nodes: [
    { id: "open-b", kind: "agent", agent: { land: "none", jobType: "senior:demo", prompt: "un-draft + merge #B" } },
    { id: "publish", kind: "human", human: { prompt: "run the manual OTP publish" } },
  ],
  edges: [{ from: "open-b", to: "publish" }],
};

test("stableProposalRunKey: digest identity + secret disambiguation (issue #778 review)", () => {
  // The run key is derived from the proposal's semantic `digest` (which the compiler already normalises
  // — collapsing omitted-vs-default fields and top-level node/edge REORDER) PLUS a fingerprint of the
  // digest-invisible raw values. So a re-stage of the SAME logical graph in ANY encoding sharing the
  // digest short-circuits, while a credential-differing graph (same digest, different secret) diverges.
  const D1 = "sha-aaa";
  const D2 = "sha-bbb";
  const credA = {
    name: "g",
    nodes: [{ id: "n", kind: "connector", connector: { target: "//user:pass@host" } }],
    edges: [],
  };
  // Same digest + identical graph → same key (a double-click / re-dispatch short-circuits).
  assert.equal(stableProposalRunKey(D1, credA), stableProposalRunKey(D1, credA));
  // Same digest but a DIFFERENT redacted-away credential — both redact to the same `//***@host` display
  // so they SHARE the digest — must yield a DIFFERENT key, else the second dispatch collapses onto the
  // first's still-running instance.
  const credB = { name: "g", nodes: [{ id: "n", kind: "connector", connector: { target: "//other:secret@host" } }], edges: [] };
  assert.notEqual(stableProposalRunKey(D1, credA), stableProposalRunKey(D1, credB));
  // A genuinely different semantic graph carries a DIFFERENT digest → a different key even with no secrets.
  const plain = { name: "g", nodes: [{ id: "n", kind: "human", human: { prompt: "x" } }], edges: [] };
  assert.notEqual(stableProposalRunKey(D1, plain), stableProposalRunKey(D2, plain));
  // A graph with NO digest-invisible content has an EMPTY fingerprint, so its key is a pure function of
  // the digest: a re-stage in a DIFFERENT object-key encoding (same digest) short-circuits.
  const plainReordered = { edges: [], name: "g", nodes: [{ human: { prompt: "x" }, kind: "human", id: "n" }] };
  assert.equal(stableProposalRunKey(D1, plain), stableProposalRunKey(D1, plainReordered));
  assert.ok(stableProposalRunKey(D1, credA).startsWith("staged-"), "the key is self-describing");
});

test("stableProposalRunKey: node-ORDER of digest-invisible content does not fork the key (issue #778 review)", () => {
  // The compiler SORTS nodes before emitting `semanticBpmn`, so two graphs differing ONLY in top-level
  // node order share one digest. Their digest-invisible raw values (`digestInvisibleRawValues`) must
  // therefore fingerprint identically too — else a re-stage of the same logical graph in a different
  // node encoding forks a DISTINCT run-key and double-launches instead of short-circuiting. The
  // fingerprint is code-unit sorted at its source, making it reorder-invariant like the digest.
  const D = "sha-order";
  const ab = {
    name: "g",
    nodes: [
      { id: "a", kind: "connector", connector: { target: "//user:pass@host" } },
      { id: "b", kind: "connector", connector: { target: "//other:secret@host" } },
    ],
    edges: [],
  };
  const ba = {
    name: "g",
    nodes: [
      { id: "b", kind: "connector", connector: { target: "//other:secret@host" } },
      { id: "a", kind: "connector", connector: { target: "//user:pass@host" } },
    ],
    edges: [],
  };
  assert.equal(stableProposalRunKey(D, ab), stableProposalRunKey(D, ba), "a top-level node reorder must not fork the run-key");
});

test("isEquivalentReStage: only a live staged row whose RAW graph JSON is byte-identical to the launched graph is an equivalent re-stage — a credential-different re-stage (same digest) is NOT, and a retired/consumed row (null) is NOT (issue #778 review — thread dispatchDeliveryGraph.ts:320)", () => {
  const launched = JSON.stringify({ name: "g", nodes: [{ id: "n", kind: "connector", connector: { target: "//user:pass@host" } }], edges: [] });
  // A byte-identical re-stage IS equivalent — the door consumes the duplicate at its bumped revision.
  assert.equal(isEquivalentReStage({ graph: launched }, launched), true);
  // A credential-different re-stage shares the redacted digest but its RAW graph differs, so it is a
  // newer, never-launched revision the door must leave `staged`.
  const credDifferent = JSON.stringify({ name: "g", nodes: [{ id: "n", kind: "connector", connector: { target: "//other:secret@host" } }], edges: [] });
  assert.equal(isEquivalentReStage({ graph: credDifferent }, launched), false);
  // No live staged row (consumed/dismissed/superseded/expired) → not equivalent, nothing to consume.
  assert.equal(isEquivalentReStage(null, launched), false);
  assert.equal(isEquivalentReStage(undefined, launched), false);
});

describe("dispatchDeliveryGraph — operator dispatch by staged-proposal digest", () => {
  const dirs: string[] = [];
  const apps: TestApp[] = [];
  after(async () => {
    for (const app of apps) await app.stop?.();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const boot = async (): Promise<TestApp> => {
    const d = testTmpDir("nwf-dispatch-");
    dirs.push(d);
    const app = await bootPreMigrated(APP_ROOT, { env: { ...GITHUB_ENV, NANO_APP_DB_URL: `file:${join(d, "app.db")}` } });
    apps.push(app);
    return app;
  };

  test("a missing/blank digest → 400 with a human error, nothing launched", async () => {
    const app = await boot();
    assert.ok(app.api);
    // Carry a valid `repoless: true` variant so the body clears the edge `oneOf` and reaches the door's
    // own blank-digest guard (the concern under test) rather than being rejected earlier as a shapeless
    // request — a blank digest is still a clean 400 with a human error, launching nothing.
    const res = await app.api.call<{ ok: boolean; error?: string }>("dispatchDeliveryGraph", { body: { digest: "  ", repoless: true } });
    assert.equal(res.status, 400);
    assert.equal(res.body.ok, false);
    assert.ok(typeof res.body.error === "string" && res.body.error.length > 0);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
  });

  test("an unknown / never-staged digest → 400, nothing launched", async () => {
    const app = await boot();
    assert.ok(app.api);
    const res = await app.api.call<{ ok: boolean; error?: string }>("dispatchDeliveryGraph", { body: { digest: "deadbeef0000", repoless: true } });
    assert.equal(res.status, 400);
    assert.equal(res.body.ok, false);
    assert.ok(/no staged proposal/.test(res.body.error ?? ""));
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
  });

  test("a human-only graph: stage via compile, then dispatch by digest → 202 running; proposal marked dispatched", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;

    // Stage through the agent compile door — it returns only a preview + digest (no dispatch handle).
    const staged = await api.call<{ status: string; digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    assert.equal(staged.status, 200);
    assert.equal(staged.body.status, "ready");
    const digest = staged.body.digest;
    assert.equal((await deliveryGraphProposals(app.db).get(digest))?.status, "staged");

    // The operator dispatches that digest.
    const res = await api.call<{ ok: boolean; status: string; runKey: string; alreadyRunning?: boolean }>(
      "dispatchDeliveryGraph",
      { body: { digest, repoless: true } },
    );
    assert.equal(res.status, 202);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.status, "running");
    await app.settle();
    const runs = await deliveryGraphRuns(app.db).all();
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, "running");
    // The proposal drops out of the staged list — it is now dispatched.
    assert.equal((await deliveryGraphProposals(app.db).get(digest))?.status, "dispatched");
  });

  test("a side-effecting graph dispatches the agent side effect once the operator picks its digest", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    let agentFired = 0;
    await app.engine.registerWorker("senior:demo", async () => {
      agentFired++;
      return {};
    });

    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: SIDE_EFFECTING });
    const res = await api.call<{ ok: boolean; status: string; sideEffecting: boolean }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, repoless: true },
    });
    assert.equal(res.status, 202);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.sideEffecting, true);
    await app.settle();
    assert.equal(agentFired, 1, "the side effect fired exactly once");
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "dispatched");
  });

  test("#852: a launch claim stranded by a crash mid-launch (running, no process key, past the TTL) does not wedge the proposal — a re-dispatch LAUNCHES it", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const digest = staged.body.digest;
    // The production state: the claim row + identity were written, then the process died before deploy.
    const stale = new Date(Date.now() - LAUNCH_CLAIM_TTL_MS - 60_000).toISOString();
    await deliveryGraphRuns(app.db).insert({
      run_key: digest, process_key: null, process_definition_id: null, digest, status: "running", side_effecting: 0,
      node_count: 1, human_node_count: 1, side_effect_count: 0, title: "manual gate", phase: "Running", phase_node_id: null,
      human_labels: null, created_at: stale, updated_at: stale, acknowledged_at: null,
    });
    const res = await api.call<{ ok: boolean; alreadyRunning: boolean; processInstanceKey?: string }>("dispatchDeliveryGraph", {
      body: { digest, repoless: true },
    });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.equal(res.body.alreadyRunning, false, "must not short-circuit onto the phantom run");
    assert.ok(res.body.processInstanceKey, "a real instance was started");
    assert.equal((await deliveryGraphProposals(app.db).get(digest))?.status, "dispatched");
  });

  test("both doors launch at the given priority, and refuse an invalid one (issue #2053)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const { digest } = staged.body;
    assert.equal((await api.call("dispatchDeliveryGraph", { body: { digest, repoless: true, priority: 3 } })).status, 400);
    const res = await api.call<{ processInstanceKey: string }>("dispatchDeliveryGraph", { body: { digest, repoless: true, priority: 2, idempotencyKey: "one" } });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.deepEqual(await getRunPriority(app.db, "one"), { priority: 2, source: "explicit" });
    const [variable] = await app.engine.searchVariables({ processInstanceKey: res.body.processInstanceKey, name: "priority" });
    assert.equal(String(variable?.value), "2");
    const both = await api.call("compileAndDispatchDeliveryGraph", { body: { graph: SIDE_EFFECTING, dispatch: { repoless: true, priority: -1, idempotencyKey: "two" } } });
    assert.equal(both.status, 202, JSON.stringify(both.body));
    assert.deepEqual(await getRunPriority(app.db, "two"), { priority: -1, source: "explicit" });
  });

  test("re-dispatching an ALREADY-dispatched digest → 400 (the proposal is consumed; the run shows in the in-flight grid)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    await api.call("dispatchDeliveryGraph", { body: { digest: staged.body.digest, repoless: true } });
    await app.settle();
    const again = await api.call<{ ok: boolean }>("dispatchDeliveryGraph", { body: { digest: staged.body.digest, repoless: true } });
    assert.equal(again.status, 400);
    assert.equal(again.body.ok, false);
    // Still exactly one run — the consumed proposal cannot re-launch.
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
  });

  test("an idempotencyKey already bound to a DIFFERENT running graph → 409; the proposal is NOT consumed and nothing new launches", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;

    // Stage two distinct graphs (different digests, different logical keys → neither supersedes).
    const a = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const b = await api.call<{ digest: string }>("compileDeliveryGraph", { body: SIDE_EFFECTING });
    assert.notEqual(a.body.digest, b.body.digest);

    // Dispatch graph A under a shared idempotencyKey — it launches and stays running (parks on a human).
    const first = await api.call<{ ok: boolean; status: string }>("dispatchDeliveryGraph", {
      body: { digest: a.body.digest, idempotencyKey: "shared-key", repoless: true },
    });
    assert.equal(first.status, 202);
    await app.settle();

    // Dispatch graph B under the SAME idempotencyKey — it short-circuits onto A's run. B's graph was
    // never launched, so B must NOT be consumed: refuse with 409 and leave B staged.
    const second = await api.call<{ ok: boolean; error?: string }>("dispatchDeliveryGraph", {
      body: { digest: b.body.digest, idempotencyKey: "shared-key", repoless: true },
    });
    assert.equal(second.status, 409);
    assert.equal(second.body.ok, false);
    await app.settle();
    // Proposal B is still staged (dispatchable) — it was never launched.
    assert.equal((await deliveryGraphProposals(app.db).get(b.body.digest))?.status, "staged");
    // Only A's single run exists — B did not launch anything.
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
  });

  test("a SAME-payload retry of a secret-bearing graph under the SAME idempotencyKey (a lost response / double-click) → 202 short-circuit, the proposal IS consumed and NO second run launches — the persisted identity fingerprint PROVES the running run is this exact graph, so the idempotency contract holds instead of a spurious 409 (issue #778 review — thread dispatchDeliveryGraph.ts:332)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    let agentFired = 0;
    await app.engine.registerWorker("senior:demo", async () => {
      agentFired++;
      return {};
    });

    // Stage + dispatch a SECRET-BEARING graph (SIDE_EFFECTING carries redacted-away secret material —
    // the same graph the cross-graph 409 case above refuses) under an explicit idempotencyKey. It
    // launches and parks on its human node, so its run stays `running`.
    const first = await api.call<{ digest: string }>("compileDeliveryGraph", { body: SIDE_EFFECTING });
    const dispatched = await api.call<{ ok: boolean; status: string }>("dispatchDeliveryGraph", {
      body: { digest: first.body.digest, idempotencyKey: "retry-key", repoless: true },
    });
    assert.equal(dispatched.status, 202);
    await app.settle();
    assert.equal(agentFired, 1, "the side effect fired exactly once on the first dispatch");
    assert.equal((await deliveryGraphProposals(app.db).get(first.body.digest))?.status, "dispatched");

    // Re-stage the IDENTICAL graph (byte-for-byte the same → same digest) and re-dispatch under the
    // SAME key — the caller retrying a lost/duplicated request. The running run's persisted fingerprint
    // matches this graph, so the door short-circuits onto it (202, alreadyRunning) and CONSUMES the
    // re-staged proposal — it does NOT 409 as a cross-graph collision would.
    const restaged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: SIDE_EFFECTING });
    assert.equal(restaged.body.digest, first.body.digest);
    assert.equal((await deliveryGraphProposals(app.db).get(restaged.body.digest))?.status, "staged");
    const retry = await api.call<{ ok: boolean; status: string; alreadyRunning?: boolean }>("dispatchDeliveryGraph", {
      body: { digest: restaged.body.digest, idempotencyKey: "retry-key", repoless: true },
    });
    assert.equal(retry.status, 202);
    assert.equal(retry.body.ok, true);
    assert.equal(retry.body.alreadyRunning, true);
    await app.settle();
    // The retry short-circuited onto the existing run — the side effect did NOT fire a second time and
    // no second run launched.
    assert.equal(agentFired, 1, "a same-payload retry does not re-fire the side effect");
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
    // The re-staged proposal was consumed (marked dispatched), not left lingering.
    assert.equal((await deliveryGraphProposals(app.db).get(restaged.body.digest))?.status, "dispatched");
  });

  test("an explicit idempotencyKey short-circuit onto a running SECRET-BEARING run, re-dispatched from a graph authored AS the redacted form (graphCarriesRedactedSecrets === false) that SHARES the digest → 409; the proposal is NOT consumed (the refusal must not be gated on the INCOMING graph's redaction side — identity is unprovable whenever !identityConfirmed) (thread dispatchDeliveryGraph.ts:320)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;

    // Graph 1 CARRIES a redacted-away credential in its human prompt — its content-addressed digest is
    // over the REDACTED display, so it is NOT a faithful identity. It parks on its human node and stays
    // running under an explicit idempotencyKey.
    const secretPrompt = "click done: https://user:pass@host";
    const SECRET = { name: "manual gate", nodes: [{ id: "ack", kind: "human", human: { prompt: secretPrompt } }] };
    // Graph 2 is authored LITERALLY as the redacted form of graph 1's prompt. Redaction is a no-op on it,
    // so `graphCarriesRedactedSecrets` is FALSE, yet it SHARES graph 1's digest (both digest over the same
    // redacted display). It is a DIFFERENT graph from the running secret-bearing run.
    const redactedTwin = { name: "manual gate", nodes: [{ id: "ack", kind: "human", human: { prompt: redactFreeText(secretPrompt) } }] };

    // Stage + dispatch the SECRET-bearing graph FIRST (before the twin re-stages over its same-digest
    // row) under an explicit key — it launches and parks (running), stamping its LOSSLESS fingerprint.
    const g1 = await api.call<{ digest: string }>("compileDeliveryGraph", { body: SECRET });
    const first = await api.call<{ ok: boolean; status: string }>("dispatchDeliveryGraph", {
      body: { digest: g1.body.digest, idempotencyKey: "shared-key", repoless: true },
    });
    assert.equal(first.status, 202);
    await app.settle();
    assert.equal((await deliveryGraphProposals(app.db).get(g1.body.digest))?.status, "dispatched");

    // Now re-stage the redacted-twin at the SAME digest (a DIFFERENT graph re-staged over the consumed
    // row) and dispatch it under the SAME key. It short-circuits onto the still-running SECRET run — but
    // that run is a different graph, so its persisted fingerprint does NOT match (identityConfirmed ===
    // false). The digest COLLISION is the crux: the twin shares graph 1's digest yet carries no redacted
    // secret. The refusal must fire even though the INCOMING graph carries no redacted secret; otherwise
    // the twin's proposal is marked `dispatched` while it never launched.
    const twin = await api.call<{ digest: string }>("compileDeliveryGraph", { body: redactedTwin });
    assert.equal(twin.body.digest, g1.body.digest);
    assert.equal((await deliveryGraphProposals(app.db).get(twin.body.digest))?.status, "staged");
    const second = await api.call<{ ok: boolean; error?: string }>("dispatchDeliveryGraph", {
      body: { digest: twin.body.digest, idempotencyKey: "shared-key", repoless: true },
    });
    assert.equal(second.status, 409);
    assert.equal(second.body.ok, false);
    await app.settle();
    // The twin proposal is still staged — it was never launched (the running run is the secret graph).
    assert.equal((await deliveryGraphProposals(app.db).get(twin.body.digest))?.status, "staged");
    // Only the single secret run exists — the twin dispatch launched nothing.
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
  });

  test("a KEYLESS short-circuit onto a running graph whose run key equals the shared digest (an earlier explicit `idempotencyKey === digest`), re-dispatched from a redacted-twin that SHARES the digest → 409; the proposal is NOT consumed. The ambiguous-identity refusal must gate EVERY `alreadyRunning && !identityConfirmed`, not only explicit-key requests — a keyless faithful-digest dispatch collides on the digest run key just the same (thread dispatchDeliveryGraph.ts:325)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;

    // Graph 1 CARRIES a redacted-away credential — its digest is over the REDACTED display, NOT a faithful
    // identity. Dispatch it under an explicit `idempotencyKey` set to its OWN digest, so the run is keyed
    // by the digest itself and parks running, stamping graph 1's LOSSLESS fingerprint.
    const secretPrompt = "click done: https://user:pass@host";
    const SECRET = { name: "manual gate", nodes: [{ id: "ack", kind: "human", human: { prompt: secretPrompt } }] };
    // Graph 2 is authored LITERALLY as the redacted form — redaction is a no-op on it, so
    // `graphCarriesRedactedSecrets` is FALSE. Because it is faithful, a KEYLESS dispatch leaves the run key
    // undefined and the core falls back to the digest — which it SHARES with graph 1, colliding onto that
    // still-running secret run even though NO explicit key was supplied.
    const redactedTwin = { name: "manual gate", nodes: [{ id: "ack", kind: "human", human: { prompt: redactFreeText(secretPrompt) } }] };

    const g1 = await api.call<{ digest: string }>("compileDeliveryGraph", { body: SECRET });
    const first = await api.call<{ ok: boolean; status: string }>("dispatchDeliveryGraph", {
      body: { digest: g1.body.digest, idempotencyKey: g1.body.digest, repoless: true },
    });
    assert.equal(first.status, 202);
    await app.settle();
    assert.equal((await deliveryGraphProposals(app.db).get(g1.body.digest))?.status, "dispatched");

    // Re-stage the twin at the SAME digest and dispatch it WITHOUT a key. It short-circuits onto the
    // running secret run (same digest run key), but that run is a different graph → identityConfirmed is
    // false. The refusal must fire despite the request being keyless; otherwise the twin is marked
    // `dispatched` while it never launched.
    const twin = await api.call<{ digest: string }>("compileDeliveryGraph", { body: redactedTwin });
    assert.equal(twin.body.digest, g1.body.digest);
    assert.equal((await deliveryGraphProposals(app.db).get(twin.body.digest))?.status, "staged");
    const second = await api.call<{ ok: boolean; error?: string }>("dispatchDeliveryGraph", {
      body: { digest: twin.body.digest, repoless: true },
    });
    assert.equal(second.status, 409);
    assert.equal(second.body.ok, false);
    await app.settle();
    // The twin proposal is still staged — nothing new launched.
    assert.equal((await deliveryGraphProposals(app.db).get(twin.body.digest))?.status, "staged");
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
  });

  test("a proposal whose stored graph is corrupt JSON → 400 AND the proposal is retired (expired), never lingering staged", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;

    // Stage a valid graph, then corrupt its stored `graph` payload directly (simulating on-disk
    // corruption/tampering that passed stage-time validation).
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const digest = staged.body.digest;
    assert.equal((await deliveryGraphProposals(app.db).get(digest))?.status, "staged");
    await deliveryGraphProposals(app.db).update(digest, { graph: "{not-json" });

    const res = await api.call<{ ok: boolean; error?: string }>("dispatchDeliveryGraph", { body: { digest, repoless: true } });
    assert.equal(res.status, 400);
    assert.equal(res.body.ok, false);
    assert.ok(/corrupt/.test(res.body.error ?? ""));
    // Fail closed: the corrupt proposal is retired, not left as an undismissable `staged` row.
    assert.equal((await deliveryGraphProposals(app.db).get(digest))?.status, "expired");
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
  });

  test("an invalid run-level nodeTimeout duration is rejected at submit → 400, nothing launched (#505)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const res = await api.call<{ ok?: boolean; error?: string; issues?: Array<{ path: string }> }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, nodeTimeout: "2 hours" },
    });
    // Rejected at submit — either by the edge shape-validator (openapi `pattern`) or the door's own
    // ISO-8601 guard; both surface a 400. Nothing launches and the proposal stays staged (dispatchable).
    assert.equal(res.status, 400);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "staged");
  });

  test("an oversized invalid duration never bloats the 400 response — rejected with a bounded error, nothing launched (#505)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const huge = `PT${"9".repeat(5000)}X`;
    const res = await api.call<{ ok?: boolean; error?: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, nodeTimeout: huge },
    });
    assert.equal(res.status, 400);
    // The 5000-char blob is never echoed back verbatim — the edge pattern rejects it, and the door's
    // own guard (`truncateForEcho`) caps the echo when the edge is bypassed. Either way the response
    // stays bounded, so a malformed input can't bloat logs/response bodies.
    assert.ok((res.body.error ?? "").length < 300, `error body should be bounded, got ${(res.body.error ?? "").length} chars`);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
  });

  test("a syntactically-valid but oversized duration is rejected at the door → 400, nothing launched (#505)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    // Matches the ISO-8601 grammar but exceeds the door's MAX_DURATION_LEN (64) — the door re-enforces the
    // openapi `maxLength: 64` so an oversized value is refused even if the edge validator is bypassed.
    const longValid = `PT${"9".repeat(70)}H`;
    const res = await api.call<{ ok?: boolean; error?: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, nodeTimeout: longValid },
    });
    assert.equal(res.status, 400);
    assert.ok((res.body.error ?? "").length < 300, `error body should be bounded, got ${(res.body.error ?? "").length} chars`);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "staged");
  });

  test("a valid run-level nodeTimeout override dispatches the run → 202 running (#505)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const res = await api.call<{ ok: boolean; status: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, nodeTimeout: "PT2H", repoless: true },
    });
    assert.equal(res.status, 202);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.status, "running");
    await app.settle();
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "dispatched");
  });

  test("a SECRET-BEARING staged graph dispatches through the cockpit UI WITHOUT an idempotencyKey — the door supplies a stable server-side key (#778)", async () => {
    // Regression: Option C's dispatch gate refuses a keyless dispatch of a graph whose digest is lossy,
    // but the cockpit staged-proposals UI posts no idempotency-key field. The door must therefore derive
    // a stable server-side key from the stored proposal so these proposals remain launchable.
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const SECRET = { name: "deploy", nodes: [{ id: "d", kind: "agent", agent: { land: "none", jobType: "senior:demo", prompt: "push to https://user:pass@host.example/repo" } }] };
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: SECRET });
    // No idempotencyKey in the body — exactly what the staged UI posts.
    const res = await api.call<{ ok: boolean; status: string; runKey: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, repoless: true },
    });
    assert.equal(res.status, 202);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.status, "running");
    assert.ok(res.body.runKey.startsWith("staged-"), `expected a server-side staged- key, got ${res.body.runKey}`);
    await app.settle();
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "dispatched");
  });

  test("an explicit idempotencyKey re-used across two SECRET-differing graphs that SHARE a digest is refused at short-circuit → 409; the re-staged proposal is NOT consumed and nothing new launches (#778 review — thread dispatchDeliveryGraph.ts:282)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    // Two graphs differing ONLY in a redacted-away credential redact to the SAME `semanticBpmn`, so they
    // share ONE content digest and therefore ONE digest-keyed proposal row.
    const SECRET_A = { name: "deploy", nodes: [{ id: "d", kind: "agent", agent: { land: "none", jobType: "senior:demo", prompt: "push to https://user:AAAsecret@host.example/repo" } }] };
    const SECRET_B = { name: "deploy", nodes: [{ id: "d", kind: "agent", agent: { land: "none", jobType: "senior:demo", prompt: "push to https://user:BBBsecret@host.example/repo" } }] };
    const a = await api.call<{ digest: string }>("compileDeliveryGraph", { body: SECRET_A });
    // Dispatch A under an explicit shared key — it launches and parks (running).
    const first = await api.call<{ ok: boolean; status: string }>("dispatchDeliveryGraph", {
      body: { digest: a.body.digest, idempotencyKey: "shared-key", repoless: true },
    });
    assert.equal(first.status, 202);
    await app.settle();
    // B re-stages the SAME digest-keyed proposal row (its credential differs, but the digest is identical).
    const b = await api.call<{ digest: string }>("compileDeliveryGraph", { body: SECRET_B });
    assert.equal(b.body.digest, a.body.digest, "the two secret-differing graphs must share one redacted digest");
    // Dispatch B under the SAME shared key — it short-circuits onto A's still-running run. Because the
    // digest cannot prove the running run is THIS (secret-bearing) graph, B must NOT be consumed: 409.
    const second = await api.call<{ ok: boolean; error?: string }>("dispatchDeliveryGraph", {
      body: { digest: b.body.digest, idempotencyKey: "shared-key", repoless: true },
    });
    assert.equal(second.status, 409);
    assert.equal(second.body.ok, false);
    await app.settle();
    // The proposal is still staged (never falsely consumed) and only A's single run exists.
    assert.equal((await deliveryGraphProposals(app.db).get(b.body.digest))?.status, "staged");
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
  });

  test("a malformed `repository` is rejected at submit → 400, nothing launched (#684/#686)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    // Not an `owner/repo` reference — refused at submit (by the edge `pattern` or the door's own guard),
    // rather than silently dropped into a bogus clone URL. Nothing launches; the proposal stays staged.
    const res = await api.call<{ ok?: boolean; error?: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, repository: "not a repo!", baseBranch: "main" },
    });
    assert.equal(res.status, 400);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "staged");
  });

  test("a malformed `baseBranch` is rejected at submit → 400, nothing launched (#684/#686)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    // Not a plausible git branch name (a leading dash reads as a CLI flag / shell metacharacters) — the
    // door's conservative allowlist refuses it at submit rather than seeding an invalid-ref envelope.
    const res = await api.call<{ ok?: boolean; error?: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, repository: "owner/repo", baseBranch: "-rf; rm main" },
    });
    assert.equal(res.status, 400);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "staged");
  });

  test("a `.lock`-suffixed `baseBranch` segment is rejected at submit → 400, nothing launched (#684/#686)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    // A path segment ending in `.lock` (or one starting with `.`) is a valid-looking ref the loose
    // charset would admit but `isPlausibleBranchName` rejects — the door must refuse it, matching the
    // (now tightened) OpenAPI `baseBranch` pattern rather than seeding an invalid-ref envelope.
    const res = await api.call<{ ok?: boolean; error?: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, repository: "owner/repo", baseBranch: "feat/x.lock" },
    });
    assert.equal(res.status, 400);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "staged");
  });

  test("a valid repository + baseBranch dispatches the run for isolated provisioning → 202 running (#684/#686)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const res = await api.call<{ ok: boolean; status: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, repository: "owner/repo", baseBranch: "main" },
    });
    assert.equal(res.status, 202);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.status, "running");
    await app.settle();
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "dispatched");
  });

  // Issue #729: the fan-out dispatch door must REQUIRE repository provisioning — either a resolvable
  // `repository` + `baseBranch`, or an EXPLICIT `repoless: true` opt-out — so it can never silently
  // dispatch envelope-less and let concurrent fan-out agents share (and clobber) the worker's launch
  // dir (issue #684's field failure re-opened as a silent fallback). This "neither/nor" shape is now
  // rejected at the EDGE by the request `oneOf` (the two allowed variants), not only inside the door.
  test("a bare dispatch of a graph with an UNPROVISIONED agent node is rejected → 400, nothing launched (#729/#739)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    // SIDE_EFFECTING's `open-b` agent node declares NO repository, and this bare dispatch supplies no
    // run-level fallback and no `repoless` — so the cell would silently share the worker's launch dir.
    // The door rejects it LOUDLY (#729) rather than launching or degrading (#684).
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: SIDE_EFFECTING });
    const res = await api.call<{ ok?: boolean; error?: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest },
    });
    assert.equal(res.status, 400);
    assert.ok(typeof res.body.error === "string" && res.body.error.includes("open-b"), `error should name the unprovisioned node, got ${res.body.error}`);
    // Loud, not silent: nothing launched and the proposal stays staged (re-dispatchable once a repo /
    // repoless choice is supplied).
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "staged");
  });

  test("a bare dispatch of a HUMAN-ONLY graph (nothing to provision) SUCCEEDS → 202 running (#739)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    // A graph with no `agent` nodes needs neither a run-level repository nor `repoless` — there is nothing
    // to isolate. Under #739 a bare `{ digest }` dispatch (the node-provisioned variant) launches cleanly.
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const res = await api.call<{ ok: boolean; status: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest },
    });
    assert.equal(res.status, 202);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.status, "running");
    await app.settle();
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "dispatched");
  });

  test("a bare dispatch of a fully NODE-PROVISIONED agent graph SUCCEEDS → 202 running (#739)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    // Every agent node declares its OWN repository, so the graph self-provisions each cell's isolation
    // envelope — no run-level repository, no `repoless`. This is the cross-repo delivery graph #739 enables.
    const NODE_PROVISIONED = {
      name: "cross-repo",
      nodes: [
        { id: "open-b", kind: "agent", agent: { land: "none", jobType: "senior:demo", prompt: "implement", repository: "acme/one" } },
        { id: "publish", kind: "human", human: { prompt: "publish" } },
      ],
      edges: [{ from: "open-b", to: "publish" }],
    };
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: NODE_PROVISIONED });
    const res = await api.call<{ ok: boolean; status: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest },
    });
    assert.equal(res.status, 202);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.status, "running");
    await app.settle();
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "dispatched");
  });

  test("a dispatch with ONLY repository (no baseBranch) is rejected → 400, nothing launched (#729)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const res = await api.call<{ ok?: boolean }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, repository: "owner/repo" },
    });
    assert.equal(res.status, 400);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "staged");
  });

  test("a dispatch with ONLY baseBranch (no repository) is rejected → 400, nothing launched (#729)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const res = await api.call<{ ok?: boolean }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, baseBranch: "main" },
    });
    assert.equal(res.status, 400);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "staged");
  });

  test("an EXPLICIT repoless: true dispatches a checkout-less graph → 202 running (#729)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const res = await api.call<{ ok: boolean; status: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, repoless: true },
    });
    assert.equal(res.status, 202);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.status, "running");
    await app.settle();
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "dispatched");
  });

  test("repoless: true is mutually exclusive with repository/baseBranch → 400, nothing launched (#729)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const res = await api.call<{ ok?: boolean }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, repoless: true, repository: "owner/repo", baseBranch: "main" },
    });
    assert.equal(res.status, 400);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "staged");
  });

  test("a non-boolean repoless is rejected at submit → 400, nothing launched (#729)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const res = await api.call<{ ok?: boolean }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, repoless: "yes" },
    });
    assert.equal(res.status, 400);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "staged");
  });

  // `repoless` is a `true`-only opt-out (OpenAPI `oneOf`: `enum: [true]` on the repoless variant, absent
  // from the repository variant with `additionalProperties: false`). An explicit `repoless: false` — with
  // OR without a repository envelope — must be a clean 400 at the contract boundary, never silently folded
  // into the "not repoless" path. The edge schema rejects it end-to-end here; the door's own guard
  // (dispatchDeliveryGraph.ts) mirrors it as defense-in-depth for any non-schema-validated caller.
  test("an explicit repoless: false (bare) is rejected at submit → 400, nothing launched (#729)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const res = await api.call<{ ok?: boolean; error?: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, repoless: false },
    });
    assert.equal(res.status, 400);
    assert.ok(typeof res.body.error === "string" && res.body.error.length > 0);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "staged");
  });

  test("an explicit repoless: false alongside a repository envelope is rejected → 400, nothing launched (#729)", async () => {
    const app = await boot();
    assert.ok(app.api);
    const api = app.api;
    const staged = await api.call<{ digest: string }>("compileDeliveryGraph", { body: HUMAN_ONLY });
    const res = await api.call<{ ok?: boolean; error?: string }>("dispatchDeliveryGraph", {
      body: { digest: staged.body.digest, repository: "owner/repo", baseBranch: "main", repoless: false },
    });
    assert.equal(res.status, 400);
    assert.ok(typeof res.body.error === "string" && res.body.error.length > 0);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.body.digest))?.status, "staged");
  });
});
