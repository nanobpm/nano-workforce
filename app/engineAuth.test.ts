// Engine auth (issue #1122): one auth source for the SDK client AND every raw engine fetch side
// channel. Each side channel is exercised against a real Basic-auth stub engine: 401 without the
// credential, 200 with it.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { readDemand } from "./agentic/vocab/demand-report.ts";
import { fetchFullVariableValue } from "./deliveryGraphProgress.ts";
import {
  createAuthenticatedEngineClient,
  engineClientConfig,
  resolveEngineTransport,
  type EngineAuth,
  ENGINE_AUTH_BACKOFF_MAX_MS,
  ENGINE_AUTH_BACKOFF_MIN_MS,
  engineAuthBackoff,
  engineFetch,
  engineHeaderSource,
  engineHeaders,
  resetEngineAuthForTest,
  resolveEngineHeaders,
  resolveEngineAuthStrategy,
  setEngineAuth,
  setEngineAuthClockForTest,
  staticEngineAuth,
} from "./engineAuth.ts";
import { announceEngine } from "./enginePreflight.ts";
import { makeEngineActiveProbe, probeEngineEpoch } from "./reconcile.ts";

const BASIC = { CAMUNDA_AUTH_STRATEGY: "BASIC", CAMUNDA_BASIC_AUTH_USERNAME: "demo", CAMUNDA_BASIC_AUTH_PASSWORD: "s3cret" };
const GOOD = `Basic ${Buffer.from("demo:s3cret").toString("base64")}`;

let server: Server;
let rest = "";
const seen: { path: string; auth: string | undefined }[] = [];

function reply(req: IncomingMessage): { status: number; body: unknown } {
  if (req.headers.authorization !== GOOD) return { status: 401, body: { title: "Unauthorized" } };
  const path = (req.url ?? "").replace(/^\/v2/, "");
  if (path === "/topology") return { status: 200, body: { nano: { engine: "nanobpmn", incarnation: 3 }, brokers: [] } };
  if (path === "/process-instances/search") return { status: 200, body: { items: [{ processInstanceKey: "1", state: "ACTIVE" }] } };
  if (path.startsWith("/variables/")) return { status: 200, body: { value: "full", isTruncated: false } };
  if (path === "/process-definitions/search") return { status: 200, body: { items: [], page: { totalItems: 0 } } };
  return { status: 200, body: { items: [] } };
}

before(async () => {
  server = createServer((req, res) => {
    seen.push({ path: req.url ?? "", auth: req.headers.authorization });
    req.resume();
    req.on("end", () => {
      const { status, body } = reply(req);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  rest = `http://127.0.0.1:${port}/v2`;
});

after(() => {
  resetEngineAuthForTest();
  server.close();
});

const basic = () => createAuthenticatedEngineClient({ restAddress: rest, transport: "rest", env: BASIC });
const none = () => createAuthenticatedEngineClient({ restAddress: rest, transport: "rest", env: {} });

test("resolveEngineAuthStrategy: explicit SDK strategy wins, CAMUNDA_TOKEN maps to BEARER, else NONE", () => {
  assertEquals(resolveEngineAuthStrategy({}), "NONE");
  assertEquals(resolveEngineAuthStrategy({ CAMUNDA_AUTH_STRATEGY: "basic" }), "BASIC");
  assertEquals(resolveEngineAuthStrategy({ CAMUNDA_AUTH_STRATEGY: "OAUTH", CAMUNDA_TOKEN: "t" }), "OAUTH");
  assertEquals(resolveEngineAuthStrategy({ CAMUNDA_TOKEN: "t" }), "BEARER");
  assertEquals(resolveEngineAuthStrategy({ CAMUNDA_AUTH_STRATEGY: "NONE", CAMUNDA_TOKEN: "t" }), "BEARER");
  let threw = false;
  try {
    resolveEngineAuthStrategy({ CAMUNDA_AUTH_STRATEGY: "BASICK" });
  } catch {
    threw = true;
  }
  assert(threw, "an unknown strategy is a loud boot error, not a silent unauthenticated client");
});

test("the header provider derives Basic / bearer / none from the SDK config", async () => {
  assertEquals(await basic().auth.headers(), { authorization: GOOD });
  const bearer = createAuthenticatedEngineClient({ restAddress: rest, transport: "rest", env: { CAMUNDA_TOKEN: "tkn" } });
  assertEquals(bearer.auth.strategy, "BEARER");
  assertEquals(await bearer.auth.headers(), { authorization: "Bearer tkn" });
  assertEquals(await none().auth.headers(), {});
});

test("the main SDK client authenticates with the same Basic credential", async () => {
  seen.length = 0;
  await basic().client.getTopology();
  assert(
    seen.some((s) => s.path.endsWith("/topology") && s.auth === GOOD),
    "SDK client sent Basic auth",
  );
});

test("the main SDK client sends the CAMUNDA_TOKEN bearer (inverse drift: it used to be ignored)", async () => {
  seen.length = 0;
  const { client } = createAuthenticatedEngineClient({ restAddress: rest, transport: "rest", env: { CAMUNDA_TOKEN: "tkn" } });
  await client.getTopology().catch(() => undefined);
  assert(seen.some((s) => s.path.endsWith("/topology") && s.auth === "Bearer tkn"), "SDK client sent the bearer");
});

test("an explicit env isolates the client from conflicting ambient CAMUNDA_* (deterministic)", async () => {
  const saved = { ...process.env };
  process.env.CAMUNDA_AUTH_STRATEGY = "OAUTH";
  process.env.CAMUNDA_REST_ADDRESS = "http://ambient.invalid:1/v2";
  // The two above are already overridden by the explicit config; this one is a key oca-js hydrates
  // but nwf never sets, so it only stays out when the explicit env replaces process.env wholesale.
  process.env.CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS = "not-a-number";
  try {
    seen.length = 0;
    const { client, auth } = createAuthenticatedEngineClient({ restAddress: rest, transport: "rest", env: { CAMUNDA_TOKEN: "tkn" } });
    assertEquals(auth.strategy, "BEARER");
    await client.getTopology().catch(() => undefined);
    const hits = seen.filter((s) => s.path.endsWith("/topology"));
    assert(hits.length > 0, "request went to the explicit restAddress, not the ambient one");
    assert(hits.every((s) => s.auth === "Bearer tkn"), "explicit bearer sent, no ambient OAUTH override");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test("engineFetch / engineHeaders (the pollers' path): 401 without auth, 200 with", async () => {
  assertEquals((await engineFetch(`${rest}/jobs/search`, { method: "POST", body: "{}" }, { auth: none().auth })).status, 401);
  assertEquals((await engineFetch(`${rest}/jobs/search`, { method: "POST", body: "{}" }, { auth: basic().auth })).status, 200);
  const headers = await engineHeaders({ "content-type": "application/json" }, basic().auth);
  assertEquals(headers["content-type"], "application/json");
  assertEquals((await fetch(`${rest}/incidents/search`, { method: "POST", headers, body: "{}" })).status, 200);
});

test("startup preflight: announces the engine with auth, reports a 401 LOUDLY without", async () => {
  const addr = { restAddress: rest, source: "CAMUNDA_REST_ADDRESS" } as const;
  const ok = { info: [] as string[], warn: [] as string[] };
  await announceEngine(addr, { info: (m) => ok.info.push(m), warn: (m) => ok.warn.push(m) }, { auth: basic().auth });
  assertEquals(ok.warn, []);
  assert(ok.info.some((l) => l.includes("Basic auth")), "boot log names the auth strategy");
  const bad = { info: [] as string[], warn: [] as string[] };
  await announceEngine(addr, { info: (m) => bad.info.push(m), warn: (m) => bad.warn.push(m) }, { auth: none().auth });
  assert(bad.warn.some((l) => l.includes("HTTP 401") && l.includes("AUTHENTICATION FAILED")), "loud auth failure");
});

test("engine-epoch probe: unreachable without auth, reachable with", async () => {
  assertEquals((await probeEngineEpoch(rest, { auth: none().auth })).reachable, false);
  assertEquals(await probeEngineEpoch(rest, { auth: basic().auth }), { reachable: true, epoch: 3 });
});

test("engine-active probe: unknown without auth, ACTIVE with", async () => {
  assertEquals(await makeEngineActiveProbe({ restAddress: rest, auth: none().auth })("1"), null);
  assertEquals(await makeEngineActiveProbe({ restAddress: rest, auth: basic().auth })("1"), true);
});

test("delivery-graph progress full-variable read: undefined without auth, value with", async () => {
  const prev = process.env.CAMUNDA_REST_ADDRESS;
  process.env.CAMUNDA_REST_ADDRESS = rest;
  try {
    assertEquals(await fetchFullVariableValue("7", { auth: none().auth }), undefined);
    assertEquals(await fetchFullVariableValue("7", { auth: basic().auth }), "full");
  } finally {
    if (prev === undefined) delete process.env.CAMUNDA_REST_ADDRESS;
    else process.env.CAMUNDA_REST_ADDRESS = prev;
  }
});

test("demand reader uses the process-wide provider: fails without auth, reads with", async () => {
  const prev = process.env.CAMUNDA_REST_ADDRESS;
  process.env.CAMUNDA_REST_ADDRESS = rest;
  try {
    setEngineAuth(none().auth);
    assertEquals(await readDemand(), undefined);
    setEngineAuth(basic().auth);
    assertEquals(await readDemand(), []);
    setEngineAuth(staticEngineAuth({}));
  } finally {
    resetEngineAuthForTest();
    if (prev === undefined) delete process.env.CAMUNDA_REST_ADDRESS;
    else process.env.CAMUNDA_REST_ADDRESS = prev;
  }
});

test("engineHeaders/engineFetch fail soft: a rejecting auth provider never throws out of a poll pass", async () => {
  const failing: EngineAuth = {
    strategy: "OAUTH",
    headers: async () => {
      throw new Error("token endpoint down");
    },
  };
  const origError = console.error;
  console.error = () => {};
  try {
    const h = await engineHeaders({ "content-type": "application/json" }, failing);
    assertEquals(h, { "content-type": "application/json" });
    let called = 0;
    const res = await engineFetch(
      "http://engine.invalid/v2/x",
      { method: "POST" },
      {
        auth: failing,
        fetchImpl: async () => {
          called++;
          return new Response("", { status: 401 });
        },
      },
    );
    assertEquals(called, 1);
    assertEquals(res.status, 401);
  } finally {
    console.error = origError;
  }
});

test("credential values are forwarded verbatim (significant whitespace is not trimmed)", () => {
  // nwf never trims what it hands on: the config it builds carries every credential as given (the
  // SDK's own config hydration then applies its normalisation to every strategy alike).
  const bearer = engineClientConfig({ restAddress: rest, env: { CAMUNDA_TOKEN: " tkn " } });
  assertEquals(bearer.CAMUNDA_BEARER_TOKEN, " tkn ");
  const basicCfg = engineClientConfig({ restAddress: rest, env: { ...BASIC, CAMUNDA_BASIC_AUTH_PASSWORD: " pw " } });
  assertEquals(basicCfg.CAMUNDA_BASIC_AUTH_PASSWORD, " pw ");
});

test("a stalled header provider does not outlast the caller's abort deadline", async () => {
  const stalled: EngineAuth = { strategy: "OAUTH", headers: () => new Promise(() => undefined) };
  const started = Date.now();
  let err: unknown;
  try {
    await engineFetch(`${rest}/topology`, { signal: AbortSignal.timeout(50) }, { auth: stalled });
  } catch (e) {
    err = e;
  }
  assert(err instanceof Error && err.name === "TimeoutError", `aborted with the signal's reason, got ${String(err)}`);
  assert(Date.now() - started < 2000, "returned promptly at the deadline");
  const ac = new AbortController();
  ac.abort();
  let pre: unknown;
  try {
    await engineHeaders({}, stalled, ac.signal);
  } catch (e) {
    pre = e;
  }
  assert(pre !== undefined, "an already-aborted signal rejects immediately");
});

test("with NO caller signal a stalled provider is bounded by the default deadline and fails soft", async () => {
  const stalled: EngineAuth = { strategy: "OAUTH", headers: () => new Promise(() => undefined) };
  const started = Date.now();
  const h = await engineHeaders({ "content-type": "application/json" }, stalled, undefined, 50);
  assertEquals(h, { "content-type": "application/json" }, "sent unauthenticated, never hangs the pass");
  assert(Date.now() - started < 2000, "returned promptly at the default deadline");
});

test("auth outage backoff: skips the provider inside the window, caps at 60s, resets on first success (issue #1122)", async () => {
  let now = 0;
  setEngineAuthClockForTest(() => now);
  let calls = 0;
  let healthy = false;
  const flaky: EngineAuth = {
    strategy: "OAUTH",
    headers: async () => {
      calls++;
      if (!healthy) throw new Error("token endpoint down");
      return { authorization: "Bearer ok" };
    },
  };
  const origError = console.error;
  console.error = () => {};
  try {
    await engineHeaders({}, flaky);
    assertEquals(calls, 1);
    // Inside the window: fail soft WITHOUT calling (and waiting on) the provider.
    assertEquals(await engineHeaders({ a: "b" }, flaky), { a: "b" });
    assertEquals(calls, 1, "provider skipped during the backoff window");
    // Drive many failures: the delay never exceeds the cap, so polling never stalls longer than 60s.
    for (let i = 0; i < 20; i++) {
      now = engineAuthBackoff(flaky)?.retryAt ?? now;
      await engineHeaders({}, flaky);
      const b = engineAuthBackoff(flaky);
      assert(b !== undefined && b.delayMs <= ENGINE_AUTH_BACKOFF_MAX_MS, `delay capped, got ${b?.delayMs}`);
    }
    assertEquals(engineAuthBackoff(flaky)?.delayMs, ENGINE_AUTH_BACKOFF_MAX_MS, "reaches the cap");
    // Recovery: once the window expires and auth works, the first success resets the backoff.
    healthy = true;
    now = engineAuthBackoff(flaky)?.retryAt ?? now;
    assertEquals(await engineHeaders({}, flaky), { authorization: "Bearer ok" });
    assertEquals(engineAuthBackoff(flaky), undefined, "backoff reset on first success");
    const before = calls;
    assertEquals(await engineHeaders({}, flaky), { authorization: "Bearer ok" });
    assertEquals(calls, before + 1, "healthy provider is called every request");
  } finally {
    console.error = origError;
    setEngineAuthClockForTest();
  }
});

test("engineHeaderSource resolves auth PER REQUEST (no stale token snapshot across a long sweep)", async () => {
  let n = 0;
  const rotating: EngineAuth = { strategy: "OAUTH", headers: async () => ({ authorization: `Bearer t${++n}` }) };
  const source = engineHeaderSource({ accept: "application/json" }, rotating);
  assertEquals(await resolveEngineHeaders(source), { accept: "application/json", authorization: "Bearer t1" });
  assertEquals(await resolveEngineHeaders(source), { accept: "application/json", authorization: "Bearer t2" });
  assertEquals(await resolveEngineHeaders({ a: "b" }), { a: "b" }, "a fixed map passes through");
});

test("the requested transport is honoured for every strategy (no auth-driven REST pin, issue #1486)", () => {
  assertEquals(resolveEngineTransport(undefined), "auto");
  assertEquals(resolveEngineTransport("auto"), "auto");
  assertEquals(resolveEngineTransport("rest"), "rest");
});

// A real OAUTH-configured SDK client against a local token-endpoint stub: proves the OAuth config is
// forwarded into the SDK and that the SDK requests and the raw `engineFetch` side channel share ONE
// token cache (reuse) and both pick up a refreshed token once it expires.
test("OAUTH: the SDK client and engineFetch share one token cache (reuse + refresh)", async () => {
  let issued = 0;
  const tokenCalls: string[] = [];
  const engineAuths: string[] = [];
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      if (req.url === "/token") {
        tokenCalls.push(body);
        issued += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: `tok${issued}`, token_type: "Bearer", expires_in: 3600 }));
        return;
      }
      engineAuths.push(req.headers.authorization ?? "");
      const ok = req.headers.authorization === `Bearer tok${issued}`;
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify(ok ? { items: [], brokers: [] } : { title: "Unauthorized" }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const { port } = srv.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const env = {
      CAMUNDA_AUTH_STRATEGY: "OAUTH",
      CAMUNDA_CLIENT_ID: "cid",
      CAMUNDA_CLIENT_SECRET: "csecret",
      CAMUNDA_OAUTH_URL: `${base}/token`,
      CAMUNDA_TOKEN_AUDIENCE: "zeebe-api",
    };
    const { client, auth } = createAuthenticatedEngineClient({ restAddress: `${base}/v2`, transport: "rest", env });
    assertEquals(auth.strategy, "OAUTH");
    await client.getTopology();
    assertEquals((await engineFetch(`${base}/v2/jobs/search`, { method: "POST", body: "{}" }, { auth })).status, 200);
    await client.getTopology();
    assertEquals(issued, 1, "one token reused across SDK requests and engineFetch");
    assert(tokenCalls[0]?.includes("client_id=cid") && tokenCalls[0].includes("csecret"), "OAuth credentials forwarded");
    assert(tokenCalls[0]?.includes("zeebe-api"), "OAuth audience forwarded");
    assert(engineAuths.every((a) => a === "Bearer tok1"), "both paths sent the shared token");

    // Refresh: clear the shared cache's token (token invalidated, e.g. expiry), then both paths must use the new one.
    client.clearAuthCache({ disk: false, memory: true });
    engineAuths.length = 0;
    assertEquals((await engineFetch(`${base}/v2/jobs/search`, { method: "POST", body: "{}" }, { auth })).status, 200);
    await client.getTopology();
    assertEquals(issued, 2, "the cleared token was refreshed once and shared");
    assert(engineAuths.every((a) => a === "Bearer tok2"), "both paths use the refreshed token");
  } finally {
    srv.close();
  }
});

test("caller deadline expiries while auth is failing follow the capped backoff; first success resets it (issue #1127)", async () => {
  let now = 0;
  setEngineAuthClockForTest(() => now);
  let calls = 0;
  let healthy = false;
  // A stalled provider: only the CALLER's deadline ever ends the wait (no provider rejection).
  const stalled: EngineAuth = {
    strategy: "OAUTH",
    headers: () => {
      calls++;
      return healthy ? Promise.resolve({ authorization: "Bearer ok" }) : new Promise(() => undefined);
    },
  };
  const expire = async (): Promise<unknown> => {
    const ac = new AbortController();
    const p = engineHeaders({}, stalled, ac.signal);
    ac.abort(new Error("caller deadline"));
    try {
      await p;
    } catch (e) {
      return e;
    }
    return undefined;
  };
  try {
    const first = await expire();
    assert(first instanceof Error && first.message === "caller deadline", "caller abort still rejects with its reason");
    assertEquals(calls, 1);
    assertEquals(engineAuthBackoff(stalled)?.delayMs, ENGINE_AUTH_BACKOFF_MIN_MS, "a deadline expiry opens the backoff");
    // Inside the window: no new wait on the stalled provider (no repeated deadline-long waits).
    assertEquals(await engineHeaders({ a: "b" }, stalled, AbortSignal.timeout(60_000)), { a: "b" });
    assertEquals(calls, 1, "provider skipped during the backoff window");
    let expected = ENGINE_AUTH_BACKOFF_MIN_MS;
    for (let i = 0; i < 20; i++) {
      now = engineAuthBackoff(stalled)?.retryAt ?? now;
      await expire();
      expected = Math.min(expected * 2, ENGINE_AUTH_BACKOFF_MAX_MS);
      assertEquals(engineAuthBackoff(stalled)?.delayMs, expected, `capped doubling at step ${i}`);
    }
    assertEquals(engineAuthBackoff(stalled)?.delayMs, ENGINE_AUTH_BACKOFF_MAX_MS, "reaches the cap");
    healthy = true;
    now = engineAuthBackoff(stalled)?.retryAt ?? now;
    assertEquals(await engineHeaders({}, stalled, AbortSignal.timeout(60_000)), { authorization: "Bearer ok" });
    assertEquals(engineAuthBackoff(stalled), undefined, "first success resets the backoff");
  } finally {
    setEngineAuthClockForTest();
  }
});

test("overlapping deadline expiries each count toward doubling; a stale failure cannot resurrect a cleared backoff", async () => {
  setEngineAuthClockForTest(() => 0);
  const pending: Array<{ resolve: (h: Record<string, string>) => void }> = [];
  const p: EngineAuth = {
    strategy: "OAUTH",
    headers: () => new Promise((resolve) => pending.push({ resolve })),
  };
  try {
    const a = new AbortController();
    const b = new AbortController();
    const pa = engineHeaders({}, p, a.signal).catch(() => undefined);
    const pb = engineHeaders({}, p, b.signal).catch(() => undefined);
    a.abort(new Error("a"));
    b.abort(new Error("b"));
    await pa;
    await pb;
    assertEquals(engineAuthBackoff(p)?.delayMs, ENGINE_AUTH_BACKOFF_MIN_MS * 2, "second overlapping expiry doubles");

    // Stale-failure ordering: an old attempt starts, a newer attempt succeeds, then the old one expires.
    setEngineAuthClockForTest(() => 0);
    pending.length = 0;
    const old = new AbortController();
    const pOld = engineHeaders({}, p, old.signal).catch((e: unknown) => e);
    const pNew = engineHeaders({}, p, AbortSignal.timeout(60_000));
    pending[1].resolve({ authorization: "Bearer ok" });
    assertEquals(await pNew, { authorization: "Bearer ok" });
    old.abort(new Error("old deadline"));
    const err = await pOld;
    assert(err instanceof Error && err.message === "old deadline", "stale caller abort still propagates");
    assertEquals(engineAuthBackoff(p), undefined, "stale failure does not recreate the backoff");
  } finally {
    setEngineAuthClockForTest();
  }
});
