import assert from "node:assert/strict";
import { test } from "node:test";
import { findPostedCommand, isExactCommand, parseRetryAt, postEnqueueCommentWithRetry, retryAtToken, type EnqueuePostAttempt } from "./enqueueComment.ts";
import { ghIncludeError, parseGhIncludeOutput } from "./github.ts";
import { GithubReadError } from "./githubTransient.ts";

const noSleep = async () => {};

test("#1239: a transient failure then success posts once and reports enqueued", async () => {
  const seq: EnqueuePostAttempt[] = [
    { ok: false, error: new GithubReadError("github 502 Bad Gateway", { status: 502 }) },
    { ok: true, id: 42 },
  ];
  let posts = 0;
  let t = 1_000;
  const out = await postEnqueueCommentWithRetry({
    post: async () => seq[posts++]!,
    findPosted: async () => null,
    sleep: async (ms) => {
      t += ms;
    },
    now: () => t,
  });
  // postedAt is the SUCCESSFUL attempt's time (after the 2 s backoff), not the first attempt's.
  assert.deepEqual(out, { ok: true, id: 42, attempts: 2, adopted: false, postedAt: new Date(3_000).toISOString() });
  assert.equal(posts, 2);
});

test("#1239: a permanent failure blocks at once with the reason", async () => {
  let posts = 0;
  const out = await postEnqueueCommentWithRetry({
    post: async () => {
      posts++;
      return { ok: false, error: new GithubReadError("github 403 Forbidden: Resource not accessible by integration", { status: 403 }) };
    },
    findPosted: async () => null,
    sleep: noSleep,
  });
  assert.equal(out.ok, false);
  assert.equal(posts, 1);
  if (!out.ok) assert.match(out.reason, /403.*Resource not accessible/);
});

test("#1239: a timed-out post that actually landed is adopted, not reposted", async () => {
  let posts = 0;
  const out = await postEnqueueCommentWithRetry({
    post: async () => {
      posts++;
      return { ok: false, error: new GithubReadError("gh: timed out", { timedOut: true }) };
    },
    findPosted: async () => ({ id: 7, createdAt: "2026-12-14T12:00:05Z" }),
    sleep: noSleep,
  });
  // An adopted comment anchors confirmation on its OWN createdAt.
  assert.deepEqual(out, { ok: true, id: 7, attempts: 1, adopted: true, postedAt: "2026-12-14T12:00:05Z" });
  assert.equal(posts, 1);
});

test("#1239: transient failures are bounded and honour retry-after", async () => {
  const delays: number[] = [];
  const out = await postEnqueueCommentWithRetry({
    post: async () => ({
      ok: false,
      error: new GithubReadError("github 403: You have exceeded a secondary rate limit", { status: 403, retryAt: new Date(1_000 + 9_000) }),
    }),
    findPosted: async () => null,
    sleep: async (ms) => {
      delays.push(ms);
    },
    now: () => 1_000,
    maxAttempts: 3,
  });
  assert.equal(out.ok, false);
  assert.deepEqual(delays, [9_000, 9_000]);
  if (!out.ok) assert.match(out.reason, /secondary-rate-limit.*gave up after 3 attempts/);
});

test("#1239: findPostedCommand matches only the command posted since the attempt", () => {
  const at = "2026-12-14T12:00:00Z";
  assert.equal(findPostedCommand([{ id: 1, body: "@mergifyio queue", createdAt: "2026-12-14T11:00:00Z" }], "@mergifyio queue", at), null);
  assert.deepEqual(findPostedCommand([{ id: 2, body: "@mergifyio queue\n\n<!-- x -->", createdAt: "2026-12-14T12:00:01Z" }], "@mergifyio queue", at), { id: 2, createdAt: "2026-12-14T12:00:01Z" });
  assert.equal(findPostedCommand(null, "@mergifyio queue", at), "unknown");
  assert.equal(findPostedCommand([{ id: 3, body: "@mergifyio queueing is broken", createdAt: "2026-12-14T12:00:01Z" }], "@mergifyio queue", at), null);
});

test("#1239: a retry is vetoed (nothing reposted) when beforeRetry reports the head moved", async () => {
  let posts = 0;
  const out = await postEnqueueCommentWithRetry({
    post: async () => {
      posts++;
      return { ok: false, error: new GithubReadError("github 502 Bad Gateway", { status: 502 }) };
    },
    findPosted: async () => null,
    beforeRetry: async () => "head moved from a to b",
    sleep: noSleep,
  });
  assert.equal(posts, 1);
  assert.deepEqual(out, { ok: false, attempts: 1, reason: "head moved from a to b", aborted: true });
});

test("#1239: a throwing beforeRetry aborts (fail closed) rather than reposting", async () => {
  let posts = 0;
  const out = await postEnqueueCommentWithRetry({
    post: async () => {
      posts++;
      return { ok: false, error: new GithubReadError("github 502 Bad Gateway", { status: 502 }) };
    },
    findPosted: async () => null,
    beforeRetry: async () => {
      throw new Error("boom");
    },
    sleep: noSleep,
  });
  assert.equal(posts, 1);
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.aborted, true);
});

test("#1239: a retry-after beyond the wait budget defers instead of posting early", async () => {
  let posts = 0;
  const delays: number[] = [];
  const out = await postEnqueueCommentWithRetry({
    post: async () => {
      posts++;
      return { ok: false, error: new GithubReadError("github 403: secondary rate limit", { status: 403, retryAt: new Date(1_000 + 120_000) }) };
    },
    findPosted: async () => null,
    sleep: async (ms) => {
      delays.push(ms);
    },
    now: () => 1_000,
    maxDelayMs: 60_000,
  });
  assert.equal(posts, 1);
  assert.deepEqual(delays, []);
  assert.ok(!out.ok && "deferred" in out && out.uncertain === false);
  // GitHub's deadline is carried out so the caller can persist it across invocations.
  assert.ok(!out.ok && "deferred" in out && out.retryAt === new Date(121_000).toISOString());
});

test("#1240: parseRetryAt round-trips retryAtToken and ignores absent/garbage", () => {
  const iso = "2026-12-14T12:02:00.000Z";
  assert.equal(parseRetryAt(`not retried yet: x${retryAtToken(iso)} head=abc`), Date.parse(iso));
  assert.equal(parseRetryAt(`not retried yet: x${retryAtToken(null)}`), null);
  assert.equal(parseRetryAt("retry-at=garbage"), null);
});

for (const [name, findPosted] of [
  ["unreadable", async () => "unknown" as const],
  ["throwing", async () => {
    throw new Error("boom");
  }],
] as const) {
  test(`#1239: a ${name} comments lookup never reposts (uncertain defer)`, async () => {
    let posts = 0;
    const out = await postEnqueueCommentWithRetry({
      post: async () => {
        posts++;
        return { ok: false, error: new GithubReadError("github 502: bad gateway", { status: 502 }) };
      },
      findPosted,
      sleep: async () => undefined,
    });
    assert.equal(posts, 1);
    assert.ok(!out.ok && "deferred" in out && out.uncertain === true);
  });
  test(`#1239: a ${name} lookup on the final attempt is uncertain, not failed`, async () => {
    const out = await postEnqueueCommentWithRetry({
      post: async () => ({ ok: false, error: new GithubReadError("github 502: bad gateway", { status: 502 }) }),
      findPosted,
      maxAttempts: 1,
      sleep: async () => undefined,
    });
    assert.ok(!out.ok && "deferred" in out && out.uncertain === true);
  });
}

test("#1239: isExactCommand allows only trailing HTML markers", () => {
  assert.equal(isExactCommand("@mergifyio queue", "@mergifyio queue"), true);
  assert.equal(isExactCommand("@mergifyio queue\n<!-- a -->\n<!-- b -->\n", "@mergifyio queue"), true);
  assert.equal(isExactCommand("@mergifyio queueing is broken", "@mergifyio queue"), false);
  assert.equal(isExactCommand("@mergifyio queue now <!-- a -->", "@mergifyio queue"), false);
});

test("#1240: gh -i output yields status + Retry-After for the classifier", () => {
  const out = "HTTP/2.0 403 Forbidden\r\nRetry-After: 60\r\nX-Ratelimit-Remaining: 4000\r\n\r\n{\"message\":\"secondary rate limit\"}";
  const p = parseGhIncludeOutput(out);
  assert.equal(p.status, 403);
  assert.equal(p.headers.get("retry-after"), "60");
  assert.equal(p.body, '{"message":"secondary rate limit"}');
  const err = ghIncludeError(out, "gh: You have exceeded a secondary rate limit (HTTP 403)", new Date(1_000));
  assert.equal(err.status, 403);
  assert.equal(err.retryAt?.getTime(), 61_000);
  assert.equal(parseGhIncludeOutput("no headers").status, null);
});

test("#1240: a backoff that would outlive the shared job deadline defers instead of sleeping", async () => {
  let posts = 0;
  const delays: number[] = [];
  const out = await postEnqueueCommentWithRetry({
    post: async () => {
      posts++;
      return { ok: false, error: new GithubReadError("github 502 Bad Gateway", { status: 502 }) };
    },
    findPosted: async () => null,
    sleep: async (ms) => {
      delays.push(ms);
    },
    now: () => 1_000,
    remainingMs: () => 1_000,
  });
  assert.equal(posts, 1);
  assert.deepEqual(delays, []);
  assert.ok(!out.ok && "deferred" in out && out.uncertain === false && out.retryAt === null);
});

test("#1240: a stalled POST is bounded by the shared deadline and reported uncertain (anchor kept)", async () => {
  const out = await postEnqueueCommentWithRetry({
    post: () => new Promise<EnqueuePostAttempt>(() => {}),
    findPosted: async () => null,
    remainingMs: () => 20,
  });
  assert.ok(!out.ok && "deferred" in out && out.uncertain === true);
});

test("#1240: a stalled probe is bounded and treated as unknown, never 'not posted'", async () => {
  let posts = 0;
  const out = await postEnqueueCommentWithRetry({
    post: async () => {
      posts++;
      return { ok: false, error: new GithubReadError("github 502 Bad Gateway", { status: 502 }) };
    },
    findPosted: () => new Promise<null>(() => {}),
    sleep: async () => {},
    baseDelayMs: 1,
    remainingMs: () => 20,
  });
  assert.equal(posts, 1);
  assert.ok(!out.ok && "deferred" in out && out.uncertain === true);
});

test("#1240: no retry POST starts once the deadline is consumed by backoff/re-check", async () => {
  let posts = 0;
  let left = 10_000;
  const out = await postEnqueueCommentWithRetry({
    post: async () => {
      posts++;
      return { ok: false, error: new GithubReadError("github 502 Bad Gateway", { status: 502 }) };
    },
    findPosted: async () => null,
    sleep: async () => {},
    beforeRetry: async () => {
      left = 0;
      return null;
    },
    remainingMs: () => left,
  });
  assert.equal(posts, 1);
  assert.ok(!out.ok && "deferred" in out && out.uncertain === false);
});

test("#1406: a silent gh killed by its deadline stays a transient timeout through ghIncludeError", async () => {
  const { classifyGithubError } = await import("./githubTransient.ts");
  const err = ghIncludeError("", "Command failed: gh api", new Date(1_000), true);
  assert.equal(err.timedOut, true);
  assert.deepEqual([classifyGithubError(err).transient, classifyGithubError(err).cause], [true, "timeout"]);
  assert.equal(ghIncludeError("", "Command failed: gh api", new Date(1_000)).timedOut, false);
});
