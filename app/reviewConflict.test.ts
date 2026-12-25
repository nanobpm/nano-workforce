// Issue #2014: a PR that turns conflicted while its convergence loop waits for a review gets a
// conflict-resolution round promptly (not at the review-wait timeout), one per head, capped, then an
// escalation naming the conflicted files.
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import type { PullRequest } from "./prSubmit.ts";
import { READINESS_READY_MESSAGE } from "./readiness.ts";
import { consumeReview } from "./reviewStage.ts";
import {
  CONFLICT_ROUNDS_CAP,
  decideConflictAction,
  isConfirmedConflict,
  maybeStartConflictRound,
  type ReviewConflictOps,
} from "./reviewConflict.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const KEY = "o/r#1";
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);

type Published = { name: string; correlationKey: string; variables: Record<string, unknown> };

async function withData(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-review-conflict-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await park(app.db);
    await fn(app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function park(data: DataLayer): Promise<void> {
  const ts = new Date().toISOString();
  const t = data.table("pull_requests", "pr_key");
  if (await t.get(KEY)) await t.update(KEY, { status: "waiting_review", updated_at: ts });
  else await t.insert({ pr_key: KEY, repo: "o/r", number: 1, url: "https://example.test/pr/1", status: "waiting_review", current_round: 0, last_review_id: 0, process_key: "A", created_at: ts, updated_at: ts });
}

async function row(data: DataLayer): Promise<PullRequest> {
  return (await data.table("pull_requests", "pr_key").get(KEY)) as unknown as PullRequest;
}

function engine() {
  const published: Published[] = [];
  return { published, engine: { publishMessage: (m: Published) => (published.push(m), Promise.resolve()) } as any };
}

function ops(state: { conflicted: boolean | null; head: string; verdictHead?: string; files?: string[] | null }): ReviewConflictOps & { fileReads: number } {
  const o = {
    fileReads: 0,
    conflicted: () => Promise.resolve(state.conflicted === null ? null : { conflicted: state.conflicted, headSha: state.verdictHead ?? state.head }),
    head: () => Promise.resolve({ headSha: state.head, baseRef: "main" }),
    files: () => {
      o.fileReads++;
      return Promise.resolve(state.files === undefined ? ["src/a.ts", "src/b.ts"] : state.files);
    },
  };
  return o;
}

test("#2014 only a DIRTY merge state is a confirmed conflict", () => {
  assert(isConfirmedConflict("DIRTY"));
  assert(isConfirmedConflict("dirty"));
  for (const s of ["UNKNOWN", "CLEAN", "BLOCKED", "BEHIND", "UNSTABLE", "", null, undefined]) assert(!isConfirmedConflict(s));
});

test("#2014 decide: one round per head, capped, a stuck head escalates once", () => {
  assertEquals(decideConflictAction(null, 0), "round");
  assertEquals(decideConflictAction("round", 1), "escalate");
  assertEquals(decideConflictAction(null, 1), "round");
  assertEquals(decideConflictAction(null, CONFLICT_ROUNDS_CAP), "escalate");
  assertEquals(decideConflictAction("escalated", 0), "none");
});

test("#2014 a conflict during the wait starts one round at once, with a brief naming the files", async () => {
  await withData(async (data) => {
    const e = engine();
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, ops({ conflicted: true, head: H1 })), "round");
    assertEquals(e.published.length, 1);
    assertEquals(e.published[0].name, READINESS_READY_MESSAGE);
    assertEquals(e.published[0].correlationKey, KEY);
    const brief = String(e.published[0].variables.baseConflictBrief);
    assert(brief.includes("conflicts with its base branch") && brief.includes("src/a.ts") && brief.includes("src/b.ts"));
    assertEquals(e.published[0].variables.conflictEscalation, null);
    assertEquals((await row(data)).status, "converging");
  });
});

test("#2014 an UNKNOWN (or unreadable) mergeable state starts no round", async () => {
  await withData(async (data) => {
    const e = engine();
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, ops({ conflicted: false, head: H1 })), "none");
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, ops({ conflicted: null, head: H1 })), "none");
    assertEquals(e.published.length, 0);
    assertEquals((await row(data)).status, "waiting_review");
  });
});

test("#2014 the same head seen on many poller passes starts one round", async () => {
  await withData(async (data) => {
    const e = engine();
    const o = ops({ conflicted: true, head: H1 });
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, o), "round");
    // Further passes before the loop re-parks: the row is no longer waiting, nothing more starts.
    for (let i = 0; i < 5; i++) assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, o), "lost");
    assertEquals(e.published.length, 1);
  });
});

test("#2014 a round that does not resolve the conflict escalates once with the file list", async () => {
  await withData(async (data) => {
    const e = engine();
    const o = ops({ conflicted: true, head: H1, files: ["db/x.sql"] });
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, o), "round");
    await park(data); // the round pushed nothing: the loop re-parks on the same, still-conflicted head
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, o), "escalated");
    const q = String(e.published[1].variables.conflictEscalation);
    assert(q.includes("db/x.sql") && q.includes(H1.slice(0, 7)), q);
    assertEquals(e.published[1].variables.baseConflictBrief, null);
    await park(data); // answered without fixing it: the same head is not escalated again
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, o), "none");
    assertEquals(e.published.length, 2);
  });
});

test("#2014 rounds past the cap escalate", async () => {
  await withData(async (data) => {
    const e = engine();
    for (let i = 0; i < CONFLICT_ROUNDS_CAP; i++) {
      await park(data);
      const head = String(i).repeat(40);
      assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, ops({ conflicted: true, head })), "round");
    }
    await park(data);
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, ops({ conflicted: true, head: H2 })), "escalated");
  });
});

test("#2014 a review racing the conflict round: one release, and the review is not lost", async () => {
  // The review is consumed first: the conflict round loses and publishes nothing.
  await withData(async (data) => {
    const e = engine();
    const sampled = await row(data);
    assert(await consumeReview(data, KEY, { lastReviewId: 0, processKey: "A", waitKey: KEY }, 42));
    assertEquals(await maybeStartConflictRound(data, e.engine, sampled, KEY, ops({ conflicted: true, head: H1 })), "lost");
    assertEquals(e.published.length, 0);
  });
  // The conflict round wins: the review's consume loses, its cursor is untouched, so the next wait
  // (after the round re-parks) still finds and consumes that review.
  await withData(async (data) => {
    const e = engine();
    const sampled = await row(data);
    assertEquals(await maybeStartConflictRound(data, e.engine, sampled, KEY, ops({ conflicted: true, head: H1 })), "round");
    assert(!(await consumeReview(data, KEY, { lastReviewId: 0, processKey: "A", waitKey: KEY }, 42)));
    assertEquals((await row(data)).last_review_id ?? 0, 0);
    await park(data);
    assert(await consumeReview(data, KEY, { lastReviewId: 0, processKey: "A", waitKey: KEY }, 42));
  });
});

test("#2014 a DIRTY verdict for a head other than the canonical one is not acted on", async () => {
  await withData(async (data) => {
    const e = engine();
    // H1 was conflicted, a push replaced it with H2 between the reads: nothing is recorded for H2.
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, ops({ conflicted: true, verdictHead: H1, head: H2 })), "none");
    // A positively clean merge check contradicts the verdict: nothing either.
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, ops({ conflicted: true, head: H1, files: [] })), "none");
    assertEquals(e.published.length, 0);
    assertEquals((await row(data)).status, "waiting_review");
  });
});

test("#2014 returning to an earlier head (A -> B -> A) repeats neither its round nor its escalation", async () => {
  await withData(async (data) => {
    const e = engine();
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, ops({ conflicted: true, head: H1 })), "round");
    await park(data);
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, ops({ conflicted: true, head: H2 })), "round");
    await park(data);
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, ops({ conflicted: true, head: H1 })), "escalated");
    await park(data);
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, ops({ conflicted: true, head: H2 })), "escalated");
    await park(data);
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, ops({ conflicted: true, head: H1 })), "none");
    assertEquals(e.published.length, 4);
  });
});

test("#2014 a failed publish undoes the release so the next pass delivers the outcome", async () => {
  await withData(async (data) => {
    const failing = { publishMessage: () => Promise.reject(new Error("engine down")) } as any;
    let threw = false;
    await maybeStartConflictRound(data, failing, await row(data), KEY, ops({ conflicted: true, head: H1 })).catch(() => (threw = true));
    assert(threw);
    assertEquals((await row(data)).status, "waiting_review");
    const e = engine();
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, ops({ conflicted: true, head: H1 })), "round");
    assertEquals(String(e.published[0].variables.detail).includes("conflict round 1"), true);
  });
});

test("#2014 a failed escalation publish after a completed round restores that round, so the next pass escalates", async () => {
  await withData(async (data) => {
    const e = engine();
    const o = ops({ conflicted: true, head: H1 });
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, o), "round");
    await park(data);
    const failing = { publishMessage: () => Promise.reject(new Error("engine down")) } as any;
    let threw = false;
    await maybeStartConflictRound(data, failing, await row(data), KEY, o).catch(() => (threw = true));
    assert(threw);
    assertEquals((await row(data)).status, "waiting_review");
    assertEquals(await maybeStartConflictRound(data, e.engine, await row(data), KEY, o), "escalated");
  });
});
