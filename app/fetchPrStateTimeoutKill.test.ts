// PR #1307 review (3): `fetchPrState`'s deadline must CANCEL the gh snapshot subprocess, not merely
// stop awaiting it — repeated bounded probes must never accumulate hung `gh` children.
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("fetchPrState timeoutMs kills the hung gh snapshot child on expiry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf-gh-"));
  const pidFile = join(dir, "pid");
  const gh = join(dir, "gh");
  writeFileSync(gh, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`);
  chmodSync(gh, 0o755);
  const oldPath = process.env.PATH;
  const oldTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  process.env.PATH = `${dir}:${oldPath ?? ""}`;
  process.env.NANO_PR_GITHUB_TRANSPORT = "gh";
  try {
    const { fetchPrState } = await import("./github.ts");
    await assert.rejects(fetchPrState("o/r", 1, "", { fresh: true, timeoutMs: 1500 }), /timed out/);
    for (let i = 0; i < 50 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 20));
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 20));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, "the gh child was killed when the deadline expired");
  } finally {
    process.env.PATH = oldPath;
    if (oldTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = oldTransport;
  }
});

// PR #1307 review: an INCOMPLETE snapshot falls back to the paged `gh pr view` read. That fallback must
// run under the SAME shared deadline + abort signal — not a fresh budget — so the whole-read deadline
// kills its gh child too instead of leaving it running after `fetchPrState` has already rejected.
test("fetchPrState timeoutMs kills the paged-fallback gh child at the SHARED deadline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf-gh-"));
  const pidFile = join(dir, "pid");
  const gh = join(dir, "gh");
  const body = JSON.stringify({
    data: { repository: { p1: { state: "OPEN", commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [], pageInfo: { hasNextPage: true } } } } }] } } } },
  });
  writeFileSync(join(dir, "body.json"), body);
  // `api graphql` (the snapshot) answers an incomplete rollup after spending most of the budget; the
  // paged `pr view` fallback then hangs.
  writeFileSync(
    gh,
    `#!/bin/sh\nif [ "$1" = "api" ]; then sleep 1; printf 'HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n'; cat "${join(dir, "body.json")}"; exit 0; fi\necho $$ > "${pidFile}"\nexec sleep 30\n`,
  );
  chmodSync(gh, 0o755);
  const oldPath = process.env.PATH;
  const oldTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  process.env.PATH = `${dir}:${oldPath ?? ""}`;
  process.env.NANO_PR_GITHUB_TRANSPORT = "gh";
  try {
    const { fetchPrState } = await import("./github.ts");
    await assert.rejects(fetchPrState("o/r", 1, "", { fresh: true, timeoutMs: 1800 }), /timed out|deadline|aborted/);
    for (let i = 0; i < 50 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(existsSync(pidFile), "the paged fallback ran");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    // Well inside the fallback's would-be FRESH 1800ms budget: the shared deadline must already have killed it.
    await new Promise((r) => setTimeout(r, 300));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, "SIGKILL");
    assert.equal(alive, false, "the paged-fallback gh child was killed at the shared deadline");
  } finally {
    process.env.PATH = oldPath;
    if (oldTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = oldTransport;
  }
});

// PR #1307 closer-look: the paged path's AUXILIARY reads (merge-queue membership + review threads) must
// also ride the shared deadline + signal, so their gh child is killed on expiry instead of outliving it.
test("fetchPrState timeoutMs kills the auxiliary (merge-queue / review-thread) gh child at the deadline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf-gh-"));
  const pidFile = join(dir, "pid");
  const gh = join(dir, "gh");
  const snap = JSON.stringify({
    data: { repository: { p1: { state: "OPEN", commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [], pageInfo: { hasNextPage: true } } } } }] } } } },
  });
  writeFileSync(join(dir, "snap.json"), snap);
  writeFileSync(join(dir, "view.json"), JSON.stringify({ state: "OPEN", mergedAt: null, mergeStateStatus: "BLOCKED", statusCheckRollup: [], isDraft: false, headRefOid: "abc", baseRefName: "main" }));
  // The snapshot (`api graphql` with `-i`) answers incomplete → paged fallback; `pr view` answers; the
  // auxiliary `api graphql` (no `-i`) hangs.
  writeFileSync(
    gh,
    `#!/bin/sh\nif [ "$1" = "pr" ]; then cat "${join(dir, "view.json")}"; exit 0; fi\nfor a in "$@"; do if [ "$a" = "-i" ] || [ "$a" = "--include" ]; then printf 'HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n'; cat "${join(dir, "snap.json")}"; exit 0; fi; done\necho $$ > "${pidFile}"\nexec sleep 30\n`,
  );
  chmodSync(gh, 0o755);
  const oldPath = process.env.PATH;
  const oldTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  process.env.PATH = `${dir}:${oldPath ?? ""}`;
  process.env.NANO_PR_GITHUB_TRANSPORT = "gh";
  try {
    const { fetchPrState } = await import("./github.ts");
    await fetchPrState("o/r", 1, "", { fresh: true, timeoutMs: 1500, withMergeQueue: true, withReviewThreads: true }).catch(() => null);
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(existsSync(pidFile), "an auxiliary gh read ran");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    await new Promise((r) => setTimeout(r, 300));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, "SIGKILL");
    assert.equal(alive, false, "the auxiliary gh child was killed at the shared deadline");
  } finally {
    process.env.PATH = oldPath;
    if (oldTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = oldTransport;
  }
});

// PR #1307 closer-look (2): the SNAPSHOT path (a rollup-complete snapshot → prStateFromSnapshot) must
// bound its auxiliary merge-queue / review-thread reads by the shared deadline + signal too.
test("fetchPrState timeoutMs kills the snapshot path's auxiliary gh child at the deadline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf-gh-"));
  const pidFile = join(dir, "pid");
  const gh = join(dir, "gh");
  // Every auxiliary `gh api graphql` hangs.
  writeFileSync(gh, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`);
  chmodSync(gh, 0o755);
  // An injected snapshot transport: rollup-complete, but no merge-queue probe and a capped
  // review-thread page, so BOTH auxiliary reads are needed.
  const node = {
    number: 7, state: "OPEN", mergedAt: null, isDraft: false, headRefOid: "h7", updatedAt: "2026-12-17T00:00:00Z",
    baseRefName: "main", mergeStateStatus: "BLOCKED", reviewDecision: null, mergeQueueEntry: null,
    fpThreads: { totalCount: 101 }, reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] },
    commits: { nodes: [{ commit: { oid: "h7", statusCheckRollup: { state: "SUCCESS",
      fpContexts: { checkRunCount: 0, checkRunCountsByState: [], statusContextCount: 0, statusContextCountsByState: [] },
      contexts: { pageInfo: { hasNextPage: false }, nodes: [] } } } }] },
  };
  const post = async (): Promise<{ payload: unknown }> => ({ payload: { data: { repository: { p7: node } } } });
  const oldPath = process.env.PATH;
  const oldTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  process.env.PATH = `${dir}:${oldPath ?? ""}`;
  process.env.NANO_PR_GITHUB_TRANSPORT = "gh";
  try {
    const { fetchPrState } = await import("./github.ts");
    await fetchPrState("o/r", 7, "", { fresh: true, post, timeoutMs: 1000, withMergeQueue: true, withReviewThreads: true }).catch(() => null);
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(existsSync(pidFile), "an auxiliary gh read ran on the snapshot path");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    await new Promise((r) => setTimeout(r, 300));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, "SIGKILL");
    assert.equal(alive, false, "the snapshot path's auxiliary gh child was killed at the shared deadline");
  } finally {
    process.env.PATH = oldPath;
    if (oldTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = oldTransport;
  }
});

// PR #1307 closer-look (2): the TOKEN path's auxiliary GraphQL reads must be aborted at the shared
// deadline, not left running after `fetchPrState` rejected.
test("fetchPrState timeoutMs aborts the token path's auxiliary fetches at the deadline", async () => {
  const oldTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  const oldFetch = globalThis.fetch;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  const aux: { aborted: boolean }[] = [];
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/graphql")) {
      const rec = { aborted: false };
      aux.push(rec);
      return await new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        const hang = setTimeout(() => reject(new Error("aux never aborted")), 10_000);
        const onAbort = (): void => {
          rec.aborted = true;
          clearTimeout(hang);
          reject(new Error("aborted"));
        };
        if (sig?.aborted) onAbort();
        else sig?.addEventListener("abort", onAbort);
      });
    }
    return new Response(JSON.stringify({ merged: false, merged_at: null, state: "open", mergeable_state: "blocked", draft: false, head: { sha: "abc" }, base: { ref: "main" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const { fetchPrState } = await import("./github.ts");
    const started = Date.now();
    await fetchPrState("o/r", 9, "t0k", { fresh: true, timeoutMs: 400, withMergeQueue: true, withReviewThreads: true }).catch(() => null);
    for (let i = 0; i < 100 && !aux.some((a) => a.aborted); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(aux.length > 0, "an auxiliary GraphQL read ran on the token path");
    assert.ok(aux.every((a) => a.aborted), "every auxiliary fetch was aborted");
    assert.ok(Date.now() - started < 3000, "aborted at the shared deadline, not a fresh budget");
  } finally {
    globalThis.fetch = oldFetch;
    if (oldTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = oldTransport;
  }
});
