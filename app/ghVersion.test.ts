// Issue #1123: a host gh older than GH_MIN_VERSION (no `gh api --slurp`) must be flagged at startup
// and never selected by the `auto` transport. Stubs `gh` with a script on PATH reporting 2.45.0.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import { checkGhTransportAtStartup, fetchPrReviews, GH_MIN_VERSION, ghVersionSatisfies, parseGhVersion, probeGh, resetGhProbeForTests } from "./github.ts";

async function withStubGh<T>(version: string, env: Record<string, string | undefined>, fn: (calls: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "nwf-gh-stub-"));
  const calls = join(dir, "calls.log");
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!/bin/sh\necho "$@" >> "${calls}"\nif [ "$1" = "--version" ]; then echo "gh version ${version} (2024-03-01)"; exit 0; fi\nfor a in "$@"; do [ "$a" = "--slurp" ] && { echo "unknown flag: --slurp" >&2; exit 1; }; done\necho "[]"\n`,
  );
  chmodSync(gh, 0o755);
  const saved: Record<string, string | undefined> = { PATH: process.env.PATH };
  for (const k of Object.keys(env)) saved[k] = process.env[k];
  process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetGhProbeForTests();
  try {
    return await fn(calls);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetGhProbeForTests();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("parseGhVersion / ghVersionSatisfies gate on the minimum", () => {
  assertEquals(GH_MIN_VERSION, "2.48.0");
  assertEquals(parseGhVersion("gh version 2.45.0 (2024-03-04)\nhttps://x"), [2, 45, 0]);
  assertEquals(parseGhVersion("nonsense"), null);
  assertEquals(ghVersionSatisfies([2, 45, 0]), false);
  assertEquals(ghVersionSatisfies([2, 48, 0]), true);
  assertEquals(ghVersionSatisfies([2, 106, 0]), true);
  assertEquals(ghVersionSatisfies([3, 0, 0]), true);
  assertEquals(ghVersionSatisfies([1, 99, 9]), false);
});

test("a stubbed gh 2.45.0 is flagged at startup and auto mode falls back to the token transport", async () => {
  await withStubGh("2.45.0", { NANO_PR_GITHUB_TRANSPORT: "auto", GITHUB_TOKEN: "t" }, async (calls) => {
    const probe = await probeGh();
    assertEquals(probe.usable, false);
    assertEquals(probe.version, "2.45.0");
    const logged: string[] = [];
    const msg = await checkGhTransportAtStartup((m) => logged.push(m));
    assert(msg !== null);
    assertEquals(logged.length, 1);
    assertStringIncludes(logged[0] ?? "", "2.45.0");
    assertStringIncludes(logged[0] ?? "", GH_MIN_VERSION);
    assertStringIncludes(logged[0] ?? "", "token transport");

    const prevFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (() => {
      fetched++;
      return Promise.resolve(new Response("[]", { status: 200 }));
    }) as typeof fetch;
    try {
      assertEquals(await fetchPrReviews("o/r", 1, "t"), []);
    } finally {
      globalThis.fetch = prevFetch;
    }
    assertEquals(fetched, 1);
    // gh was only probed for its version — never used for the read.
    const { readFileSync } = await import("node:fs");
    assertEquals(readFileSync(calls, "utf8").trim(), "--version");
  });
});

test("a stubbed gh 2.45.0 with no token: startup says reads are disabled", async () => {
  await withStubGh("2.45.0", { NANO_PR_GITHUB_TRANSPORT: undefined, GITHUB_TOKEN: undefined }, async () => {
    const msg = await checkGhTransportAtStartup(() => {});
    assertStringIncludes(msg ?? "", "DISABLED");
    assertEquals(await fetchPrReviews("o/r", 1, ""), null);
  });
});

test("a new-enough gh is selected and startup reports nothing", async () => {
  await withStubGh("2.106.0", { NANO_PR_GITHUB_TRANSPORT: "auto" }, async () => {
    assertEquals((await probeGh()).usable, true);
    assertEquals(await checkGhTransportAtStartup(() => {}), null);
  });
});

test("converge gate: a null read under a stubbed gh 2.45.0 with no token names the gh version (not a bare unverifiable)", async () => {
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const { describeGhTransportProblem } = await import("./github.ts");
  await withStubGh("2.45.0", { NANO_PR_GITHUB_TRANSPORT: undefined, GITHUB_TOKEN: undefined }, async () => {
    const reviewOk = () => Promise.resolve({ body: "", commitId: null });
    const cases = [
      makeHandler({ readThreads: () => Promise.resolve(null), readReview: reviewOk, transportProblem: describeGhTransportProblem }),
      makeHandler({ readThreads: () => Promise.resolve([]), readReview: () => Promise.resolve(null), transportProblem: describeGhTransportProblem }),
      makeHandler({
        readThreads: () => Promise.resolve([]),
        readReview: () => Promise.resolve({ body: "", commitId: "h" }),
        readHeadSha: () => Promise.resolve("h"),
        readOperatorFeedback: () => Promise.resolve(null),
        transportProblem: describeGhTransportProblem,
      }),
    ];
    for (const h of cases) {
      // biome-ignore lint/suspicious/noExplicitAny: minimal job/app fixture
      const out: any = await h({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, { data: { exec: async () => {}, query: async () => [] } } as any);
      assertEquals(out.convergeBlocked, true);
      assertStringIncludes(out.convergeBlockReason, "2.45.0");
      assertStringIncludes(out.convergeBlockReason, "DISABLED");
    }
  });
});
