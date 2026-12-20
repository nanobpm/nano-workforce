import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { GithubReadError, githubReadRetryOpts, retryTransientGithub, withGithubReadRetry } from "./githubTransient.ts";

const noSleep = () => Promise.resolve();

test("retryTransientGithub: retries an i/o timeout then succeeds (#1628)", async () => {
  let n = 0;
  const delays: number[] = [];
  const out = await retryTransientGithub(
    async () => {
      if (n++ < 2) throw new Error('Get "https://api.github.com/x": dial tcp 192.0.2.1:443: i/o timeout');
      return "ok";
    },
    { sleep: noSleep, onRetry: (_f, _a, d) => delays.push(d) },
  );
  assertEquals(out, "ok");
  assertEquals(delays, [1000, 2000]);
});

test("retryTransientGithub: retries 502/503/504 and connection resets", async () => {
  for (const e of [new GithubReadError("github 502", { status: 502 }), new Error("read ECONNRESET")]) {
    let n = 0;
    const out = await retryTransientGithub(async () => {
      if (n++ === 0) throw e;
      return n;
    }, { sleep: noSleep });
    assertEquals(out, 2);
  }
});

test("retryTransientGithub: permanent 4xx and rate limits are not retried in-process", async () => {
  for (const e of [new GithubReadError("github 422", { status: 422 }), new GithubReadError("github 404", { status: 404 }), new GithubReadError("github 429", { status: 429 })]) {
    let n = 0;
    let thrown: unknown = null;
    try {
      await retryTransientGithub(async () => {
        n++;
        throw e;
      }, { sleep: noSleep });
    } catch (err) {
      thrown = err;
    }
    assertEquals(thrown, e);
    assertEquals(n, 1);
  }
});

test("retryTransientGithub: gives up after the attempt budget and rethrows the transient error", async () => {
  let n = 0;
  const e = new Error("i/o timeout");
  let thrown: unknown = null;
  try {
    await retryTransientGithub(async () => {
      n++;
      throw e;
    }, { sleep: noSleep, attempts: 3 });
  } catch (err) {
    thrown = err;
  }
  assertEquals(thrown, e);
  assertEquals(n, 3);
});

test("retryTransientGithub: inherits the ambient job-lock deadline for nested reads and its own backoff (#1724)", async () => {
  let t = 0;
  const now = () => t;
  let n = 0;
  let seen: ReturnType<typeof githubReadRetryOpts> = null;
  const e = new Error("i/o timeout");
  let thrown: unknown = null;
  await withGithubReadRetry(
    async () => {
      try {
        await retryTransientGithub(
          async () => {
            n++;
            seen = githubReadRetryOpts();
            t += 1500;
            throw e;
          },
          { sleep: noSleep, baseDelayMs: 1000 },
        );
      } catch (err) {
        thrown = err;
      }
    },
    { deadline: 2000, now },
  );
  assertEquals(thrown, e);
  // 1500 + 1000 backoff >= 2000 lock deadline: no second attempt.
  assertEquals(n, 1);
  // Nested reads keep the lock deadline but do not retry on their own.
  assertEquals(seen?.deadline, 2000);
  assertEquals(seen?.attempts, 1);
});

test("retryTransientGithub: an oversleeping backoff never starts an attempt past the lock deadline (#1724)", async () => {
  let t = 0;
  let n = 0;
  const e = new Error("i/o timeout");
  let thrown: unknown = null;
  try {
    await retryTransientGithub(
      async () => {
        n++;
        throw e;
      },
      {
        deadline: 5000,
        now: () => t,
        baseDelayMs: 1000,
        sleep: async () => {
          t = 9000;
        },
      },
    );
  } catch (err) {
    thrown = err;
  }
  assertEquals(thrown, e);
  // The 1000ms backoff fit the budget, but the stalled sleep overslept to 9000 > 5000.
  assertEquals(n, 1);
});
