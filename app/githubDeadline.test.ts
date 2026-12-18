// Issue #1406 — every GitHub transport call reachable from pollOnce carries a cancellable deadline,
// so a hung `gh` subprocess or a stalled token-transport request cannot wedge the poller.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { runGh } from "./github.ts";
import { GITHUB_CALL_DEADLINE_MS, GithubReadError, githubDeadlineMs, githubFetch } from "./githubTransient.ts";

test("githubDeadlineMs never yields 'no deadline'", () => {
  assertEquals(githubDeadlineMs(undefined), GITHUB_CALL_DEADLINE_MS);
  assertEquals(githubDeadlineMs(0), GITHUB_CALL_DEADLINE_MS);
  assertEquals(githubDeadlineMs(-5), GITHUB_CALL_DEADLINE_MS);
  assertEquals(githubDeadlineMs(250), 250);
  assert(GITHUB_CALL_DEADLINE_MS > 0);
});

/** A fetch that never answers until its signal aborts — the hung-request shape. */
function hungFetch(seen: { signal?: AbortSignal | null }): (url: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return (_url, init) => {
    seen.signal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return; // would hang forever — the defect
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  };
}

test("githubFetch aborts a hung token-transport read at its deadline", async () => {
  const seen: { signal?: AbortSignal | null } = {};
  const started = Date.now();
  let caught: unknown;
  try {
    await githubFetch("https://api.github.com/repos/o/r", { site: "test", deadlineMs: 50 }, hungFetch(seen));
  } catch (err) {
    caught = err;
  }
  assert(caught instanceof GithubReadError, `expected GithubReadError, got ${String(caught)}`);
  assert(seen.signal?.aborted === true, "the request's signal must be aborted (cancelled, not just raced)");
  assert(Date.now() - started < 5_000);
});

test("githubFetch bounds a read even when the caller passes no signal", async () => {
  const seen: { signal?: AbortSignal | null } = {};
  const p = githubFetch("https://api.github.com/repos/o/r", { site: "test", deadlineMs: 30 }, hungFetch(seen)).catch((e: unknown) => e);
  assert(seen.signal instanceof AbortSignal, "a default deadline signal is always attached");
  assert((await p) instanceof GithubReadError);
});

test("githubFetch keeps a caller's own abort signal", async () => {
  const seen: { signal?: AbortSignal | null } = {};
  const ctl = new AbortController();
  const p = githubFetch("https://api.github.com/repos/o/r", { site: "test", signal: ctl.signal }, hungFetch(seen)).catch((e: unknown) => e);
  ctl.abort();
  assert((await p) instanceof GithubReadError);
});

test("runGh kills a hung gh subprocess at its deadline", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf-gh-hang-"));
  const savedPath = process.env.PATH;
  try {
    const gh = join(dir, "gh");
    writeFileSync(gh, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(gh, 0o755);
    process.env.PATH = `${dir}:${savedPath ?? ""}`;
    const started = Date.now();
    let caught: unknown;
    try {
      await runGh(["api", "user"], { site: "test", timeoutMs: 100 });
    } catch (err) {
      caught = err;
    }
    assert(caught instanceof GithubReadError, `expected GithubReadError, got ${String(caught)}`);
    assert(Date.now() - started < 10_000);
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

// Transport-boundary guards: an omitted or zero deadline must still reach the transport as the
// implicit default (captured options — no real 120 s wait).
for (const [label, deadlineMs] of [["omitted", undefined], ["zero", 0]] as const) {
  test(`githubFetch applies the default deadline when it is ${label}`, async (t) => {
    const captured: number[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      captured.push(ms);
      return real(60_000);
    });
    const okFetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      assert(init?.signal instanceof AbortSignal, "a deadline signal is attached");
      return new Response("{}", { status: 200 });
    };
    await githubFetch(`https://api.github.com/repos/o/r/${label}`, { site: "test", ...(deadlineMs === undefined ? {} : { deadlineMs }) }, okFetch);
    assertEquals(captured, [GITHUB_CALL_DEADLINE_MS]);
  });

  test(`runGh applies the default kill timeout when it is ${label}`, async (t) => {
    const { createRequire, syncBuiltinESMExports } = await import("node:module");
    const cp = createRequire(import.meta.url)("node:child_process");
    const captured: unknown[] = [];
    t.mock.method(cp, "execFile", (_file: string, _args: string[], options: { timeout?: number }, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      captured.push(options.timeout);
      cb(null, "ok", "");
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    assertEquals(await runGh(["api", "user"], { site: "test", ...(deadlineMs === undefined ? {} : { timeoutMs: deadlineMs }) }), "ok");
    assertEquals(captured, [GITHUB_CALL_DEADLINE_MS]);
  });
}
