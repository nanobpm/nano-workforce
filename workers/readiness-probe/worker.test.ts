// Unit coverage for the pr.readiness-probe single-shot worker (workers/readiness-probe/worker.ts, #428).
import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "#test-assert";
import type { CommandResult, HttpResponse, ProbeExec, ReadinessProbe } from "../../app/readiness.ts";
import { capabilityUpstream, capabilityUpstreamState, MAX_EVERY_MS, nextPollEvery, ProbeUnobservableError, parseProbe, probeOnce } from "../../app/readiness.ts";
import handler, { __setProbeExecForTest, assertWellFormedTarget, proofProbeExec, probeSingleShot, READINESS_READY_MESSAGE, probeResultVars, readGateKey, readGateVars, safeBind, skippedTargetDetail, withDependencyStates, watchesUpstream, acknowledgedVerify, withLineage } from "./worker.ts";
import { DependencyStateBatcher } from "../../app/dependencyStates.ts";
import { issueStateCommand } from "../../app/readiness.ts";
import { READINESS_WAKE_MESSAGE } from "../../app/readinessWake.ts";

function execReturning(seq: Array<HttpResponse>, counts: { http: number } = { http: 0 }): ProbeExec {
  let i = 0;
  return {
    async httpGet() {
      counts.http += 1;
      const r = seq[Math.min(i, seq.length - 1)];
      i += 1;
      return r;
    },
    async run(): Promise<CommandResult> {
      return { code: 1, stdout: "", stderr: "" };
    },
  };
}

const httpProbe = (poll?: ReadinessProbe["poll"]): ReadinessProbe =>
  parseProbe({ kind: "http", target: "https://x/health?token=s3cr3t", poll });

test("safeBind: strips reserved keys (ready/detail/observed) so a bind can only ADD outputs, never shadow the payload", () => {
  const cleaned = safeBind({ resolvedArtifact: "@nanobpm/urban@0.54.0", ready: "false", detail: "spoofed", observed: "spoofed" });
  assertEquals(cleaned.resolvedArtifact, "@nanobpm/urban@0.54.0");
  assertEquals("ready" in cleaned, false, "a bound 'ready' can never override the canonical payload");
  assertEquals("detail" in cleaned, false, "a bound 'detail' can never override the canonical payload");
  assertEquals("observed" in cleaned, false, "a bound 'observed' can never clobber the top-level diagnostic summary");
  assertEquals(Object.keys(safeBind(undefined)).length, 0, "an absent bind yields an empty object");
});

test("probeSingleShot: publishes readiness-ready once and returns ready when a probe is green", async () => {
  const published: Array<{ detail: string }> = [];
  const counts = { http: 0 };
  const res = await probeSingleShot({
    probe: httpProbe({ everyMs: 1, timeoutMs: 60_000, backoff: "fixed" }),
    exec: execReturning([{ status: 200, body: "ok" }], counts),
    env: {},
    publish: async (detail) => {
      published.push({ detail });
    },
  });
  assert(res.ready, "the probe reported ready");
  assertEquals(counts.http, 1, "a single activation performs exactly one probe I/O");
  assertEquals(published.length, 1, "exactly one readiness message was published");
});

test("probeSingleShot: not-ready and not lastAttempt returns without publishing", async () => {
  let publishes = 0;
  const counts = { http: 0 };
  const res = await probeSingleShot({
    probe: httpProbe({ everyMs: 1, timeoutMs: 60_000, backoff: "fixed" }),
    exec: execReturning([{ status: 503, body: "" }], counts),
    env: {},
    publish: async () => {
      publishes += 1;
    },
  });
  assert(!res.ready, "the probe reported not-ready");
  assertEquals(counts.http, 1, "regression guard: the worker has no wall-clock retry loop");
  assertEquals(publishes, 0, "a not-ready non-final activation never publishes");
});

test("probeSingleShot: lastAttempt fallback fires once, can resolve ready, and publishes bound outputs", async () => {
  const published: Array<{ bind?: Record<string, string> }> = [];
  let fallbackCalls = 0;
  const res = await probeSingleShot({
    probe: httpProbe(),
    exec: execReturning([{ status: 503, body: "" }]),
    env: {},
    lastAttempt: true,
    publish: async (_detail, bind) => {
      published.push({ bind });
    },
    fallback: async () => {
      fallbackCalls += 1;
      return { ready: true, detail: "verified empirically", bind: { resolvedArtifact: "@nanobpm/urban@0.60.0" } };
    },
  });
  assert(res.ready, "the boundary fallback resolved the edge");
  assertEquals(fallbackCalls, 1, "the fallback fires exactly once at the boundary");
  assertEquals(published.length, 1, "the fallback ready result publishes once");
  assertEquals(published[0]?.bind?.resolvedArtifact, "@nanobpm/urban@0.60.0");
});

test("probeSingleShot: lastAttempt fallback throwing is caught by class name and stays not-ready", async () => {
  const seen: string[] = [];
  let publishes = 0;
  const res = await probeSingleShot({
    probe: httpProbe(),
    exec: execReturning([{ status: 503, body: "" }]),
    env: {},
    lastAttempt: true,
    publish: async () => {
      publishes += 1;
    },
    fallback: async () => {
      throw new Error("boom at https://h/p?token=fallback-secret");
    },
    log: (msg) => seen.push(msg),
  });
  assert(!res.ready, "a throwing fallback keeps the not-ready outcome for the engine timer");
  assertEquals(publishes, 0, "nothing is published when the fallback throws");
  const all = [res.detail, ...seen].join("\n");
  assert(all.includes("fallback error: Error"), "the fallback error is logged by class name");
  assert(!all.includes("fallback-secret"), "the raw error message must not leak");
});

test("probeSingleShot: inconclusive lastAttempt fallback surfaces its redacted detail", async () => {
  const res = await probeSingleShot({
    probe: httpProbe(),
    exec: execReturning([{ status: 503, body: "" }]),
    env: {},
    lastAttempt: true,
    publish: async () => {},
    fallback: async () => ({ ready: false, detail: "still nothing" }),
  });
  assert(!res.ready, "an inconclusive fallback keeps not-ready");
  assert(res.detail.includes("fallback: still nothing"), "the fallback diagnostic is preserved");
});

test("#514 Defect A probeSingleShot: a not-ready capability at the boundary emits a structured WARN with the probe detail + observed releases, and threads `observed` to the return", async () => {
  // Red before the fix: the boundary last-attempt returned a contextless "gate boundary reached" with
  // no warn and no observed-release context, so an escalated false-negative was undiagnosable.
  const capProbe = parseProbe({
    kind: "capability",
    target: "github-releases:nanobpm/nano-ide",
    match: { package: "@nanobpm/urban", capabilityRef: "#468" },
  });
  // A live @nanobpm/urban release exists, but its provenance body does NOT (yet) reference #468 — the
  // exact transient false-negative shape from the incident.
  const releasesJson = JSON.stringify([
    [{ tag_name: "@nanobpm/urban@0.82.0", body: "## Provenance\n- #200\n" }],
  ]);
  const exec: ProbeExec = {
    async httpGet(): Promise<HttpResponse> {
      throw new Error("unused");
    },
    async run(): Promise<CommandResult> {
      return { code: 0, stdout: releasesJson, stderr: "" };
    },
  };
  const warns: string[] = [];
  let publishes = 0;
  const res = await probeSingleShot({
    probe: capProbe,
    exec,
    env: {},
    lastAttempt: true,
    publish: async () => {
      publishes += 1;
    },
    warn: (msg) => warns.push(msg),
  });
  assert(!res.ready, "the boundary attempt is still not-ready");
  assertEquals(publishes, 0, "a not-ready boundary never publishes readiness-ready");
  assertEquals(warns.length, 1, "exactly one structured warn is emitted at the boundary last attempt");
  assert(warns[0].includes("escalating"), "the warn says the gate is escalating");
  assert(warns[0].includes("capability #468 not published"), "the warn carries the probe's last detail");
  assert(warns[0].includes("@nanobpm/urban@0.82.0 no #468"), "the warn carries the observed candidate releases");
  assert((res.observed ?? "").includes("@nanobpm/urban@0.82.0 no #468"), "the observed summary is threaded to the return for the escalation task");
  // The return `detail` must carry the probe's actual last matcher detail — NOT a generic "gate boundary
  // reached" string — because the wait-gate seeds `probeDetail` and the escalation context FEEL from it.
  assert(
    res.detail.includes("capability #468 not published"),
    "the boundary return `detail` carries the probe's diagnostic last detail, keeping the escalation diagnostic",
  );
  assert(
    !res.detail.includes("gate boundary reached"),
    "the boundary return no longer clobbers `detail` with a generic contextless string",
  );
});


test("probeSingleShot: forwards a matcher's bind through publish into the message variables (#274 Gap B)", async () => {
  const published: Array<{ detail: string; bind?: Record<string, string> }> = [];
  const payload = JSON.stringify([{ tag_name: "@nanobpm/urban@0.54.0", body: "## Provenance\n- #274\n" }]);
  const exec: ProbeExec = {
    async httpGet() {
      return { status: 0, body: "" };
    },
    async run(): Promise<CommandResult> {
      return { code: 0, stdout: payload, stderr: "" };
    },
  };
  const res = await probeSingleShot({
    probe: parseProbe({
      kind: "capability",
      target: "github-releases:nanobpm/nano-ide",
      match: { capabilityRef: "nano-ide#274", package: "@nanobpm/urban" },
    }),
    exec,
    env: {},
    publish: async (detail, bind) => {
      published.push({ detail, bind });
    },
  });
  assert(res.ready, "the capability edge resolved");
  assertEquals(published.length, 1, "exactly one readiness message was published");
  assertEquals(published[0]?.bind?.resolvedArtifact, "@nanobpm/urban@0.54.0", "the resolved artifact flowed through the bind");
});

test("probeSingleShot: I/O throw is caught, raw message not leaked, and no retry loop runs", async () => {
  const seen: string[] = [];
  let calls = 0;
  const exec: ProbeExec = {
    async httpGet() {
      calls += 1;
      throw new Error("connection refused to https://h/p?token=s3cr3t");
    },
    async run(): Promise<CommandResult> {
      return { code: 1, stdout: "", stderr: "" };
    },
  };
  const res = await probeSingleShot({
    probe: httpProbe({ everyMs: 1, timeoutMs: 60_000, backoff: "fixed" }),
    exec,
    env: {},
    publish: async () => {},
    log: (msg) => seen.push(msg),
  });
  assert(!res.ready, "a transport failure is a transient not-ready, not a crash");
  assertEquals(calls, 1, "regression guard: an I/O throw does not enter an internal retry loop");
  const all = [res.detail, ...seen].join("\n");
  assert(!all.includes("s3cr3t"), "the raw error message (with its secret) must not leak");
  assert(!all.includes("connection refused"), "only the error class is surfaced, not the message");
});

test("handler: a blank gateKey fails fast (an empty correlationKey would never release the gate)", async () => {
  const job = { variables: { probe: { kind: "http", target: "https://x/health" }, gateKey: "  ", probeTimeout: "PT30M" } };
  await assertRejects(
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub for the fail-fast guard.
    () => handler(job as any, {} as any),
    Error,
    "gateKey",
  );
});

test("#876 review: a DOTTED command target (e.g. check.sh) is NOT an unresolved fact-ref — the worker probes it, never parks the gate", async () => {
  // The #872 fail-closed guard must key on the compiler's NULL provenance only — a runtime fact-ref
  // SYNTAX test cannot distinguish an unresolved `<node>.<fact>` literal from a valid dotted command
  // target, and misclassifying `check.sh` would park the gate forever without ever running the probe.
  const ran: string[] = [];
  const exec: ProbeExec = {
    async run(command: string): Promise<CommandResult> {
      ran.push(command);
      return { code: 0, stdout: "", stderr: "" };
    },
    async httpGet(): Promise<HttpResponse> {
      throw new Error("not an http probe");
    },
  };
  const restore = __setProbeExecForTest(exec);
  const published: string[] = [];
  try {
    const job = { variables: { probe: { kind: "command", target: "check.sh" }, gateKey: "g1", probeTimeout: "PT30M" } };
    const app = {
      log: { info() {}, warn() {} },
      engine: {
        async publishMessage(msg: { name: string }) {
          published.push(msg.name);
        },
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
    const out = await handler(job as any, app as any);
    assertEquals(out.ready, true, "a dotted command target probes normally and reports ready");
  } finally {
    __setProbeExecForTest(restore);
  }
  assertEquals(ran, ["check.sh"], "the probe RAN the dotted command target (it was not misclassified as an unresolved fact-ref)");
  assertEquals(published, [READINESS_READY_MESSAGE], "a green dotted-target probe publishes readiness");
});

test("#872: a NULL/blank late-bound target still fails closed (the gate parks and escalates, never probes a null handle)", async () => {
  for (const target of [null, undefined, "  "]) {
    // Intermediate poll activation (no lastAttempt): fails closed, logs at INFO, never WARNs — the
    // boundary-only WARN policy (PR #876 review) keeps a 30-minute gate from emitting ~120 WARN lines.
    const job = { variables: { probe: { kind: "command", target }, gateKey: "g1", probeTimeout: "PT30M" } };
    const infos: string[] = [];
    const warnings: string[] = [];
    const app = {
      log: { info(msg: string) { infos.push(msg); }, warn(msg: string) { warnings.push(msg); } },
      engine: { async publishMessage() { throw new Error("must never publish"); } },
    };
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
    const out = await handler(job as any, app as any);
    assertEquals(out.ready, false, `a ${JSON.stringify(target)} target is not ready`);
    assert(String(out.detail).includes("unresolved target"), "the detail names the unresolved target");
    assertEquals(warnings.length, 0, `an intermediate ${JSON.stringify(target)} activation must NOT WARN`);
    assertEquals(infos.length, 1, "the fail-closed park is logged at info on intermediate attempts");

    // Final (boundary) activation: the SAME fail-closed park, but now it IS the escalation trigger, so
    // it WARNs exactly once (and does not duplicate at info).
    const lastJob = { variables: { ...job.variables, lastAttempt: true } };
    const lastInfos: string[] = [];
    const lastWarnings: string[] = [];
    const lastApp = {
      log: { info(msg: string) { lastInfos.push(msg); }, warn(msg: string) { lastWarnings.push(msg); } },
      engine: { async publishMessage() { throw new Error("must never publish"); } },
    };
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
    const lastOut = await handler(lastJob as any, lastApp as any);
    assertEquals(lastOut.ready, false, `a ${JSON.stringify(target)} target is not ready on the last attempt`);
    assertEquals(lastWarnings.length, 1, "the boundary (lastAttempt) fail-closed park WARNs exactly once");
    assertEquals(lastInfos.length, 0, "the boundary park does not also log at info");
  }
});

test("READINESS_READY_MESSAGE is the name the gate correlates", () => {
  assertEquals(READINESS_READY_MESSAGE, "readiness-ready");
});

test("readGateVars: returns the RAW (untrimmed) gateKey so the publish key matches the gate's =gateKey subscription", () => {
  const { gateKey } = readGateVars({ gateKey: "  gate-x  ", probeTimeout: "PT30M" });
  assertEquals(gateKey, "  gate-x  ", "the raw gateKey is preserved for byte-for-byte correlation");
});

test("readGateVars: a blank/whitespace gateKey fails fast (an empty correlationKey can never release the gate)", () => {
  for (const gateKey of ["", "   "]) {
    let threw = false;
    try {
      readGateVars({ gateKey, probeTimeout: "PT30M" });
    } catch (err) {
      threw = true;
      assert((err as Error).message.includes("gateKey"), "the error names the offending gateKey");
    }
    assert(threw, `a ${JSON.stringify(gateKey)} gateKey must fail fast`);
  }
});

test("readGateVars: a missing/blank probeTimeout fails fast rather than silently falling back to env", () => {
  for (const probeTimeout of [undefined, "", "   ", 42, null]) {
    let threw = false;
    try {
      readGateVars({ gateKey: "gate-1", probeTimeout });
    } catch (err) {
      threw = true;
      assert((err as Error).message.includes("probeTimeout"), "the error names the offending probeTimeout");
    }
    assert(threw, `a ${JSON.stringify(probeTimeout)} probeTimeout must fail fast`);
  }
});

test("readGateVars: passes a valid probeTimeout through raw (the engine timer evaluates the same string)", () => {
  const { probeTimeout } = readGateVars({ gateKey: "gate-1", probeTimeout: "PT45M" });
  assertEquals(probeTimeout, "PT45M", "the seeded probeTimeout string flows through unchanged");
});

test("#1055 probeResultVars: a poll with no observation CLEARS `observed` (empty) so a reused probe-loop scope never pairs a stale observation with fresh ready/detail", () => {
  const first = probeResultVars({ ready: false, detail: "d1", observed: "obs-1" });
  assertEquals(first.observed, "obs-1");
  const second = probeResultVars({ ready: false, detail: "d2" });
  assertEquals("observed" in second, true, "observed must be emitted even when absent");
  assertEquals(second.observed, "");
  assertEquals(second.detail, "d2");
});

test("#1141 probeSingleShot: a probe that cannot observe its target fails the job (incident), never not-ready", async () => {
  const probe = parseProbe({ kind: "capability", target: "github-releases:o/r", match: { package: "pkg", capabilityRef: "o/r#65" } });
  const exec: ProbeExec = {
    async httpGet() {
      return { status: 500, body: "" };
    },
    async run() {
      return { code: 1, stdout: "", stderr: "gh: Bad credentials (HTTP 401)" };
    },
  };
  const warns: string[] = [];
  let published = false;
  await assertRejects(
    () =>
      probeSingleShot({
        probe,
        exec,
        env: {},
        publish: async () => {
          published = true;
        },
        warn: (m) => warns.push(m),
      }),
    ProbeUnobservableError,
    "HTTP 401",
  );
  assert(!published);
  assertEquals(warns.length, 1);
});

test("#1141 withLineage: wires an in-process lineage read over app data", async () => {
  const base: ProbeExec = {
    async httpGet() {
      return { status: 401, body: "" };
    },
    async run() {
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const own: ProbeExec = { ...base, readLineage: async () => ({ items: [] }) };
  assertEquals(withLineage(own, {} as never), own, "an executor with its own lineage read keeps it");
  assert(typeof withLineage(base, {} as never).readLineage === "function");
});

// Drive the REAL adapter callback through probeOnce: the epic gate must open on a matching merged
// lineage thread and stay closed otherwise. The sentinel proves the callback actually ran (a test
// that never invokes it would otherwise pass vacuously).
for (const c of [
  { name: "matching merged lineage OPENS the epic gate", stage: "merged", root: "o/r#3", ready: true },
  { name: "an unmerged lineage keeps the epic gate CLOSED", stage: "converging", root: "o/r#3", ready: false },
  { name: "a lineage for another root keeps the epic gate CLOSED", stage: "merged", root: "o/r#99", ready: false },
]) {
  test(`#1141 withLineage adapter callback: ${c.name}`, async () => {
    const data = { sentinel: "app.data" };
    const seen: Array<{ data: unknown; root: string }> = [];
    let httpCalls = 0;
    const base: ProbeExec = {
      async httpGet() {
        httpCalls++;
        return { status: 401, body: "" };
      },
      async run() {
        return { code: 1, stdout: "", stderr: "" };
      },
    };
    const read = (async (d: unknown, root: string) => {
      seen.push({ data: d, root });
      return root === c.root ? { rootRequestKey: root, kind: "epic", stage: c.stage, active: false, prCount: 2 } : null;
    }) as unknown as Parameters<typeof withLineage>[2];
    const exec = withLineage(base, data as never, read);
    const r = await probeOnce(parseProbe({ kind: "epic", target: "o/r#3" }), exec, {});
    assertEquals(seen.length, 1, "sentinel: the adapter callback must be invoked exactly once");
    assertEquals(seen[0].data, data, "the callback reads the app's own data layer");
    assertEquals(seen[0].root, "o/r#3");
    assertEquals(httpCalls, 0, "no HTTP self-call");
    assertEquals(r.ready, c.ready, r.detail);
  });
}

test("skippedTargetDetail: skipped producer with null/blank target yields the skip detail", () => {
  for (const target of [null, undefined, "", "   "]) {
    const d = skippedTargetDetail({ kind: "pr", skipped: true, target });
    assert(d !== null && d.includes("upstream producer skipped"));
  }
});

test("skippedTargetDetail: a real target is always probed, even when marked skipped", () => {
  assertEquals(skippedTargetDetail({ kind: "pr", skipped: true, target: "https://github.com/o/r/pull/1" }), null);
});

test("skippedTargetDetail: skipped absent/false/non-true or non-object probe → probe normally", () => {
  assertEquals(skippedTargetDetail({ kind: "pr", target: null }), null);
  assertEquals(skippedTargetDetail({ kind: "pr", skipped: false, target: null }), null);
  assertEquals(skippedTargetDetail({ kind: "pr", skipped: "true", target: null }), null);
  assertEquals(skippedTargetDetail(null), null);
  assertEquals(skippedTargetDetail("x"), null);
});

test("readGateKey: blank gateKey throws (skipped path fails closed like the normal path)", () => {
  for (const gateKey of [undefined, null, "", "  "]) {
    let threw = false;
    try { readGateKey({ gateKey }); } catch { threw = true; }
    assert(threw);
  }
  assertEquals(readGateKey({ gateKey: " g " }), " g ");
});

test("PR #1302 review: a skipped wait publishes the TYPED waitSkipped flag and binds no value", async () => {
  const published: Record<string, unknown>[] = [];
  const app = {
    log: { info() {}, warn() {} },
    engine: { async publishMessage(m: { variables: Record<string, unknown> }) { published.push(m.variables); } },
  };
  const job = { variables: { probe: { kind: "pr", target: null, skipped: true }, gateKey: "g1", probeTimeout: "PT30M" } };
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
  const out = await handler(job as any, app as any);
  assertEquals(out.waitSkipped, true);
  assertEquals(published.length, 1);
  assertEquals(published[0]?.waitSkipped, true);
  for (const k of ["resolvedArtifact", "mergedSha", "closingPr", "prCount"]) {
    assertEquals(published[0]?.[k], undefined, `a skipped wait releases no ${k}`);
    assertEquals(Reflect.get(out, k), undefined, `a skipped wait returns no ${k}`);
  }
});

test("PR #1302 review: a malformed bound target fails the bind with a clear error (never parked, never released)", async () => {
  for (const target of [42, true, { a: 1 }, ["x"]]) {
    for (const skipped of [true, undefined]) {
      const app = {
        log: { info() {}, warn() {} },
        engine: { async publishMessage() { throw new Error("must never publish"); } },
      };
      const job = { variables: { probe: { kind: "pr", target, skipped }, gateKey: "g1", probeTimeout: "PT30M" } };
      let err: unknown;
      // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
      try { await handler(job as any, app as any); } catch (e) { err = e; }
      assert(err instanceof Error && err.message.includes("malformed bound target"), `${JSON.stringify(target)} must fail the bind`);
    }
  }
  assertWellFormedTarget(null);
  assertWellFormedTarget(undefined);
  assertWellFormedTarget("https://github.com/o/r/pull/1");
});

test("#1509 withDependencyStates wires the shared batcher, and withLineage keeps it", async () => {
  const runs: string[] = [];
  const base: ProbeExec = {
    httpGet: () => Promise.reject(new Error("no http")),
    run: (command) => {
      runs.push(command);
      return Promise.resolve({ code: 0, stdout: "closed", stderr: "" });
    },
  };
  let posts = 0;
  const batcher = new DependencyStateBatcher(
    () => {
      posts++;
      return Promise.resolve({ data: { r0: { n5: { __typename: "Issue", state: "CLOSED" } } } });
    },
    { windowMs: 1 },
  );
  const exec = withLineage(withDependencyStates(base, batcher), {} as never);
  assertEquals(await exec.readDependencyState?.("o/a", 5), "closed");
  assertEquals(posts, 1);
  assertEquals(runs, []);
  const own: ProbeExec = { ...base, readDependencyState: () => Promise.resolve("pending") };
  assertEquals(withDependencyStates(own, batcher), own, "an executor with its own read keeps it");
});

test("#1495 review: an unresolved/blank target on a non-skipped `pr` wait raises ProbeUnobservableError (never waits out the timeout)", async () => {
  for (const target of [null, undefined, "  "]) {
    const job = { variables: { probe: { kind: "pr", target, match: { prState: "released", package: "p" } }, gateKey: "g1", probeTimeout: "PT30M" } };
    const app = { log: { info() {}, warn() {} }, engine: { async publishMessage() { throw new Error("must never publish"); } } };
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
    await assertRejects(() => handler(job as any, app as any), ProbeUnobservableError);
  }
  // A SKIPPED producer is still satisfied, not raised.
  const published: string[] = [];
  const skippedJob = { variables: { probe: { kind: "pr", target: null, skipped: true }, gateKey: "g1", probeTimeout: "PT30M" } };
  const app = { log: { info() {}, warn() {} }, engine: { async publishMessage(m: { name: string }) { published.push(m.name); } } };
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
  const out = await handler(skippedJob as any, app as any);
  assertEquals(out.ready, true);
  assertEquals(published, [READINESS_READY_MESSAGE]);
});

test("proofProbeExec: a proof-of-readiness attempt never consults the shared dependency cache (review r4991061591)", async () => {
  const base: ProbeExec = { httpGet: () => Promise.reject(new Error("unused")), run: () => Promise.reject(new Error("unused")) };
  const exec = proofProbeExec(undefined, () => base);
  assertEquals(exec.readDependencyState, undefined);
  // A batcher holding a stale `closed` (never expires) must not be wired in.
  const stale = new DependencyStateBatcher(() => Promise.resolve({}));
  assert(withDependencyStates(base, stale).readDependencyState !== undefined);
  assertEquals(proofProbeExec(undefined, () => base), base);
});

// Issue #1376: the acknowledged preflight's upstream-closure signal.

const capability = (capabilityRef: string): ReadinessProbe =>
  parseProbe({ kind: "capability", target: "github-releases:octo/up", match: { package: "@octo/pkg", capabilityRef } });

function stateExec(stdout: string, code = 0, seen: string[] = []): ProbeExec {
  return {
    httpGet: () => Promise.reject(new Error("no http")),
    run: (command) => {
      seen.push(command);
      return Promise.resolve({ code, stdout, stderr: "" });
    },
  };
}

test("#1376 capabilityUpstream: a full ref names its repo; a bare ref lives in the provenance repo", () => {
  assertEquals(capabilityUpstream(capability("other/repo#12")), { repo: "other/repo", number: 12 });
  assertEquals(capabilityUpstream(capability("#7")), { repo: "octo/up", number: 7 });
  assertEquals(capabilityUpstream(parseProbe({ kind: "command", target: "true" })), null);
});

test("#1376 capabilityUpstreamState: open/closed only on a readable state, unknown otherwise", async () => {
  const seen: string[] = [];
  assertEquals(await capabilityUpstreamState(capability("#7"), stateExec("closed\n", 0, seen), {}), "closed");
  assertEquals(seen[0], "gh api 'repos/octo/up/issues/7' --jq .state");
  assertEquals(await capabilityUpstreamState(capability("#7"), stateExec("open"), {}), "open");
  assertEquals(await capabilityUpstreamState(capability("#7"), stateExec("closed", 1), {}), "", "a failed read is unknown, never a reopening");
  assertEquals(await capabilityUpstreamState(capability("#7"), stateExec("weird"), {}), "", "an unrecognised answer is unknown");
  assertEquals(await capabilityUpstreamState(parseProbe({ kind: "command", target: "true" }), stateExec("open"), {}), "");
});

test("#1376 probeResultVars: upstreamState is always emitted (unknown unless read)", () => {
  assertEquals(probeResultVars({ ready: false, detail: "d" }).upstreamState, "");
  assertEquals(probeResultVars({ ready: false, detail: "d", upstreamState: "closed" }).upstreamState, "closed");
});

test("#1376 watchesUpstream: reads upstream state when acknowledged OR on the escalating last attempt, never when ready", () => {
  assertEquals(watchesUpstream(false, { readinessResolution: "acknowledge" }), true);
  assertEquals(watchesUpstream(false, { lastAttempt: true }), true, "the escalating probe captures a fresh baseline");
  assertEquals(watchesUpstream(false, {}), false, "an ordinary pre-ack poll pays no extra read");
  assertEquals(watchesUpstream(true, { readinessResolution: "acknowledge", lastAttempt: true }), false);
});

test("#1376 closer-look: an acknowledged verify-at-bound run logs at info and never claims to escalate", async () => {
  const exec: ProbeExec = {
    async httpGet(): Promise<HttpResponse> {
      throw new Error("unused");
    },
    async run(): Promise<CommandResult> {
      return { code: 1, stdout: "", stderr: "" };
    },
  };
  for (const verifyAtBound of [true, false]) {
    const warns: string[] = [];
    const infos: string[] = [];
    const res = await probeSingleShot({
      probe: httpProbe(),
      exec,
      env: {},
      lastAttempt: true,
      verifyAtBound,
      publish: async () => {
        throw new Error("must never publish");
      },
      log: (m) => infos.push(m),
      warn: (m) => warns.push(m),
    });
    assertEquals(res.ready, false);
    if (verifyAtBound) {
      assertEquals(warns.length, 0, "the acknowledged verify run must not WARN an escalation");
      assert(!infos.some((m) => m.includes("gate escalating")), "no info line claims an escalation either");
      assert(infos.some((m) => m.includes("verify-at-bound")), "the verify run is logged at info");
    } else {
      assertEquals(warns.length, 1, "the real (unacknowledged / re-escalation) boundary still WARNs");
      assert(warns[0].includes("escalating"));
    }
  }
  // The handler's unresolved-target park honours the same marker.
  const warnings: string[] = [];
  const app = {
    log: { info() {}, warn(m: string) { warnings.push(m); } },
    engine: { async publishMessage() { throw new Error("must never publish"); } },
  };
  const job = { variables: { probe: { kind: "command", target: null }, gateKey: "g1", probeTimeout: "PT30M", lastAttempt: true, verifyAtBound: true, readinessResolution: "acknowledge" } };
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
  await handler(job as any, app as any);
  assertEquals(warnings.length, 0, "an acknowledged verify-at-bound unresolved park does not WARN");
  // The initial, UNACKNOWLEDGED timeout runs the same task: a marker without the acknowledgement still WARNs.
  for (const readinessResolution of [undefined, "", "escalate"]) {
    warnings.length = 0;
    const unacked = { variables: { ...job.variables, readinessResolution } };
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
    await handler(unacked as any, app as any);
    assertEquals(warnings.length, 1, `unacknowledged (${String(readinessResolution)}) boundary still WARNs`);
  }
});

test("#1376 acknowledgedVerify fails closed without an acknowledgement", () => {
  assertEquals(acknowledgedVerify({ verifyAtBound: true, readinessResolution: "acknowledge" }), true);
  assertEquals(acknowledgedVerify({ verifyAtBound: true }), false);
  assertEquals(acknowledgedVerify({ verifyAtBound: true, readinessResolution: "escalate" }), false);
  assertEquals(acknowledgedVerify({ verifyAtBound: false, readinessResolution: "acknowledge" }), false);
});

test("#1754 acknowledgedVerify: a fresh closure the ack saw open is a re-escalation (WARN), not a verify", () => {
  const acked = { verifyAtBound: true, readinessResolution: "acknowledge" };
  assertEquals(acknowledgedVerify({ ...acked, upstreamClosedAtAck: false }, "closed"), false);
  assertEquals(acknowledgedVerify({ ...acked, upstreamClosedAtAck: true }, "closed"), true, "closed at ack already");
  assertEquals(acknowledgedVerify({ ...acked, upstreamClosedAtAck: false }, "open"), true);
  assertEquals(acknowledgedVerify({ ...acked, upstreamClosedAtAck: false }, ""), true, "unknown read keeps the snapshot");
  assertEquals(acknowledgedVerify({ ...acked }, "closed"), true, "no baseline: the model does not re-escalate");
});

test("#1754 handler: the boundary log level derives from the FRESH upstream read (one read, shared)", async () => {
  for (const [fresh, closedAtAck, expectWarn] of [
    ["closed", false, true],
    ["open", false, false],
    ["closed", true, false],
  ] as const) {
    const seen: string[] = [];
    const restore = __setProbeExecForTest(stateExec(fresh, 0, seen));
    const warnings: string[] = [];
    try {
      const app = {
        log: { info() {}, warn(m: string) { warnings.push(m); } },
        engine: { async publishMessage() { throw new Error("must never publish"); } },
        data: undefined,
      };
      const job = {
        variables: {
          probe: { kind: "capability", target: "github-releases:octo/up", match: { package: "@octo/pkg", capabilityRef: "#7" } },
          gateKey: "g1",
          probeTimeout: "PT30M",
          lastAttempt: true,
          verifyAtBound: true,
          readinessResolution: "acknowledge",
          upstreamClosedAtAck: closedAtAck,
        },
      };
      // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
      const out = await handler(job as any, app as any);
      assertEquals(out.ready, false);
      assertEquals(out.upstreamState, fresh);
    } finally {
      __setProbeExecForTest(restore);
    }
    assertEquals(warnings.some((m) => m.includes("gate escalating")), expectWarn, `fresh=${fresh} closedAtAck=${closedAtAck}`);
    assertEquals(seen.filter((c) => c.includes("issues/7")).length, 1, "the upstream state is read exactly once");
  }
});

test("#1808 nextPollEvery: a fixed backoff preserves the configured cadence verbatim, even above the cap", () => {
  assertEquals(nextPollEvery("PT10M", "fixed"), "PT600S", "a seeded 10-minute cadence is never shortened to the cap");
  assertEquals(nextPollEvery("PT15S", "fixed"), "PT15S");
  assertEquals(nextPollEvery("PT10M"), `PT${MAX_EVERY_MS / 1000}S`, "the exponential arm still clamps to the cap");
});

test("#1808 nextPollEvery: doubles the engine poll cadence per not-ready poll, capped at MAX_EVERY_MS", () => {
  assertEquals(nextPollEvery("PT15S"), "PT30S");
  assertEquals(nextPollEvery("PT2M"), "PT240S");
  assertEquals(nextPollEvery("PT240S"), `PT${MAX_EVERY_MS / 1000}S`, "a doubling past the cap clamps to it");
  assertEquals(nextPollEvery(`PT${MAX_EVERY_MS / 1000}S`), `PT${MAX_EVERY_MS / 1000}S`, "the cap is a fixed point");
  assertEquals(nextPollEvery(undefined), "PT30S", "an unseeded cadence backs off from the built-in default");
  assertEquals(nextPollEvery("garbage"), "PT30S", "an unparsable cadence backs off from the built-in default");
  // From the 15s default, the ramp reaches the cap in 5 polls (~7.5 min), so a long-blocked run probes
  // ~12×/h instead of ~240×/h (issue #1808: 82 blocked runs made 95% of all engine jobs).
  let every = "PT15S";
  const ramp: string[] = [];
  for (let i = 0; i < 6; i++) ramp.push((every = nextPollEvery(every)));
  assertEquals(ramp, ["PT30S", "PT60S", "PT120S", "PT240S", "PT300S", "PT300S"]);
});

test("#1808 handler: a not-ready poll backs off the loop's cadence; a ready poll leaves it alone", async () => {
  const outcomes = [1, 0];
  const exec: ProbeExec = {
    async run(): Promise<CommandResult> {
      return { code: outcomes.shift() ?? 1, stdout: "", stderr: "" };
    },
    async httpGet(): Promise<HttpResponse> {
      throw new Error("not an http probe");
    },
  };
  const restore = __setProbeExecForTest(exec);
  try {
    const job = { variables: { probe: { kind: "command", target: "check.sh" }, gateKey: "g1", probeTimeout: "PT30M", probePollEvery: "PT15S" } };
    const app = { log: { info() {}, warn() {} }, engine: { async publishMessage() {} } };
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
    const notReady = await handler(job as any, app as any);
    assertEquals(notReady.ready, false);
    assertEquals(notReady.probePollEvery, "PT30S", "the next wait-poll timer (=probePollEvery) is twice as long");
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
    const ready = await handler(job as any, app as any);
    assertEquals(ready.ready, true);
    assertEquals("probePollEvery" in ready, false, "a ready poll ends the loop and never rewrites the cadence");
  } finally {
    __setProbeExecForTest(restore);
  }
  // The parked (unresolved-target) path polls the same loop, so it backs off too.
  const parked = { variables: { probe: { kind: "command", target: null }, gateKey: "g1", probeTimeout: "PT30M", probePollEvery: "PT60S" } };
  const app = { log: { info() {}, warn() {} }, engine: { async publishMessage() { throw new Error("must never publish"); } } };
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
  const out = await handler(parked as any, app as any);
  assertEquals(out.probePollEvery, "PT120S");
  // PR #1811 review: a `fixed` policy holds on the unresolved path too (it cannot parseProbe).
  for (const backoff of ["fixed", " fixed "]) {
    const fixed = { variables: { ...parked.variables, probe: { kind: "command", target: null, poll: { backoff } } } };
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
    const held = await handler(fixed as any, app as any);
    assertEquals(held.probePollEvery, "PT60S", `backoff ${JSON.stringify(backoff)} keeps the cadence constant`);
  }
});

test("#1808: every poll returns the loop's wake key; a green read publishes only its gate, never a wake (no wake loop)", async () => {
  let closed = false;
  const exec: ProbeExec = {
    async run(): Promise<CommandResult> {
      return { code: 0, stdout: closed ? "closed\n" : "pending\n", stderr: "" };
    },
    async httpGet(): Promise<HttpResponse> {
      throw new Error("not an http probe");
    },
    async readDependencyState() {
      return closed ? "closed" : "pending";
    },
  };
  const restore = __setProbeExecForTest(exec);
  const published: { name: string; correlationKey?: string }[] = [];
  try {
    const job = {
      variables: {
        probe: { kind: "command", target: issueStateCommand("octo/cat", 7), match: { stdoutIncludes: "closed" } },
        gateKey: "g1",
        probeTimeout: "PT30M",
        probePollEvery: "PT15S",
      },
    };
    const app = {
      log: { info() {}, warn() {} },
      engine: {
        async publishMessage(msg: { name: string; correlationKey?: string }) {
          published.push({ name: msg.name, correlationKey: msg.correlationKey });
        },
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
    const pending = await handler(job as any, app as any);
    assertEquals([pending.ready, pending.wakeKey], [false, "dependency:octo/cat#7"]);
    assertEquals(published, [], "a pending poll wakes nobody");
    closed = true;
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
    const ready = await handler(job as any, app as any);
    assertEquals([ready.ready, ready.wakeKey], [true, "dependency:octo/cat#7"]);
    assertEquals(published, [
      { name: READINESS_READY_MESSAGE, correlationKey: "g1" },
    ]);
    // A re-run (a wait that keeps polling after ready) must not wake its siblings either.
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stub over the real handler.
    await handler(job as any, app as any);
    assertEquals(published.filter((m) => m.name === READINESS_WAKE_MESSAGE), []);
  } finally {
    __setProbeExecForTest(restore);
  }
});
