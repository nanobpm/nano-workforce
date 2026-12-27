// Issue #1221: the merge loop recorded `mergeStatus = "merged"` for a PR GitHub still reported OPEN
// (nanobpm/nano-workforce#1137). `gh pr merge` exiting 0 without the literal "merge queue" text was
// taken as proof of landing. A terminal `merged` now requires GitHub to confirm MERGED + mergedAt.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isConfirmedMerged, listOpenPrs, mergePr } from "./github.ts";

async function withGhStub<T>(prView: string, fn: () => Promise<T>, prViewCmd = `echo '${prView}'`): Promise<T> {
  const bin = await mkdtemp(join(tmpdir(), "gh-stub-"));
  const script = `#!/usr/bin/env bash
if [[ "$*" == *"pr merge"* ]]; then
  exit 0
elif [[ "$*" == *"pr view"* ]]; then
  ${prViewCmd}
else
  echo "unexpected gh args: $*" >&2
  exit 1
fi
`;
  await writeFile(join(bin, "gh"), script, { mode: 0o755 });
  const prevPath = process.env.PATH;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env.PATH = `${bin}:${prevPath ?? ""}`;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "gh";
  try {
    return await fn();
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    await rm(bin, { recursive: true, force: true });
  }
}

const OPTS = { method: "squash" as const, admin: false };

test("#1221 mergePr: a silent zero-exit `gh pr merge` on a still-OPEN PR is NOT reported merged", async () => {
  const res = await withGhStub('{"state":"OPEN","mergedAt":null}', () => mergePr("o/r", 1137, "", OPTS));
  assert.equal(res?.outcome, "queued", "an unconfirmed merge parks on the bounded landed race, never terminal");
});

test("#1221 mergePr: a zero-exit merge GitHub confirms (MERGED + mergedAt) is reported merged", async () => {
  const res = await withGhStub('{"state":"MERGED","mergedAt":"2026-12-01T08:05:00Z"}', () =>
    mergePr("o/r", 1137, "", OPTS),
  );
  assert.equal(res?.outcome, "merged");
});

test("#1221 isConfirmedMerged requires BOTH state MERGED and a mergedAt", () => {
  assert.equal(isConfirmedMerged({ state: "MERGED", mergedAt: "2026-12-01T00:00:00Z" }), true);
  assert.equal(isConfirmedMerged({ state: "MERGED", mergedAt: null }), false);
  assert.equal(isConfirmedMerged({ state: "OPEN", mergedAt: "2026-12-01T00:00:00Z" }), false);
  assert.equal(isConfirmedMerged({ state: "OPEN", mergedAt: null }), false);
  assert.equal(isConfirmedMerged(null), false);
});

test("#1224 review: token-transport listOpenPrs paginates past 100 through every open PR", async () => {
  const prevFetch = globalThis.fetch;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  const pages: string[] = [];
  globalThis.fetch = async (input: string | URL | Request) => {
    const url = String(input);
    pages.push(url);
    const page = Number(new URL(url).searchParams.get("page"));
    const count = page === 1 ? 100 : page === 2 ? 30 : 0;
    const arr = Array.from({ length: count }, (_, i) => ({
      number: (page - 1) * 100 + i + 1,
      html_url: `https://github.com/o/r/pull/${(page - 1) * 100 + i + 1}`,
      head: { ref: "x" },
      body: "",
      created_at: "",
    }));
    return new Response(JSON.stringify(arr), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    assert.equal((await listOpenPrs("o/r", "tok"))?.length, 130);
    assert.equal(pages.length, 2);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
});

test("#1222 one canonical predicate: liveness (readPrState) agrees with isConfirmedMerged on partial responses", async () => {
  const { fetchPrState } = await import("./github.ts");
  const prev = globalThis.fetch;
  const prevGh = process.env.NANO_PR_GITHUB_TRANSPORT;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  try {
    // A partial/contradictory merge signal is an UNKNOWN read (null), never a `closed`/`open`
    // liveness verdict that would abandon a run; only a full confirmation is `merged`.
    for (const [body, expected] of [
      [{ merged: true, merged_at: null, state: "closed" }, null],
      [{ merged: false, merged_at: "2026-12-01T00:00:00Z", state: "open" }, null],
      [{ merged: false, merged_at: "2026-12-01T00:00:00Z", state: "closed" }, null],
      [{ merged: true, merged_at: "2026-12-01T00:00:00Z", state: "open" }, null],
      [{ merged: false, merged_at: null, state: "closed" }, "closed"],
      [{ merged: false, merged_at: null, state: "open" }, "open"],
      [{ merged: true, merged_at: "2026-12-01T00:00:00Z", state: "closed" }, "merged"],
    ] as const) {
      globalThis.fetch = async () => new Response(JSON.stringify({ ...body, mergeable_state: "clean", draft: false, head: { sha: "h" }, base: { ref: "main" } }), { status: 200 });
      const st = await fetchPrState("o/r", 1, "tok");
      assert.equal(st?.state ?? null, expected, JSON.stringify(body));
      if (st) assert.equal(st.merged, isConfirmedMerged({ state: body.merged ? "MERGED" : body.state, mergedAt: body.merged_at }));
    }
  } finally {
    globalThis.fetch = prev;
    if (prevGh === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevGh;
  }
});

// Issue #1246 review: the merge call's deadline must also bound the post-merge confirmation read —
// a hung confirmation otherwise pins the transport and the per-PR write fence indefinitely.
test("#1246 mergePr (gh): a hung post-merge confirmation is cut at the merge deadline -> queued", async () => {
  // The deadline bounds the WHOLE call, including the stubbed `gh pr merge` spawn. A tight budget (was
  // 400 ms) let a slow bash spawn under full-suite concurrency expire in the MERGE phase instead — an
  // uncertain `blocked`, not the confirmation-phase `queued` this test pins (PR #1480 closer look). The
  // hung read sleeps 30 s, so a 5 s budget still proves the cut while leaving the merge spawn ample slack.
  const t0 = Date.now();
  const res = await withGhStub("", () => mergePr("o/r", 1137, "", { ...OPTS, timeoutMs: 5_000 }), "exec sleep 30");
  assert.equal(res?.outcome, "queued", "an unconfirmed (timed-out) merge stays uncertain/queued, never terminal");
  assert.ok(Date.now() - t0 < 20_000, `bounded by the deadline (took ${Date.now() - t0} ms)`);
});

test("#1246 mergePr (REST): a hung confirmation after an accepted-but-unmerged PUT is aborted at the deadline", async () => {
  const prevFetch = globalThis.fetch;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  let confirmAborted = false;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "PUT") return new Response(JSON.stringify({ merged: false }), { status: 200 });
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        confirmAborted = true;
        reject(new Error("aborted"));
      });
    });
  }) as typeof fetch;
  try {
    const res = await mergePr("o/r", 1137, "test-token", { ...OPTS, timeoutMs: 300 });
    assert.equal(res?.outcome, "queued");
    assert.equal(confirmAborted, true, "the confirmation transport is cancelled at the deadline");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
});

test("#1246 mergePr (REST): a non-2xx body read that fails past the deadline is an uncertain block, not a throw", async () => {
  const prevFetch = globalThis.fetch;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = (async () => {
    const body = new ReadableStream({
      start(c) {
        c.error(new Error("aborted mid-body"));
      },
    });
    return new Response(body, { status: 502, statusText: "Bad Gateway" });
  }) as typeof fetch;
  try {
    const res = await mergePr("o/r", 1137, "test-token", { ...OPTS, timeoutMs: 300 });
    assert.equal(res?.outcome, "blocked");
    assert.equal(res && "uncertain" in res ? res.uncertain : undefined, true);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
});

test("#1230 mergePr: a PR dequeued during MERGED confirmation (still OPEN) stays queued — never merged, never failed", async () => {
  const res = await withGhStub('{"state":"OPEN","mergedAt":null,"mergeQueueEntry":null}', () => mergePr("o/r", 1230, "", OPTS));
  assert.equal(res?.outcome, "queued", "a dequeued PR parks on the bounded landed race, whose probe re-arms it");
});

test("#1230 mergePr: an unreadable confirmation read (slow/unavailable GitHub) stays queued, not failed", async () => {
  const res = await withGhStub("", () => mergePr("o/r", 1230, "", OPTS), "exit 1");
  assert.equal(res?.outcome, "queued");
});
