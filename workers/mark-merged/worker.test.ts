// Issue #1221: pr.mark-merged is the one convergence point of every landing path, so it refuses to
// record a terminal `merged` for a PR GitHub definitely reports as not merged.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { CONFIRM_READ_TIMEOUT_MS, makeHandler, maxConfirmReads, worstCaseSleepMs } from "./worker.ts";

// Issue #1872: every handler gets a stubbed closing-issue lookup, so the merge wake never reads GitHub
// over the network (that real read made the adapter test exceed its wall-clock budget under load).
const noNetwork = { closingIssues: async () => [] };

function fakeApp() {
  const updates: unknown[] = [];
  const app = {
    data: {
      table: (name: string) => ({
        update: async (_k: string, v: unknown) => void updates.push(v),
        findOne: async () => null,
        insert: async (row: unknown) => void updates.push({ table: name, row }),
      }),
      query: async () => [],
      open: () => ({ query: async () => [], exec: async () => ({ changes: 0 }) }),
    },
    engine: {},
    log: { info() {}, warn() {}, error() {} },
  };
  return { app, updates };
}

test("#1221/#1222 mark-merged throws (incident) and writes nothing unless GitHub explicitly confirms", async () => {
  for (const verdict of [false, null]) {
    const { app, updates } = fakeApp();
    const h = makeHandler(async () => verdict, { sleep: async () => {} }, noNetwork);
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
    await assert.rejects(h({ variables: { prKey: "o/r#1137" } } as any, app as any), verdict === null ? /could not read o\/r#1137/ : /refusing to mark o\/r#1137 merged/);
    assert.deepEqual(updates, []);
  }
});

test("#1221 mark-merged records merged when GitHub confirms", async () => {
  for (const verdict of [true]) {
    const { app, updates } = fakeApp();
    const h = makeHandler(async () => verdict, {}, noNetwork);
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
    await h({ variables: { prKey: "o/r#1137" } } as any, app as any).catch(() => undefined);
    // The GitHub confirmation is persisted durably first (fences a stale OPEN repair, #1222)…
    assert.equal((updates[0] as { table?: string } | undefined)?.table, "pr_merge_verifications");
    assert.equal((updates[1] as { status?: string } | undefined)?.status, "merged");
  }
});

function seq(values: (boolean | null)[]) {
  let i = 0;
  const calls = { n: 0 };
  return {
    calls,
    confirm: async () => {
      calls.n++;
      return values[Math.min(i++, values.length - 1)] ?? null;
    },
  };
}

test("#1713 a null (unreadable) read is retried with backoff and records merged once GitHub confirms", async () => {
  const { app, updates } = fakeApp();
  const { confirm, calls } = seq([null, null, true]);
  const sleeps: number[] = [];
  const h = makeHandler(confirm, { sleep: async (ms) => void sleeps.push(ms), nullBaseDelayMs: 100 }, noNetwork);
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
  await h({ variables: { prKey: "o/r#1" } } as any, app as any).catch(() => undefined);
  assert.equal(calls.n, 3);
  assert.deepEqual(sleeps, [100, 200]);
  assert.equal((updates[1] as { status?: string } | undefined)?.status, "merged");
});

test("#1713 a persistently null read fails the job as unreadable (retryable), not as 'not merged'", async () => {
  const { app, updates } = fakeApp();
  const { confirm, calls } = seq([null]);
  const h = makeHandler(confirm, { sleep: async () => {} }, noNetwork);
  await assert.rejects(
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
    h({ variables: { prKey: "o/r#1" } } as any, app as any),
    (e: Error) => e.name === "MergeStateUnreadableError" && !/refusing/.test(e.message),
  );
  assert.equal(calls.n, 3);
  assert.deepEqual(updates, []);
});

test("#1713 a definite false is re-read once after a delay (read-after-merge lag) and then accepted if merged", async () => {
  const { app, updates } = fakeApp();
  const { confirm, calls } = seq([false, true]);
  const sleeps: number[] = [];
  const h = makeHandler(confirm, { sleep: async (ms) => void sleeps.push(ms), notMergedRecheckDelayMs: 50 }, noNetwork);
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
  await h({ variables: { prKey: "o/r#1" } } as any, app as any).catch(() => undefined);
  assert.equal(calls.n, 2);
  assert.deepEqual(sleeps, [50]);
  assert.equal((updates[1] as { status?: string } | undefined)?.status, "merged");
});

test("#1713 a false confirmed by the re-read raises the not-merged incident after exactly two reads", async () => {
  const { app, updates } = fakeApp();
  const { confirm, calls } = seq([false, false]);
  const h = makeHandler(confirm, { sleep: async () => {} }, noNetwork);
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
  await assert.rejects(h({ variables: { prKey: "o/r#1" } } as any, app as any), /refusing to mark o\/r#1 merged/);
  assert.equal(calls.n, 2);
  assert.deepEqual(updates, []);
});

// Review on PR #1715: prove the unreadable failure reaches the engine as a RETRYABLE job failure
// (retries decremented, not zeroed into a JOB_NO_RETRIES incident), writes nothing, and that the
// redelivered job records `merged` once GitHub confirms — over urban's real job adapter.
test("#1713 adapter: persistent null fails with retries left, writes nothing, and the redelivery records merged", async () => {
  const { createServer } = await import("node:http");
  const { createNanoSdkEngineClient } = await import("@nanobpm/urban");
  const { createAuthenticatedEngineClient } = await import("../../app/engineAuth.ts");
  const calls: { path: string; body: unknown }[] = [];
  let deliveries = 2;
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
        const job = (key: string) => ({
          jobKey: key,
          type: "pr.mark-merged",
          processInstanceKey: "1",
          processDefinitionKey: "2",
          processDefinitionId: "p",
          processDefinitionVersion: 1,
          elementId: "task",
          elementInstanceKey: "3",
          retries: 3,
          deadline: Date.now() + 60_000,
          variables: { prKey: "o/r#1" },
          customHeaders: {},
          worker: "w",
          tenantId: "<default>",
          kind: "BPMN_ELEMENT",
          listenerEventType: "UNSPECIFIED",
        });
        // Deliver the job, then redeliver it only after its first failure has been reported.
        const ready = deliveries === 2 || (deliveries === 1 && calls.length === 1);
        reply = { jobs: ready && deliveries > 0 ? [job(String(9000 + 2 - deliveries--))] : [] };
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
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const { client } = createAuthenticatedEngineClient({ restAddress: `http://127.0.0.1:${port}/v2`, transport: "rest", env: {} });
  const engine = await createNanoSdkEngineClient({ client });
  const { app, updates } = fakeApp();
  // GitHub stays unreadable for the whole first delivery (3 reads), then confirms on redelivery.
  const { confirm } = seq([null, null, null, true]);
  const h = makeHandler(confirm, { sleep: async () => {} }, noNetwork);
  const updatesAfterFailure: unknown[][] = [];
  try {
    await engine.registerWorker("pr.mark-merged", async (job) => {
      try {
        // biome-ignore lint/suspicious/noExplicitAny: minimal app double
        return await h(job as any, app as any);
      } finally {
        if (calls.length === 0) updatesAfterFailure.push([...updates]);
      }
    });
    const deadline = Date.now() + 10_000;
    while (!calls.some((c) => c.path.endsWith("/completion")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    const failure = calls.find((c) => c.path === "/jobs/9000/failure")?.body as { retries?: number; errorMessage?: string } | undefined;
    assert.equal(failure?.retries, 2, "an unreadable read must leave retries, not raise a no-retry incident");
    assert.match(failure?.errorMessage ?? "", /could not read o\/r#1/);
    assert.ok(!calls.some((c) => c.path === "/jobs/9000/error"), "never a BPMN error");
    assert.deepEqual(updatesAfterFailure[0], [], "no merged state written by the failed delivery");
    assert.ok(calls.some((c) => c.path === "/jobs/9001/completion"), `the redelivered job completes: ${JSON.stringify(calls)}`);
    assert.equal((updates[1] as { status?: string } | undefined)?.status, "merged");
  } finally {
    await engine.close();
    server.closeAllConnections();
    server.close();
  }
});

test("pr.mark-merged declares a job timeout that bounds the worst-case confirm backoff (issue #1713 review)", () => {
  const manifest: { workers: { taskType: string; timeoutMs?: number }[] } = JSON.parse(
    readFileSync(new URL("../../nano.app.json", import.meta.url), "utf8"),
  );
  const entry = manifest.workers.find((w) => w.taskType === "pr.mark-merged");
  const timeoutMs = entry?.timeoutMs;
  assert.ok(typeof timeoutMs === "number", "pr.mark-merged must declare timeoutMs (SDK default is 60s)");
  // Each default read is bounded by CONFIRM_READ_TIMEOUT_MS (whole read, transport retries included).
  assert.equal(maxConfirmReads(), 4);
  assert.ok(timeoutMs > worstCaseSleepMs() + maxConfirmReads() * CONFIRM_READ_TIMEOUT_MS, `timeoutMs ${timeoutMs} too small for ${worstCaseSleepMs()}ms backoff`);
  assert.equal(worstCaseSleepMs(), 70_000);
});

test("pr.mark-merged's default confirmer bounds each whole read (issue #1713 review)", async () => {
  const { boundedConfirmMerged } = await import("./worker.ts");
  const src = readFileSync(new URL("./worker.ts", import.meta.url), "utf8");
  assert.match(src, /makeHandler\(confirm: ConfirmMerged = boundedConfirmMerged/);
  assert.match(src, /confirmMergedOnGitHub\(repo, number, token, \{ timeoutMs: CONFIRM_READ_TIMEOUT_MS \}\)/);
  assert.equal(typeof boundedConfirmMerged, "function");
  assert.equal(CONFIRM_READ_TIMEOUT_MS, 30_000);
});

test("#1872 the merge wake's closing-issue lookup is injectable, so tests never read GitHub", async () => {
  const { app, updates } = fakeApp();
  const looked: string[] = [];
  const h = makeHandler(async () => true, {}, { closingIssues: async (repo, n) => {
    looked.push(`${repo}#${n}`);
    return [];
  } });
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
  await h({ variables: { prKey: "o/r#7" } } as any, app as any);
  assert.deepEqual(looked, ["o/r#7"]);
  assert.equal((updates[1] as { status?: string } | undefined)?.status, "merged");
});
