import assert from "node:assert/strict";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { Duplex } from "node:stream";
import { afterEach, test } from "node:test";
import { inspect } from "node:util";
import { fetchBaseRequiresLinearHistory, fetchPrFiles, fetchPrHead, fetchPrMeta } from "./github.ts";
import { classifyGithubError, githubQuotaPools, resetGithubBudgetForTests, withGithubCancel, withGithubReadRetry } from "./githubTransient.ts";
import { GithubHttpClient, setSharedGithubHttpClientForTests } from "./githubHttpClient.ts";
import { drainGithubCalls, resetGithubUsageForTests } from "./githubUsage.ts";

const FAKE_TOKEN = "ghp_FAKEfakeFAKEfake0123456789";

interface Fake {
  url: string;
  connections: number;
  requests: Array<{ method: string; url: string; auth: string | undefined }>;
  close(): Promise<void>;
}

async function fakeServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<Fake> {
  const server = http.createServer((req, res) => {
    fake.requests.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization });
    handler(req, res);
  });
  const fake: Fake = {
    url: "",
    connections: 0,
    requests: [],
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  server.on("connection", () => fake.connections++);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

/** A connection that accepts writes but never connects or answers — a dropped SYN. */
function hangingSocket(): Duplex {
  return new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function client(fake: Fake, extra: ConstructorParameters<typeof GithubHttpClient>[0] = {}): GithubHttpClient {
  const c = new GithubHttpClient({ baseUrl: fake.url, tokenSource: async () => FAKE_TOKEN, ...extra });
  cleanups.push(() => c.close());
  return c;
}

test("sequential submit-path reads reuse one keep-alive connection", async () => {
  const fake = await fakeServer((req, res) => {
    if (req.url?.startsWith("/repos/o/r/pulls/7")) return json(res, 200, { title: "feat: x", body: "b", head: { ref: "h", sha: "s", repo: { full_name: "o/r" } }, base: { ref: "main" }, created_at: "2026-01-01T00:00:00Z" });
    return json(res, 200, []);
  });
  cleanups.push(() => fake.close());
  for (const [k, v] of [["NANO_PR_GITHUB_TRANSPORT", "gh"], ["NANO_PR_GITHUB_HTTP_CLIENT", "on"]] as const) {
    const prev = process.env[k];
    process.env[k] = v;
    cleanups.push(() => {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    });
  }
  setSharedGithubHttpClientForTests(client(fake));
  cleanups.push(() => setSharedGithubHttpClientForTests(null));

  const meta = await fetchPrMeta("o/r", 7, "", 5_000);
  assert.equal(meta?.title, "feat: x");
  assert.equal(meta?.baseRef, "main");
  const head = await fetchPrHead("o/r", 7, "", { timeoutMs: 5_000 });
  assert.equal(head?.headSha, "s");
  await fetchBaseRequiresLinearHistory("o/r", "main", "");
  assert.ok(fake.requests.length >= 3, `expected ≥3 requests, saw ${fake.requests.length}`);
  assert.equal(fake.connections, 1, "every read rode the same connection");
});

test("a hanging connect is abandoned at the connect timeout and retried; the read then succeeds", async () => {
  const fake = await fakeServer((_req, res) => json(res, 200, { ok: true }));
  cleanups.push(() => fake.close());
  let calls = 0;
  const c = client(fake, {
    connectTimeoutMs: 100,
    createConnection: (_o, fallback) => (++calls === 1 ? hangingSocket() : fallback()),
  });
  const t0 = Date.now();
  const out = await c.getJson("x", { site: "test.hang", timeoutMs: 5_000 });
  assert.deepEqual(out, { ok: true });
  assert.equal(calls, 2);
  assert.ok(Date.now() - t0 < 2_000);
});

test("a connect that never completes fails after the bounded retries", async () => {
  const fake = await fakeServer((_req, res) => json(res, 200, {}));
  cleanups.push(() => fake.close());
  let calls = 0;
  const c = client(fake, { connectTimeoutMs: 50, connectRetries: 2, createConnection: () => (calls++, hangingSocket()) });
  await assert.rejects(c.getJson("x", { site: "test.hang" }), /timed out/);
  assert.equal(calls, 3);
});

test("a non-idempotent request that may have been sent is not retried; a GET is", async () => {
  const fake = await fakeServer((req) => req.socket.destroy());
  cleanups.push(() => fake.close());
  const c = client(fake);
  await assert.rejects(c.request({ method: "POST", path: "repos/o/r/issues/1/comments", site: "test.post", body: "{}" }));
  assert.equal(fake.requests.filter((r) => r.method === "POST").length, 1, "POST sent once, never retried");
  await assert.rejects(c.request({ method: "GET", path: "x", site: "test.get" }));
  assert.equal(fake.requests.filter((r) => r.method === "GET").length, 3, "GET retried (bounded)");
});

test("a 401 refreshes the token exactly once, then retries once", async () => {
  let n = 0;
  const fake = await fakeServer((_req, res) => json(res, ++n === 1 ? 401 : 200, { n }));
  cleanups.push(() => fake.close());
  let fetched = 0;
  const c = client(fake, { tokenSource: async () => (fetched++, FAKE_TOKEN) });
  assert.deepEqual(await c.getJson("x", { site: "test.401" }), { n: 2 });
  assert.equal(fetched, 2);

  const always = await fakeServer((_req, res) => json(res, 401, { message: "Bad credentials" }));
  cleanups.push(() => always.close());
  let fetched2 = 0;
  const c2 = client(always, { tokenSource: async () => (fetched2++, FAKE_TOKEN) });
  const err = await c2.getJson("x", { site: "test.401" }).catch((e: unknown) => e);
  assert.ok(err instanceof Error);
  assert.equal(fetched2, 2, "exactly one refresh");
  assert.equal(always.requests.length, 2, "exactly one retry");
  assert.ok(!String(err.message).includes(FAKE_TOKEN));
});

test("the token is sent to the API origin only and dropped on a cross-host redirect", async () => {
  const other = await fakeServer((_req, res) => json(res, 200, { landed: true }));
  cleanups.push(() => other.close());
  const api = await fakeServer((req, res) => {
    if (req.url === "/same") {
      res.writeHead(302, { location: "/final" });
      return res.end();
    }
    if (req.url === "/final") return json(res, 200, { same: true });
    res.writeHead(302, { location: `${other.url}/elsewhere` });
    res.end();
  });
  cleanups.push(() => api.close());
  const c = client(api);
  assert.deepEqual(await c.getJson("away", { site: "test.redirect" }), { landed: true });
  assert.equal(api.requests[0]?.auth, `Bearer ${FAKE_TOKEN}`);
  assert.equal(other.requests[0]?.auth, undefined, "no token to another host");
  await c.getJson("same", { site: "test.redirect" });
  assert.equal(api.requests.at(-1)?.auth, `Bearer ${FAKE_TOKEN}`);
});

test("the token never leaks into logs, errors, inspection, env or child processes", async () => {
  const fake = await fakeServer((req, res) => json(res, 500, { echoed: req.headers.authorization ? "auth-present" : "none" }));
  cleanups.push(() => fake.close());
  const logged: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
  console.warn = console.log;
  console.error = console.log;
  try {
    const c = client(fake, { connectRetries: 0 });
    const err = await c.getJson("x", { site: "test.leak" }).catch((e: unknown) => e);
    assert.ok(err instanceof Error);
    const surfaces = [String(err.message), String(err.stack), JSON.stringify(err), inspect(err, { depth: 5 }), inspect(c, { depth: 5 }), JSON.stringify(c), ...logged];
    for (const s of surfaces) assert.ok(!s.includes(FAKE_TOKEN), `token leaked: ${s}`);
    assert.ok(!Object.values(process.env).some((v) => v?.includes(FAKE_TOKEN)), "never written to process.env");
    // A child process inherits nothing token-bearing.
    const { execFileSync } = await import("node:child_process");
    const childEnv = execFileSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"]).toString();
    assert.ok(!childEnv.includes(FAKE_TOKEN));
  } finally {
    Object.assign(console, orig);
  }
});

function useSharedClient(fake: Fake): void {
  for (const [k, v] of [["NANO_PR_GITHUB_TRANSPORT", "gh"], ["NANO_PR_GITHUB_HTTP_CLIENT", "on"]] as const) {
    const prev = process.env[k];
    process.env[k] = v;
    cleanups.push(() => {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    });
  }
  setSharedGithubHttpClientForTests(client(fake));
  cleanups.push(() => setSharedGithubHttpClientForTests(null));
}

const filesPage = (n: number, page: number) => Array.from({ length: n }, (_, i) => ({ filename: `p${page}/f${i}` }));

function filesServer(pages: number[]): Promise<Fake> {
  return fakeServer((req, res) => {
    const page = Number(new URL(req.url ?? "", "http://x").searchParams.get("page") ?? "1");
    const next = page < pages.length ? { link: `<http://x/?page=${page + 1}>; rel="next"` } : {};
    json(res, 200, filesPage(pages[page - 1] ?? 0, page), next);
  });
}

test("client fetchPrFiles: rejects a list truncated past 500 files (cap still advertises rel=next)", async () => {
  const fake = await filesServer([100, 100, 100, 100, 100, 100]);
  cleanups.push(() => fake.close());
  useSharedClient(fake);
  await assert.rejects(() => fetchPrFiles("o/r", 1, "", 5_000), /truncated/);
});

test("client fetchPrFiles: exactly 500 files with no next page is complete", async () => {
  const fake = await filesServer([100, 100, 100, 100, 100]);
  cleanups.push(() => fake.close());
  useSharedClient(fake);
  assert.equal((await fetchPrFiles("o/r", 1, "", 5_000))?.length, 500);
});

test("client fetchPrFiles: rejects a non-array page instead of returning a partial list", async () => {
  const fake = await fakeServer((req, res) => {
    const page = Number(new URL(req.url ?? "", "http://x").searchParams.get("page") ?? "1");
    if (page === 1) json(res, 200, filesPage(100, 1), { link: '<http://x/?page=2>; rel="next"' });
    else json(res, 200, { message: "not a list" });
  });
  cleanups.push(() => fake.close());
  useSharedClient(fake);
  await assert.rejects(() => fetchPrFiles("o/r", 1, "", 5_000), /malformed/);
});

test("client reads retry a transient 503 inside a worker's read-retry scope", async () => {
  let n = 0;
  const fake = await fakeServer((_req, res) => (n++ === 0 ? json(res, 503, { message: "unavailable" }) : json(res, 200, { title: "t", body: "", head: { ref: "h", sha: "s", repo: { full_name: "o/r" } }, base: { ref: "main" } })));
  cleanups.push(() => fake.close());
  useSharedClient(fake);
  const head = await withGithubReadRetry(() => fetchPrHead("o/r", 7, "", { timeoutMs: 5_000 }), { baseDelayMs: 1 });
  assert.equal(head?.headSha, "s");
  assert.equal(n, 2);
});

test("client reads honour the ambient cancellation scope (a stalled response does not hold the caller)", async () => {
  const fake = await fakeServer(() => {
    /* never answers */
  });
  cleanups.push(() => fake.close());
  useSharedClient(fake);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(() => withGithubCancel(ac.signal, () => fetchPrFiles("o/r", 1, "")));
});

test("a slow token lookup counts against the caller's cancellation, without cancelling the shared lookup", async () => {
  const fake = await fakeServer((_req, res) => json(res, 200, { ok: true }));
  cleanups.push(() => fake.close());
  let release: (t: string) => void = () => {};
  let lookups = 0;
  const c = client(fake, { tokenSource: () => (lookups++, new Promise<string>((r) => { release = r; })) });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  const started = Date.now();
  await assert.rejects(() => c.request({ path: "x", site: "test.token-wait", signal: ac.signal }), /aborted/);
  assert.ok(Date.now() - started < 2_000);
  await assert.rejects(() => c.hasToken(AbortSignal.timeout(20)), /aborted/);
  release(FAKE_TOKEN);
  assert.equal(await c.hasToken(), true);
  assert.equal(lookups, 1);
});

test("a mid-response disconnect keeps its network code so it classifies as transient", async () => {
  const fake = await fakeServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
    res.write("{");
    setTimeout(() => res.socket?.destroy(), 10);
  });
  cleanups.push(() => fake.close());
  const c = client(fake, { connectRetries: 0 });
  const err = await c.getJson("x", { site: "test.reset" }).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof Error);
  assert.match(err.message, /ECONNRESET/);
  assert.equal(classifyGithubError(err).transient, true);
});

test("https: a server that accepts TCP but never completes TLS is abandoned at the connect timeout and retried as not sent", async () => {
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => sockets.push(s)); // accepts TCP, never answers the TLS ClientHello
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  );
  const port = (server.address() as AddressInfo).port;
  const c = new GithubHttpClient({ baseUrl: `https://127.0.0.1:${port}`, tokenSource: async () => FAKE_TOKEN, connectTimeoutMs: 100, connectRetries: 2 });
  cleanups.push(() => c.close());
  const t0 = Date.now();
  // A POST is retried only when it is known not to have been sent: a stalled handshake must count as not sent.
  await assert.rejects(c.request({ path: "x", method: "POST", body: "{}", site: "test.tls", timeoutMs: 10_000 }), /timed out/);
  assert.ok(Date.now() - t0 < 2_000, "abandoned at the connect timeout, not the overall deadline");
  assert.equal(sockets.length, 3, "the stalled handshake was retried");
});

test("a failed token lookup is not cached: the next request looks the token up again", async () => {
  const fake = await fakeServer((_req, res) => json(res, 200, {}));
  cleanups.push(() => fake.close());
  let lookups = 0;
  const c = client(fake, {
    tokenSource: async () => {
      lookups++;
      if (lookups === 1) throw new Error("gh auth token failed");
      return lookups === 2 ? null : FAKE_TOKEN;
    },
  });
  await c.getJson("a", { site: "test.token" });
  await c.getJson("b", { site: "test.token" });
  await c.getJson("c", { site: "test.token" });
  await c.getJson("d", { site: "test.token" });
  assert.equal(lookups, 3, "only the successful lookup is cached");
  assert.deepEqual(fake.requests.map((r) => r.auth), [undefined, undefined, `Bearer ${FAKE_TOKEN}`, `Bearer ${FAKE_TOKEN}`]);
});

for (const status of [429, 403, 503]) {
  test(`a ${status} whose body disconnects keeps its status and headers (no transport retry)`, async () => {
    const fake = await fakeServer((_req, res) => {
      res.writeHead(status, { "content-type": "application/json", "content-length": "1000", "retry-after": "7", "x-ratelimit-remaining": "0" });
      res.write("{");
      setTimeout(() => res.socket?.destroy(), 10);
    });
    cleanups.push(() => fake.close());
    const c = client(fake, { connectRetries: 2 });
    const r = await c.request({ path: "x", site: "test.partial-error-body" });
    assert.equal(r.status, status);
    assert.equal(r.headers.get("retry-after"), "7");
    assert.equal(fake.requests.length, 1);
  });
}

test("a connect timeout records exactly one call with a null status", async () => {
  const fake = await fakeServer((_req, res) => json(res, 200, {}));
  cleanups.push(() => fake.close());
  const c = client(fake, { connectTimeoutMs: 30, connectRetries: 1, createConnection: () => hangingSocket() });
  resetGithubUsageForTests();
  await assert.rejects(c.request({ path: "x", site: "test.fail-connect" }), /timed out/);
  const calls = drainGithubCalls().filter((r) => r.site === "test.fail-connect");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.status, null);
  assert.equal(calls[0]?.transport, "token");
  assert.equal(calls[0]?.rateLimited, false);
  assert.ok(typeof calls[0]?.durationMs === "number" && calls[0].durationMs >= 0);
});

test("an aborted request records exactly one call with a null status", async () => {
  const fake = await fakeServer(() => {
    /* never answers */
  });
  cleanups.push(() => fake.close());
  const c = client(fake);
  resetGithubUsageForTests();
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  await assert.rejects(c.request({ path: "x", site: "test.fail-abort", signal: ac.signal }));
  const calls = drainGithubCalls().filter((r) => r.site === "test.fail-abort");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.status, null);
});

// Issue #1868: the worst case a submit-path read can hit under the job lock — a hanging connect, then a
// 401 token refresh, then a rate-limited answer — must stay within the caller's fixed deadline, keep the
// Retry-After metadata, and still honour an abort within one connect timeout.
test("worst case (hanging connect, 401 refresh, rate limit) stays within the caller deadline and keeps Retry-After", async () => {
  let n = 0;
  const fake = await fakeServer((_req, res) => {
    if (++n === 1) return json(res, 401, { message: "Bad credentials" });
    json(res, 429, { message: "API rate limit exceeded" }, { "retry-after": "42", "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600), "x-ratelimit-resource": "core" });
  });
  cleanups.push(() => fake.close());
  const connectTimeoutMs = 150;
  const deadlineMs = 2_000;
  let connects = 0;
  let lookups = 0;
  const c = client(fake, {
    connectTimeoutMs,
    connectRetries: 2,
    tokenSource: async () => (lookups++, FAKE_TOKEN),
    createConnection: (_o, fallback) => (++connects === 1 ? hangingSocket() : fallback()),
  });
  resetGithubUsageForTests();
  resetGithubBudgetForTests();
  const t0 = Date.now();
  const err = await c.getJson("x", { site: "test.worst-case", timeoutMs: deadlineMs }).catch((e: unknown) => e);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < deadlineMs, `took ${elapsed}ms, over the ${deadlineMs}ms deadline`);
  assert.ok(elapsed >= connectTimeoutMs, "the hanging connect was waited out once");
  assert.equal(lookups, 2, "the 401 refreshed the token exactly once");
  assert.equal(fake.requests.length, 2, "401 then the rate-limited retry");
  const f = classifyGithubError(err);
  assert.equal(f.cause, "rate-limit");
  assert.ok(f.retryAt, "Retry-After survived into the error");
  const ahead = f.retryAt.getTime() - t0;
  assert.ok(ahead >= 41_000 && ahead <= 43_000 + elapsed, `retryAt ${ahead}ms ahead, expected ~42s`);
  const core = githubQuotaPools().find((q) => q.resource === "core");
  assert.equal(core?.remaining, 0, "the quota tracker recorded the exhausted pool");
  const calls = drainGithubCalls().filter((r) => r.site === "test.worst-case");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.status, 429);
  assert.equal(calls[0]?.rateLimited, true);
});

test("worst case: an abort during a hanging connect is seen within one connect timeout", async () => {
  const fake = await fakeServer((_req, res) => json(res, 200, {}));
  cleanups.push(() => fake.close());
  const connectTimeoutMs = 500;
  const c = client(fake, { connectTimeoutMs, connectRetries: 2, createConnection: () => hangingSocket() });
  const ac = new AbortController();
  const t0 = Date.now();
  // Abort mid-way through the second connect attempt.
  setTimeout(() => ac.abort(), connectTimeoutMs + 100);
  // Match the abort error: a connect-timeout rejection ("timed out") must not pass as an observed abort.
  await assert.rejects(c.getJson("x", { site: "test.worst-abort", timeoutMs: 10_000, signal: ac.signal }), /github request aborted/);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < connectTimeoutMs + 100 + connectTimeoutMs, `abort seen after ${elapsed}ms`);
});

test("worst case: a slow 401 token refresh after a hanging connect is cut off at the ORIGINAL deadline", async () => {
  const fake = await fakeServer((_req, res) => json(res, 401, { message: "Bad credentials" }));
  cleanups.push(() => fake.close());
  // The pre-refresh connect wait (300ms) exceeds the 250ms allowance below, so a budget that
  // restarted after it would expire at ~700ms and fail the ceiling.
  const connectTimeoutMs = 300;
  const deadlineMs = 400;
  let connects = 0;
  let lookups = 0;
  const c = client(fake, {
    connectTimeoutMs,
    connectRetries: 2,
    // The refresh after the 401 takes far longer than the remaining budget.
    tokenSource: async () => (++lookups === 1 ? FAKE_TOKEN : new Promise<string>((r) => setTimeout(() => r(FAKE_TOKEN), 3_000).unref())),
    createConnection: (_o, fallback) => (++connects === 1 ? hangingSocket() : fallback()),
  });
  const t0 = Date.now();
  await assert.rejects(c.getJson("x", { site: "test.worst-deadline", timeoutMs: deadlineMs }), /github request aborted/);
  const elapsed = Date.now() - t0;
  assert.equal(lookups, 2, "the 401 started a token refresh");
  assert.ok(elapsed >= deadlineMs - 20, `cancelled after ${elapsed}ms, before the deadline`);
  assert.ok(elapsed < deadlineMs + 250, `cancelled after ${elapsed}ms: the deadline restarted or was ignored`);
});
