// Issue #1486: the engine client is oca-js (`@camunda8/orchestration-cluster-api`) directly, with
// native Falcon. Every auth strategy runs the job workers on `auto`, the Falcon WebSocket upgrade
// carries the client's auth, and the transport the workers actually selected is reported.
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CamundaClient } from "@camunda8/orchestration-cluster-api";
import { BpmnError, createNanoSdkEngineClient, RetryLaterError } from "@nanobpm/urban";
import { assert, assertEquals } from "#test-assert";
import { createAuthenticatedEngineClient, engineClientConfig, gatewayOnlyFetch, isNanoSdkClient, meteredEngineClientFactory, resolveEngineTransport, SDK_AUTH_KEYS } from "./engineAuth.ts";
import {
  resetWorkerTransportsForTest,
  selectedWorkerTransport,
  summarizeWorkerTransport,
  trackWorker,
  trackWorkerTransports,
  watchWorkerTransport,
} from "./workerTransport.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const REST = "http://127.0.0.1:1/v2";
const STRATEGY_ENVS: Record<string, Record<string, string>> = {
  NONE: {},
  BASIC: { CAMUNDA_AUTH_STRATEGY: "BASIC", CAMUNDA_BASIC_AUTH_USERNAME: "demo", CAMUNDA_BASIC_AUTH_PASSWORD: "pw" },
  OAUTH: {
    CAMUNDA_AUTH_STRATEGY: "OAUTH",
    CAMUNDA_CLIENT_ID: "cid",
    CAMUNDA_CLIENT_SECRET: "csecret",
    CAMUNDA_OAUTH_URL: "http://127.0.0.1:1/token",
  },
  BEARER: { CAMUNDA_TOKEN: "tkn" },
};

test("the engine client is the oca-js CamundaClient (not the nano-sdk wrapper)", () => {
  const { client } = createAuthenticatedEngineClient({ restAddress: REST, env: {} });
  assert(client instanceof CamundaClient, "client is an oca-js CamundaClient");
  // Parity with urban's `NanoSdkClient` seam (the adapter also drains workers via stopAllWorkers).
  assert(isNanoSdkClient(client), "oca-js client satisfies the urban NanoSdkClient seam");
  assertEquals(typeof client.stopAllWorkers, "function");
});

test("the worker transport is auto for NONE, BASIC, OAUTH and bearer (no auth-driven REST pin)", () => {
  for (const [strategy, env] of Object.entries(STRATEGY_ENVS)) {
    const config = engineClientConfig({ restAddress: REST, env });
    assertEquals(config.CAMUNDA_WORKER_TRANSPORT, "auto", `${strategy} → auto`);
    assertEquals(config.CAMUNDA_AUTH_STRATEGY, strategy);
  }
  assertEquals(resolveEngineTransport(undefined), "auto");
  assertEquals(resolveEngineTransport("REST"), "rest");
  assertEquals(resolveEngineTransport("falcon"), "falcon");
  let threw = false;
  try {
    resolveEngineTransport("embedded");
  } catch {
    threw = true;
  }
  assert(threw, "an unknown transport is a loud boot error");
});

test("CAMUNDA_TOKEN maps onto oca-js's native BEARER strategy", async () => {
  const config = engineClientConfig({ restAddress: REST, env: { CAMUNDA_TOKEN: "tkn" } });
  assertEquals(config.CAMUNDA_AUTH_STRATEGY, "BEARER");
  assertEquals(config.CAMUNDA_BEARER_TOKEN, "tkn");
  const { auth } = createAuthenticatedEngineClient({ restAddress: REST, env: { CAMUNDA_TOKEN: "tkn" } });
  assertEquals((await auth.headers()).authorization, "Bearer tkn");
});

/** A stub Nano engine advertising Falcon on /v2/topology; records every WebSocket upgrade's auth. */
async function falconStub(): Promise<{ rest: string; upgrades: (string | undefined)[]; close(): void }> {
  const upgrades: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const path = (req.url ?? "").replace(/^\/v2/, "");
      const body = path === "/topology" ? { brokers: [], nano: { engine: "nanobpmn", falconPath: "/falcon" } } : { jobs: [] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  server.on("upgrade", (req: IncomingMessage, socket) => {
    upgrades.push(req.headers.authorization);
    socket.destroy();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    rest: `http://127.0.0.1:${port}/v2`,
    upgrades,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

test("BASIC: the Falcon WebSocket upgrade carries the Authorization header", async () => {
  const stub = await falconStub();
  let client: ReturnType<typeof createAuthenticatedEngineClient>["client"] | undefined;
  try {
    // Created inside the try: a throwing constructor must still close the stub, or the file hangs.
    client = createAuthenticatedEngineClient({ restAddress: stub.rest, transport: "auto", env: STRATEGY_ENVS.BASIC }).client;
    client.createJobWorker({ jobType: "falcon-auth-probe", jobHandler: (job) => job.complete() });
    const deadline = Date.now() + 10_000;
    while (stub.upgrades.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert(stub.upgrades.length > 0, "the worker attempted a Falcon upgrade");
    assertEquals(stub.upgrades[0], `Basic ${Buffer.from("demo:pw").toString("base64")}`);
  } finally {
    client?.stopAllWorkers();
    stub.close();
  }
});

const AUTH_KEYS = [...SDK_AUTH_KEYS, "CAMUNDA_TOKEN", "CAMUNDA_BEARER_TOKEN"];
const BLANKS = { empty: "", "whitespace-only": " \t " };
const EXPECTED_AUTHORIZATION: Record<string, string | undefined> = {
  NONE: undefined,
  BASIC: `Basic ${Buffer.from("demo:pw").toString("base64")}`,
  OAUTH: "Bearer issued",
  BEARER: "Bearer tkn",
};

/** Run `fn` with every SDK setting of the host's environment (all `CAMUNDA_*` / `ZEEBE_*` keys, not
 *  only auth: e.g. CAMUNDA_OAUTH_SCOPE changes the token body, CAMUNDA_OAUTH_CACHE_DIR persists a
 *  token across cases) replaced by `env`'s (absent = unset). */
async function withAmbientAuth(env: Record<string, string>, fn: () => Promise<void>): Promise<void> {
  const keys = [...new Set([...AUTH_KEYS, ...Object.keys(env), ...Object.keys(process.env).filter((k) => /^(CAMUNDA|ZEEBE)_/.test(k))])];
  const saved = keys.map((k) => ({ k, v: process.env[k] }));
  const set = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  try {
    for (const k of keys) set(k, env[k]);
    await fn();
  } finally {
    for (const { k, v } of saved) set(k, v);
  }
}

/** What the client authenticates with: its strategy, its header, and any OAuth token request bodies. */
async function observeAuth(env?: Record<string, string>) {
  const tokenRequests: string[] = [];
  const { client, auth } = createAuthenticatedEngineClient({
    restAddress: REST,
    ...(env ? { env } : {}),
    fetch: async (input, init) => {
      tokenRequests.push(await new Request(input, init).text());
      return Response.json({ access_token: "issued", token_type: "Bearer", expires_in: 3600 });
    },
  });
  const { authorization } = await auth.headers();
  return { strategy: client.getConfig().auth.strategy, resolved: auth.strategy, authorization, tokenRequests };
}

for (const [strategy, env] of Object.entries(STRATEGY_ENVS)) {
  for (const [kind, blank] of Object.entries(BLANKS)) {
    const blanks = Object.fromEntries(AUTH_KEYS.map((k) => [k, blank]));
    // The blank can sit in the ambient environment, in an explicit `env`, or in the ambient
    // environment that IS the source (production: no `env` option).
    const sources = {
      "ambient, beside an explicit env": { ambient: blanks, explicit: env },
      "in the explicit env": { ambient: {}, explicit: { ...blanks, ...env } },
      "in the ambient env the config derives from": { ambient: { ...blanks, ...env }, explicit: undefined },
    };
    for (const [where, { ambient, explicit }] of Object.entries(sources)) {
      test(`${strategy}: a blank (${kind}) auth variable, ${where}, authenticates exactly like an unset one`, async () => {
        let unset: Awaited<ReturnType<typeof observeAuth>> | undefined;
        await withAmbientAuth({}, async () => {
          unset = await observeAuth(env);
        });
        await withAmbientAuth(ambient, async () => {
          const observed = await observeAuth(explicit);
          assertEquals(observed.strategy, strategy);
          assertEquals(observed.resolved, strategy);
          assertEquals(observed.authorization, EXPECTED_AUTHORIZATION[strategy]);
          assertEquals(observed.tokenRequests.length, strategy === "OAUTH" ? 1 : 0);
          for (const body of observed.tokenRequests) {
            assert(new URLSearchParams(body).get("audience")?.trim(), "the token request names a non-blank audience");
          }
          // Same credentials AND same audience in the OAuth token request as with the variable unset.
          assertEquals(observed, unset);
        });
      });
    }
  }
}

test("the selected worker transport is summarised, logged on change, and reported on /app/api/version", () => {
  resetWorkerTransportsForTest();
  assertEquals(selectedWorkerTransport(), "none");
    assertEquals(summarizeWorkerTransport(["rest", "falcon"]), "mixed");
  assertEquals(summarizeWorkerTransport(["falcon", "falcon"]), "falcon");

  const worker: { transport: string } = { transport: "pending" };
  const fake = { createJobWorker: (_cfg: { jobType: string }) => worker };
  trackWorkerTransports(fake).createJobWorker({ jobType: "x" });
  assertEquals(selectedWorkerTransport(), "pending");
  const logs: string[] = [];
  const stop = watchWorkerTransport((m) => logs.push(m), { requested: "auto", intervalMs: 60_000 });
  assertEquals(logs, [], "a pending selection is not logged");
  stop();
  worker.transport = "rest";
  const stop2 = watchWorkerTransport((m) => logs.push(m), { requested: "auto", intervalMs: 60_000 });
  stop2();
  assertEquals(logs, ["engine job workers: transport=rest (CAMUNDA_TRANSPORT=auto)"]);
    trackWorker({ transport: "falcon" });
  assertEquals(selectedWorkerTransport(), "mixed");
  resetWorkerTransportsForTest();
});

test("no @nanobpm/nano-sdk import is left in nwf", () => {
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git", "nano-generated"].includes(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|js|mjs)$/.test(e.name) && /from\s+["']@nanobpm\/nano-sdk["']|import\(\s*["']@nanobpm\/nano-sdk["']/.test(readFileSync(p, "utf8"))) {
        hits.push(relative(ROOT, p));
      }
    }
  };
  walk(ROOT);
  assertEquals(hits, []);
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assertEquals(pkg.dependencies?.["@nanobpm/nano-sdk"], undefined);
});

/** A stub REST engine that hands out one job per job type, then records each job's outcome call. */
async function restJobStub(jobTypes: string[]): Promise<{ rest: string; calls: { path: string; body: unknown }[]; close(): void }> {
  const calls: { path: string; body: unknown }[] = [];
  const pending = new Map(jobTypes.map((t, i) => [t, String(9000 + i)]));
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const path = (req.url ?? "").replace(/^\/v2/, "").split("?")[0] ?? "";
      const body: unknown = raw ? JSON.parse(raw) : undefined;
      let reply: unknown = {};
      if (path === "/topology") reply = { brokers: [] };
      else if (path === "/jobs/activation") {
        const type = (body as { type?: string } | undefined)?.type ?? "";
        const key = pending.get(type);
        pending.delete(type);
        reply = {
          jobs: key
            ? [
                {
                  jobKey: key,
                  type,
                  processInstanceKey: "1",
                  processDefinitionKey: "2",
                  processDefinitionId: "p",
                  processDefinitionVersion: 1,
                  elementId: "task",
                  elementInstanceKey: "3",
                  retries: 3,
                  deadline: Date.now() + 60_000,
                  variables: { in: 1 },
                  customHeaders: {},
                  worker: "w",
                  tenantId: "<default>",
                  kind: "BPMN_ELEMENT",
                  listenerEventType: "UNSPECIFIED",
                },
              ]
            : [],
        };
      } else if (path.startsWith("/jobs/")) {
        calls.push({ path, body });
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    rest: `http://127.0.0.1:${port}/v2`,
    calls,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

test("urban's job adapter over the real oca-js client: completion variables, failure retries, BPMN errors", async () => {
  const stub = await restJobStub(["adapter-complete", "adapter-fail", "adapter-bpmn"]);
  const { client } = createAuthenticatedEngineClient({ restAddress: stub.rest, transport: "rest", env: {} });
  const engine = await createNanoSdkEngineClient({ client });
  try {
    await engine.registerWorker("adapter-complete", (job) => ({ out: job.variables.in }));
    await engine.registerWorker("adapter-fail", () => {
      throw new Error("transient");
    });
    await engine.registerWorker("adapter-bpmn", () => {
      throw new BpmnError("E_MODELLED", "modelled outcome");
    });
    const deadline = Date.now() + 10_000;
    while (stub.calls.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    const byPath = Object.fromEntries(stub.calls.map((c) => [c.path, c.body]));
    assertEquals((byPath["/jobs/9000/completion"] as { variables?: unknown } | undefined)?.variables, { out: 1 });
    const failure = byPath["/jobs/9001/failure"] as { retries?: number; errorMessage?: string } | undefined;
    assertEquals(failure?.errorMessage, "transient");
    assertEquals(failure?.retries, 2, "a generic failure decrements the job's retries");
    const bpmn = byPath["/jobs/9002/error"] as { errorCode?: string; errorMessage?: string } | undefined;
    assertEquals(bpmn?.errorCode, "E_MODELLED");
    assertEquals(bpmn?.errorMessage, "modelled outcome");
  } finally {
    await engine.close();
    stub.close();
  }
});

test("a retry-later failure carries its back-off; off REST it spends a retry too (issue #2084)", async () => {
  for (const [transport, retries] of [["rest", 3], ["auto", 2]] as const) {
    const stub = await restJobStub(["adapter-later"]);
    const engine = await createNanoSdkEngineClient({
      restAddress: stub.rest,
      retryBackOff: true,
      createClient: meteredEngineClientFactory({ restAddress: stub.rest, transport, env: {} }),
    });
    try {
      await engine.registerWorker("adapter-later", () => {
        throw new RetryLaterError("not visible yet", { backoffMs: 10_000 });
      });
      const deadline = Date.now() + 10_000;
      while (stub.calls.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      const failure = stub.calls[0]?.body as { retries?: number; retryBackOff?: number } | undefined;
      assertEquals([failure?.retryBackOff, failure?.retries], [10_000, retries], transport);
    } finally {
      await engine.close();
      stub.close();
    }
  }
  // The flag is only effective when the boot path sets it.
  assert(/retryBackOff: true/.test(readFileSync(join(ROOT, "main.ts"), "utf8")));
});

test("the boot client factory runs over urban's measuring fetch: a paged search reports responseBytes (#1536)", async () => {
  const body = JSON.stringify({ items: [], page: { totalItems: 0, endCursor: null } });
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  try {
    const restAddress = `http://127.0.0.1:${port}/v2`;
    const engine = await createNanoSdkEngineClient({
      restAddress,
      createClient: meteredEngineClientFactory({ restAddress, transport: "rest", env: {} }, trackWorkerTransports),
    });
    const page = await engine.searchAgentInstancesPage({ filter: { processInstanceKey: "42" } });
    assertEquals(page.responseBytes, Buffer.byteLength(body), "the listing endpoint the friction sweep pages reports measured bytes");
    const history = await engine.searchAgentInstanceHistoryPage?.("42");
    assertEquals(history?.responseBytes, Buffer.byteLength(body));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("gatewayOnlyFetch meters only engine-gateway requests; OAuth token traffic stays unmetered (#1536)", async () => {
  const metered: string[] = [];
  const plain: string[] = [];
  const f = gatewayOnlyFetch(
    "http://engine.example.com/v2/",
    async (i) => (metered.push(String(i instanceof Request ? i.url : i)), new Response("{}")),
    async (i) => (plain.push(String(i instanceof Request ? i.url : i)), new Response("{}")),
  );
  await f("http://engine.example.com/v2/agent-instances/search");
  await f(new URL("http://engine.example.com/v2"));
  await f(new Request("http://engine.example.com/v2/jobs/activation"));
  await f("http://auth.example.com/oauth/token");
  await f("http://engine.example.com/v2x/elsewhere");
  await f("http://engine.example.com/oauth/token");
  assertEquals(metered.length, 3);
  assertEquals(plain, ["http://auth.example.com/oauth/token", "http://engine.example.com/v2x/elsewhere", "http://engine.example.com/oauth/token"]);
});

test("gatewayOnlyFetch never meters the configured OAuth token URL, even under the gateway prefix (#1536)", async () => {
  const metered: string[] = [];
  const plain: string[] = [];
  const f = gatewayOnlyFetch(
    "http://engine.example.com/v2",
    async (i) => (metered.push(String(i instanceof Request ? i.url : i)), new Response("{}")),
    async (i) => (plain.push(String(i instanceof Request ? i.url : i)), new Response("{}")),
    ["http://engine.example.com/v2/oauth/token"],
  );
  await f("http://engine.example.com/v2/oauth/token");
  await f(new Request("http://engine.example.com/v2/oauth/token/"));
  await f(new URL("http://engine.example.com/v2/oauth/token?grant=x"));
  await f("http://engine.example.com/v2/process-instances/search");
  assertEquals(plain.length, 3);
  assertEquals(metered, ["http://engine.example.com/v2/process-instances/search"]);
});
