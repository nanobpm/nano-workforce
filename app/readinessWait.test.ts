// Issue #1407: `readiness-ready` correlates PER WAIT, not per PR.
//
// Every review / assessment wait of a PR used to subscribe on `prKey`, so a publish delayed past the
// wait it was meant for (buffered by the engine) could release a LATER wait on the same PR without a
// new review. The parking worker now arms a per-wait key, the subscription correlates on it, and
// every publisher correlates on the key it sampled with the wait — so a late publish addresses a wait
// that no longer exists. These tests lock each side of that contract.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { assertThatInstance, byProcessId, createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "#test-assert";
import { reviewCasOpen } from "../test/reviewCas.ts";
import { applyWaitTransition } from "../test/waitTransition.ts";
import { withTrackingViews } from "../test/trackingViews.ts";
import { READINESS_READY_MESSAGE } from "./readiness.ts";
import { advanceGeneration, armReadinessWait, clearReadinessWait, endAssessmentWaitRow, readinessCorrelationKey, readinessWaitKeyFor, newerGeneration, STAMP_FENCE_SQL, transitionWithReadinessWait, WAIT_KEY_HELD_SQL } from "./readinessWait.ts";
import { pollReviews, reconcileReviewTimeout } from "./reviewStage.ts";

// biome-ignore lint/suspicious/noExplicitAny: minimal in-memory table double.
type Row = Record<string, any>;
function memTable(rows: Row[], key: string) {
  return {
    get: (k: unknown) => Promise.resolve(rows.find((r) => r[key] === k) ?? null),
    all: () => Promise.resolve([...rows]),
    find: (q: Row) => Promise.resolve(rows.filter((r) => Object.entries(q).every(([f, v]) => r[f] === v))),
    findOne: (q: Row) => Promise.resolve(rows.find((r) => Object.entries(q).every(([f, v]) => r[f] === v)) ?? null),
    insert: (r: Row) => {
      rows.push(r);
      return Promise.resolve(r);
    },
    update: (k: unknown, patch: Row) => {
      const r = rows.find((x) => x[key] === k);
      if (r) Object.assign(r, patch);
      return Promise.resolve(r);
    },
    delete: (k: unknown) => {
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i]![key] === k) rows.splice(i, 1);
      return Promise.resolve();
    },
  };
}

const REPO = "owner/repo";
const NUMBER = 7;
const PR_KEY = `${REPO}#${NUMBER}`;

// `readiness_waits` is backed by a REAL SQLite table built from the shipped migration, so the arm /
// clear statements run with SQLite's own atomicity (#1593 review) rather than a JS imitation of it.
function waitsDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../db/migrations/258_readiness_waits.sql", import.meta.url), "utf8"));
  // The closer-look table (#1176) the poller's ASSESSMENT branch reads through `data.source()`, built
  // from the shipped migrations so the keyed assessment release is exercised too (#1593 review).
  db.exec(readFileSync(new URL("../db/migrations/160_closer_look_rounds.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../db/migrations/165_closer_look_owner.sql", import.meta.url), "utf8"));
  return db;
}

function memData(prRows: Row[] = []) {
  const db = waitsDb();
  const cas = reviewCasOpen(prRows as never)();
  const exec = (sql: string, p: unknown[]) => {
    // A pull_requests release guarded on the sampled wait key: evaluate the key predicate against the
    // real readiness_waits table (its last two params), then the row CAS in the JS mirror.
    if (sql.startsWith("UPDATE pull_requests") && sql.includes(WAIT_KEY_HELD_SQL)) {
      const wk = String(p[p.length - 1]);
      const armed = (db.prepare(`SELECT wait_key FROM readiness_waits WHERE pr_key = ?`).get(PR_KEY) as Row | undefined)?.wait_key;
      const held = armed === undefined ? wk === PR_KEY : armed === wk;
      return held ? cas.exec(sql.replace(` AND ${WAIT_KEY_HELD_SQL}`, ""), p.slice(0, -2)) : Promise.resolve({ changed: 0 });
    }
    const staged = applyWaitTransition(
      sql,
      p,
      (k) => prRows.find((r) => r.pr_key === k),
      undefined,
      (k) => (db.prepare(`SELECT wait_key FROM readiness_waits WHERE pr_key = ?`).get(k) as Row | undefined)?.wait_key as string | undefined,
    );
    if (staged) return Promise.resolve(staged);
    if (!sql.includes("readiness_waits")) return cas.exec(sql, p);
    // biome-ignore lint/suspicious/noExplicitAny: node:sqlite binding params.
    const r = db.prepare(sql).run(...(p as any[]));
    return Promise.resolve({ changed: Number(r.changes) });
  };
  // No close intents in these doubles (issue #1782): every close-intent read is empty.
  const query = () => Promise.resolve([]);
  const handle = { exec, query, tx: <T>(fn: (h: unknown) => Promise<T>) => fn(handle) };
  const waitsTable = {
    get: (k: unknown) => Promise.resolve(db.prepare(`SELECT * FROM readiness_waits WHERE pr_key = ?`).get(String(k)) ?? null),
  };
  const data = {
    table: withTrackingViews((name: string, key: string) =>
      name === "readiness_waits" ? waitsTable : memTable(name === "pull_requests" ? prRows : [], key),
    ),
    open: () => handle,
    source: () => ({
      db: {
        // biome-ignore lint/suspicious/noExplicitAny: node:sqlite binding params.
        all: (sql: string, p: unknown[] = []) => db.prepare(sql).all(...(p as any[])),
        // biome-ignore lint/suspicious/noExplicitAny: node:sqlite binding params.
        run: (sql: string, p: unknown[] = []) => db.prepare(sql).run(...(p as any[])),
      },
    }),
    // biome-ignore lint/suspicious/noExplicitAny: DataLayer double.
  } as any;
  const waits = () => db.prepare(`SELECT * FROM readiness_waits`).all() as Row[];
  return { data, waits, db };
}

test("readinessWaitKeyFor is deterministic per parking job and distinct across parks", () => {
  assertEquals(readinessWaitKeyFor(PR_KEY, "J1"), readinessWaitKeyFor(PR_KEY, "J1"));
  assert(readinessWaitKeyFor(PR_KEY, "J1") !== readinessWaitKeyFor(PR_KEY, "J2"), "two parks never share a key");
  assert(readinessWaitKeyFor(PR_KEY, 1) !== PR_KEY, "an armed key never equals the legacy prKey");
});

test("readinessCorrelationKey: the armed key, the legacy prKey when unarmed, and onlyKey never clears a newer wait", async () => {
  const { data } = memData();
  assertEquals(await readinessCorrelationKey(data, PR_KEY), PR_KEY, "unarmed → legacy prKey");
  await armReadinessWait(data, PR_KEY, "K1");
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K1");
  await armReadinessWait(data, PR_KEY, "K2");
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K2", "a re-park replaces the key");
  await clearReadinessWait(data, PR_KEY, "K1");
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K2", "releasing an older wait leaves the newer one armed");
  await clearReadinessWait(data, PR_KEY, "K2");
  assertEquals(await readinessCorrelationKey(data, PR_KEY), PR_KEY);
});

function reviewFetch(reviewId = 5) {
  return (url: string | URL | Request): Promise<Response> => {
    const u = typeof url === "string" ? url : url.toString();
    const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
    if (u.includes(`/pulls/${NUMBER}/reviews`)) return json([{ id: reviewId, state: "COMMENTED", submitted_at: "2026-09-16T00:45:33Z", commit_id: "SHA" }]);
    if (u.includes("/git/ref/heads/feat/x")) return json({ object: { sha: "SHA" } });
    if (u.endsWith(`/pulls/${NUMBER}`)) return json({ head: { ref: "feat/x", sha: "SHA", repo: { full_name: REPO } }, base: { ref: "main" } });
    throw new Error(`unexpected fetch: ${u}`);
  };
}

async function withTokenTransport<T>(run: () => Promise<T>, onFetch?: () => Promise<void>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "test-token";
  const inner = reviewFetch() as typeof fetch;
  let fired = false;
  globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
    if (onFetch && !fired) {
      fired = true;
      await onFetch();
    }
    return inner(...a);
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode !== undefined) process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    else delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    if (prevTok !== undefined) process.env["GITHUB_TOKEN"] = prevTok;
    else delete process.env["GITHUB_TOKEN"];
  }
}

const parkedRow = (): Row => ({
  pr_key: PR_KEY,
  repo: REPO,
  number: NUMBER,
  status: "waiting_review",
  last_review_id: 0,
  waiting_since: "2026-09-16T00:00:00Z",
  last_nudge_at: "2000-01-01T00:00:00Z",
  updated_at: "t0",
});

test("pollReviews #1407: a fresh review is published on the ARMED wait's key, never on the bare prKey", async () => {
  const { data, waits } = memData([parkedRow()]);
  await armReadinessWait(data, PR_KEY, "K1");
  const published: { name: string; correlationKey: string }[] = [];
  const engine = { publishMessage: async (m: { name: string; correlationKey: string }) => void published.push(m) };
  await withTokenTransport(() => pollReviews(data, engine as never, "test-token"));
  assertEquals(published.map((m) => [m.name, m.correlationKey]), [[READINESS_READY_MESSAGE, "K1"]]);
  assertEquals(waits().length, 0, "the released wait's key is spent");
});

test("pollReviews #1407: a publish delayed past its wait cannot address the NEXT wait on the same PR", async () => {
  // The race from the issue: the poller samples wait K1 and consumes the review, but its publish is
  // delayed; meanwhile the loop moved on and parked a NEW wait K2. The late publish must still carry K1
  // (which no subscription uses any more), and must not disarm K2.
  const { data, waits } = memData([parkedRow()]);
  await armReadinessWait(data, PR_KEY, "K1");
  const published: string[] = [];
  const engine = {
    publishMessage: async (m: { correlationKey: string }) => {
      await armReadinessWait(data, PR_KEY, "K2"); // the next wait parks before the delayed publish lands
      published.push(m.correlationKey);
    },
  };
  await withTokenTransport(() => pollReviews(data, engine as never, "test-token"));
  assertEquals(published, ["K1"], "the delayed publish targets the wait it was sampled for");
  assertEquals(waits()[0]?.wait_key, "K2", "the newer wait stays armed — only a publish on K2 can release it");
});

test("pollReviews #1407: an unarmed wait (instance predating #1407) keeps the legacy prKey correlation", async () => {
  const { data } = memData([parkedRow()]);
  const published: string[] = [];
  const engine = { publishMessage: async (m: { correlationKey: string }) => void published.push(m.correlationKey) };
  await withTokenTransport(() => pollReviews(data, engine as never, "test-token"));
  assertEquals(published, [PR_KEY]);
});

test("reconcileReviewTimeout #1407: a review consumed through the timer arm spends the wait's key", async () => {
  const { data, waits } = memData([parkedRow()]);
  await armReadinessWait(data, PR_KEY, "K1");
  const verdict = await reconcileReviewTimeout(data, PR_KEY, {
    fetchReviews: async () => [{ id: 5, state: "COMMENTED", submitted_at: "2026-09-16T00:45:33Z", commit_id: "SHA" }],
    readHead: async () => "SHA",
    reviewPending: async () => false,
  });
  assertEquals(verdict.reviewFound, true);
  assertEquals(waits().length, 0);
});

test("progress-check #1407: a park arms a per-job wait key and hands it to the process (a redelivery re-arms the same key)", async () => {
  const { makeHandler } = await import("../workers/progress-check/worker.ts");
  const handler = makeHandler({
    readHead: async () => "sha-2",
    readAgentWork: async () => true,
    readRounds: async () => [],
    readFindings: async () => null,
    readPrState: async () => null,
    promoteDraft: async () => "not-applicable",
  });
  const { data, waits } = memData([{ pr_key: "o/r#1", last_round_head: "sha-1", process_key: "pik" }]);
  const app = {
    engine: { searchAgentInstances: async () => [], searchProcessInstances: async () => [] },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    data,
  };
  const job = { jobKey: "J9", processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "waiting", repo: "o/r", prNumber: 1 } };
  // biome-ignore lint/suspicious/noExplicitAny: worker test double.
  const out = await handler(job as any, app as any);
  const expected = readinessWaitKeyFor("o/r#1", "J9");
  assertEquals(out.readinessWaitKey, expected, "the process subscribes on the key this park armed");
  assertEquals(waits()[0]?.wait_key, expected, "the publishers read back the same key");
  // biome-ignore lint/suspicious/noExplicitAny: worker test double.
  const replay = await handler(job as any, app as any);
  assertEquals(replay.readinessWaitKey, expected, "a redelivery replays the same key");
});

test("convergence-loop.bpmn #1407: both readiness waits correlate per wait and spend the key when released", () => {
  const flat = readFileSync("resources/processes/convergence-loop.bpmn", "utf8").replace(/\s+/g, " ");
  const msg = flat.match(/<bpmn:message\b[^>]*\bname="readiness-ready"[\s\S]*?<\/bpmn:message>/)?.[0] ?? "";
  assertStringIncludes(msg, "else readinessWaitKey");
  const el = (tag: string, id: string) => flat.match(new RegExp(`<bpmn:${tag}\\b[^>]*\\bid="${id}"[\\s\\S]*?</bpmn:${tag}>`))?.[0] ?? "";
  for (const id of ["wait-review", "wait-assessment"]) {
    assertStringIncludes(el("intermediateCatchEvent", id), 'source="=&#34;&#34;" target="readinessWaitKey"', `${id} spends its key`);
  }
  assertStringIncludes(el("serviceTask", "check-converge"), 'target="readinessWaitKey"', "the gate hands the assessment wait its key");
  assertStringIncludes(el("serviceTask", "reconcile-review-timeout"), 'target="readinessWaitKey"', "a timer-arm release spends the key");
});

test("#1593 review: arming after a concurrent release between read and write still stores the key", async () => {
  const { data, db } = memData();
  await armReadinessWait(data, PR_KEY, "K1");
  // A release deletes the row while the next park is arming: the arm must still land (an upsert),
  // never update a row that is no longer there.
  db.prepare(`DELETE FROM readiness_waits WHERE pr_key = ?`).run(PR_KEY);
  await armReadinessWait(data, PR_KEY, "K2");
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K2", "publishers correlate on the armed K2");
});

test("#1593 review: clearing a stale key never deletes a newer key armed after the stale read", async () => {
  const { data, db } = memData();
  await armReadinessWait(data, PR_KEY, "K1");
  // Interleave: the next park arms K2 inside the clear's would-be read→delete window.
  const realOpen = data.open;
  data.open = () => {
    const h = realOpen();
    return {
      ...h,
      tx: <T>(fn: (x: unknown) => Promise<T>) => {
        db.prepare(`UPDATE readiness_waits SET wait_key = 'K2' WHERE pr_key = ?`).run(PR_KEY);
        return h.tx(fn);
      },
    };
  };
  await clearReadinessWait(data, PR_KEY, "K1");
  data.open = realOpen;
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K2", "the newer wait stays armed");
});

test("#1593 review: a review sampled for wait K1 cannot release a replacement wait K2 armed mid-pass", async () => {
  const { data, waits } = memData([parkedRow()]);
  await armReadinessWait(data, PR_KEY, "K1");
  const published: string[] = [];
  const engine = { publishMessage: async (m: { correlationKey: string }) => void published.push(m.correlationKey) };
  // The re-park lands between the pass's wait sample and its consume (during the GitHub reads).
  await withTokenTransport(() => pollReviews(data, engine as never, "test-token"), async () => armReadinessWait(data, PR_KEY, "K2"));
  assertEquals(published, [], "nothing published: the sampled wait K1 is gone");
  assertEquals(waits()[0]?.wait_key, "K2", "the replacement wait stays armed");
});

test("#1593 review: the timer-arm consume is guarded on the wait key sampled with the row", async () => {
  const { data, waits } = memData([parkedRow()]);
  await armReadinessWait(data, PR_KEY, "K1");
  const verdict = await reconcileReviewTimeout(data, PR_KEY, {
    fetchReviews: async () => {
      await armReadinessWait(data, PR_KEY, "K2");
      return [{ id: 5, state: "COMMENTED", submitted_at: "2026-09-16T00:45:33Z", commit_id: "SHA" }];
    },
    readHead: async () => "SHA",
    reviewPending: async () => false,
  });
  assertEquals(verdict.reviewFound, false);
  assertEquals(waits()[0]?.wait_key, "K2");
});

test("#1593 review: a stale job cannot overwrite a replacement's armed key (owner-fenced park)", async () => {
  const rows: Row[] = [{ pr_key: PR_KEY, process_key: "old", status: "converging" }];
  const { data } = memData(rows);
  // The replacement owner parks and arms K2 after the stale job's ownership check.
  rows[0]!.process_key = "new";
  assert(await transitionWithReadinessWait(data, PR_KEY, { owner: "new" }, "K2", { status: "waiting_review" }));
  const stale = await transitionWithReadinessWait(data, PR_KEY, { owner: "old" }, "K1", { status: "waiting_review", waiting_since: "x" });
  assertEquals(stale, false, "the stale park is refused");
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K2", "the replacement's key survives");
  assertEquals(rows[0]!.waiting_since, undefined, "the stale park wrote nothing");
  // The legacy (keyless) branch's clear is fenced the same way.
  assertEquals(await transitionWithReadinessWait(data, PR_KEY, { owner: "old" }, "", { status: "waiting_review" }), false);
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K2", "a stale legacy clear never deletes the replacement's key");
});

test("#1593 review: a strict owner+stage fence refuses a handoff staged after a replacement armed its key", async () => {
  const rows: Row[] = [{ pr_key: PR_KEY, process_key: "merge-1", status: "waiting_merge" }];
  const { data } = memData(rows);
  rows[0]!.process_key = "conv-2";
  rows[0]!.status = "waiting_review";
  await armReadinessWait(data, PR_KEY, "K2");
  const staged = await transitionWithReadinessWait(data, PR_KEY, { owner: "merge-1", strict: true, status: "waiting_merge" }, "", { status: "waiting_review" });
  assertEquals(staged, false);
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K2", "the handoff cleanup never deletes the replacement's key");
  // While the predecessor still owns the row, the staging clears its key in the same transition.
  rows[0]!.process_key = "merge-1";
  rows[0]!.status = "waiting_merge";
  assert(await transitionWithReadinessWait(data, PR_KEY, { owner: "merge-1", strict: true, status: "waiting_merge" }, "", { status: "waiting_review" }));
  assertEquals(await readinessCorrelationKey(data, PR_KEY), PR_KEY);
  assertEquals(rows[0]!.status, "waiting_review");
});

test("#1593 review: a review release queued behind an in-flight park transaction never releases the replaced key", async () => {
  const { serialTx } = await import("./serialTx.ts");
  const { consumeReview } = await import("./reviewStage.ts");
  const rows: Row[] = [{ pr_key: PR_KEY, process_key: "run", status: "waiting_review", last_review_id: 0 }];
  const { data } = memData(rows);
  await armReadinessWait(data, PR_KEY, "K1");
  let openGate!: () => void;
  const gate = new Promise<void>((r) => {
    openGate = r;
  });
  // A park holding the queue on the shared connection: row write done, key write still pending.
  const park = serialTx(data.open(), async (q: { exec: (s: string, p: unknown[]) => Promise<unknown> }) => {
    await gate;
    await q.exec(`UPDATE "readiness_waits" SET "wait_key" = ? WHERE "pr_key" = ?`, ["K2", PR_KEY]);
  });
  const release = consumeReview(data, PR_KEY, { lastReviewId: 0, processKey: "run", waitKey: "K1" }, 9);
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(rows[0]!.status, "waiting_review", "the release must not interleave inside the park");
  openGate();
  await park;
  assertEquals(await release, false, "after the park re-armed K2, a K1 release loses");
  assertEquals(rows[0]!.status, "waiting_review");
});

// #1593 review: the ASSESSMENT release (gw-assessment-wait) is keyed exactly like the review release.
const assessmentRow = (): Row => ({ ...parkedRow(), process_key: "run" });
function parkAssessment(db: DatabaseSync) {
  // Escalated on an OLD head, so the live head "SHA" is a new-head trigger.
  db.prepare(`INSERT INTO closer_look_rounds (pr_key, phase, head_sha, process_key, updated_at) VALUES (?, 'awaiting', 'OLDHEAD', 'run', 't0')`).run(PR_KEY);
}

test("pollReviews #1593: an assessment release publishes on the ARMED wait key K1 and spends it", async () => {
  const { data, waits, db } = memData([assessmentRow()]);
  parkAssessment(db);
  await armReadinessWait(data, PR_KEY, "K1");
  const published: string[] = [];
  const engine = { publishMessage: async (m: { correlationKey: string }) => void published.push(m.correlationKey) };
  await withTokenTransport(() => pollReviews(data, engine as never, "test-token"));
  assertEquals(published, ["K1"], "released on the assessment wait's own key, never the bare prKey");
  assertEquals(waits().length, 0, "the released wait's key is spent");
});

test("pollReviews #1593: a delayed K1 assessment publish after a re-park on K2 leaves K2 armed and unreleased", async () => {
  const { data, waits, db } = memData([assessmentRow()]);
  parkAssessment(db);
  await armReadinessWait(data, PR_KEY, "K1");
  const published: string[] = [];
  const engine = {
    publishMessage: async (m: { correlationKey: string }) => {
      await armReadinessWait(data, PR_KEY, "K2"); // the loop re-parks before the delayed publish lands
      published.push(m.correlationKey);
    },
  };
  await withTokenTransport(() => pollReviews(data, engine as never, "test-token"));
  assertEquals(published, ["K1"], "the late publish addresses only the spent wait K1");
  assertEquals(waits()[0]?.wait_key, "K2", "K2 stays armed: no publish on K2 means its model wait is not released");
});

test("pollReviews #1593: an assessment wait re-parked on K2 mid-pass is not released by the K1 sample", async () => {
  const { data, waits, db } = memData([assessmentRow()]);
  parkAssessment(db);
  await armReadinessWait(data, PR_KEY, "K1");
  const published: string[] = [];
  const engine = { publishMessage: async (m: { correlationKey: string }) => void published.push(m.correlationKey) };
  await withTokenTransport(() => pollReviews(data, engine as never, "test-token"), async () => armReadinessWait(data, PR_KEY, "K2"));
  assertEquals(published, [], "nothing published for the replaced K1 wait");
  assertEquals(waits()[0]?.wait_key, "K2");
});

const park = (data: unknown, jobKey: string, waitKey: string) =>
  transitionWithReadinessWait(data as never, PR_KEY, { owner: "run", stamp: { jobKey } }, waitKey, { status: "waiting_review", last_progress_job_key: jobKey });

test("#1593 review: an older delivery whose FIRST read happens after a newer park never overwrites the newer wait key", async () => {
  const rows: Row[] = [{ pr_key: PR_KEY, process_key: "run", status: "converging", last_progress_job_key: "100" }];
  const { data } = memData(rows);
  // Job 101 was dispatched, but its delivery was delayed until AFTER job 102 parked and armed K2. It
  // would now "observe" 102 — the fence is bound to the job's own generation, not that read.
  assert(await park(data, "102", "K2"));
  assertEquals(await park(data, "101", "K1"), false, "the older job is fenced out by the newer generation");
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K2");
  assertEquals(rows[0]!.last_progress_job_key, "102");
  // A crash-redelivery of 102 never re-writes (it replays the committed outcome); its key stays armed.
  assertEquals(await park(data, "102", "K2"), false);
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K2");
});

test("#1593 review: generations compare numerically (a shorter key is older), never lexically", async () => {
  const rows: Row[] = [{ pr_key: PR_KEY, process_key: "run", status: "converging", last_progress_job_key: "999" }];
  const { data } = memData(rows);
  assert(await park(data, "1000", "K_new"), "1000 is newer than 999");
  assertEquals(await park(data, "999", "K_old"), false);
  assertEquals(newerGeneration("1000", "999"), true);
  assertEquals(newerGeneration("999", "1000"), false);
  assertEquals(newerGeneration("5", null), true);
  assertEquals(newerGeneration("5", "5"), false);
});

test("#1593 review: a stale progress-check delivery never overwrites a newer ASSESSMENT park (shared generation)", async () => {
  const rows: Row[] = [{ pr_key: PR_KEY, process_key: "run", status: "converging", last_progress_job_key: "100" }];
  const { data } = memData(rows);
  assert(await park(data, "102", "K_G2")); // the gate's park
  assertEquals(await park(data, "101", "K_J1"), false); // the older progress-check
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K_G2");
});

test("#1593 review: a duplicate delivery of an already-applied, already-RELEASED park is a no-op (never re-arms)", async () => {
  const rows: Row[] = [{ pr_key: PR_KEY, process_key: "run", status: "converging", last_progress_job_key: "100" }];
  const { data } = memData(rows);
  // Delivery A of job 101 stalled; delivery A' of the same job parked K1 ...
  assert(await park(data, "101", "K1"));
  // ... and the poller released that wait (row converging, key cleared) WITHOUT changing the stamp.
  rows[0]!.status = "converging";
  await clearReadinessWait(data, PR_KEY, "K1");
  // Stalled delivery A now resumes its write: it must not restore waiting_review nor re-arm K1.
  assertEquals(await park(data, "101", "K1"), false);
  assertEquals(rows[0]!.status, "converging");
  assertEquals(await readinessCorrelationKey(data, PR_KEY), PR_KEY, "no wait re-armed");
});

test("#1593 review: STAMP_FENCE_SQL itself (real SQLite) admits only strictly newer generations", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE pull_requests (pr_key TEXT PRIMARY KEY, status TEXT, last_progress_job_key TEXT);
    CREATE TABLE readiness_waits (pr_key TEXT PRIMARY KEY, wait_key TEXT, armed_at TEXT);`);
  const can = (stamp: string | null, status: string, armed: string | null, jobKey: string, _wait: string | null) => {
    db.exec("DELETE FROM pull_requests; DELETE FROM readiness_waits;");
    db.prepare("INSERT INTO pull_requests VALUES (?, ?, ?)").run(PR_KEY, status, stamp);
    if (armed !== null) db.prepare("INSERT INTO readiness_waits VALUES (?, ?, 'now')").run(PR_KEY, armed);
    const r = db.prepare(`UPDATE "pull_requests" SET "status" = "status" WHERE "pr_key" = ?${STAMP_FENCE_SQL}`).run(PR_KEY, jobKey, jobKey, jobKey);
    return Number(r.changes) === 1;
  };
  assert(can(null, "converging", null, "5", "K"));
  assert(can("99", "converging", null, "100", "K"));
  assertEquals(can("100", "converging", null, "99", "K"), false);
  assertEquals(can("101", "converging", null, "100", "K"), false);
  assertEquals(can("100", "waiting_review", "K", "100", "K"), false, "an equal-generation duplicate never overwrites an in-force park");
  assertEquals(can("100", "converging", null, "100", "K"), false, "replay after release");
  assertEquals(can("100", "waiting_review", "K2", "100", "K"), false, "replay against a different armed wait");
  assertEquals(can("100", "waiting_review", "K", "100", null), false, "non-park replay");
});

test("#1593 review: a duplicate non-park write of an applied job is a no-op", async () => {
  const rows: Row[] = [{ pr_key: PR_KEY, process_key: "run", status: "waiting_review", last_progress_job_key: "101" }];
  const { data } = memData(rows);
  const wrote = await transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { jobKey: "101" } }, undefined, { status: "converging", last_progress_job_key: "101" });
  assertEquals(wrote, false);
  assertEquals(rows[0]!.status, "waiting_review");
});

test("#1593 review: the progress-check replay read waits for an in-flight park transaction (never sees an uncommitted stamp)", async () => {
  const { serialTx } = await import("./serialTx.ts");
  const { makeHandler } = await import("../workers/progress-check/worker.ts");
  const handler = makeHandler({
    readHead: async () => "sha-2",
    readAgentWork: async () => true,
    readRounds: async () => [],
    readFindings: async () => null,
    readPrState: async () => null,
    promoteDraft: async () => "not-applicable",
  });
  const rows: Row[] = [{ pr_key: "o/r#1", last_round_head: "sha-1", process_key: "pik" }];
  const { data } = memData(rows);
  const app = {
    engine: { searchAgentInstances: async () => [], searchProcessInstances: async () => [] },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    data,
  };
  let openGate!: () => void;
  const gate = new Promise<void>((r) => {
    openGate = r;
  });
  // A park of the SAME job holding the queue: its stamp is visible on the shared connection but then
  // rolls back.
  const park = serialTx(data.open(), async () => {
    rows[0]!.last_progress_job_key = "J9";
    rows[0]!.last_progress_result = JSON.stringify({ progressed: true, readinessWaitKey: "never-armed" });
    await gate;
    delete rows[0]!.last_progress_job_key;
    delete rows[0]!.last_progress_result;
    throw new Error("rollback");
  }).catch(() => undefined);
  const job = { jobKey: "J9", processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "waiting", repo: "o/r", prNumber: 1 } };
  // biome-ignore lint/suspicious/noExplicitAny: worker test double.
  const redelivery = handler(job as any, app as any);
  await new Promise((r) => setTimeout(r, 10));
  openGate();
  await park;
  const out = await redelivery;
  assert(out.readinessWaitKey !== "never-armed", "the redelivery never replays a key from a rolled-back park");
  assertEquals(out.readinessWaitKey, readinessWaitKeyFor("o/r#1", "J9"), "it re-derives and durably arms its own key");
});

test("#1593 review: a concurrent delivery of the same job whose park is fenced out replays the committed (non-park) outcome", async () => {
  const { makeHandler } = await import("../workers/progress-check/worker.ts");
  const rows: Row[] = [{ pr_key: "o/r#1", last_round_head: "sha-1", process_key: "pik" }];
  const committed = { progressed: true, huskRetries: 0, ciRed: false, convergedHead: false, prGone: "" };
  const handler = makeHandler({
    // The sibling delivery commits its NON-park outcome while this one is mid-flight (past its replay read).
    readHead: async () => {
      Object.assign(rows[0]!, { status: "converging", last_progress_job_key: "J9", last_progress_result: JSON.stringify(committed) });
      return "sha-2";
    },
    readAgentWork: async () => true,
    readRounds: async () => [],
    readFindings: async () => null,
    readPrState: async () => null,
    promoteDraft: async () => "not-applicable",
  });
  const { data, waits } = memData(rows);
  const app = {
    engine: { searchAgentInstances: async () => [], searchProcessInstances: async () => [] },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    data,
  };
  const job = { jobKey: "J9", processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "waiting", repo: "o/r", prNumber: 1 } };
  // biome-ignore lint/suspicious/noExplicitAny: worker test double.
  const out = await handler(job as any, app as any);
  assertEquals(out.readinessWaitKey, undefined, "never hands the engine a wait key the fence refused to arm");
  assertEquals(out, committed, "replays the committed outcome of this job");
  assertEquals(waits().length, 0, "no wait was armed");
});

test("#1593 review: a concurrent same-job delivery with a DIFFERENT observation never overwrites the committed park", async () => {
  const { makeHandler } = await import("../workers/progress-check/worker.ts");
  const rows: Row[] = [{ pr_key: "o/r#1", last_round_head: "sha-1", process_key: "pik" }];
  const waitKey = readinessWaitKeyFor("o/r#1", "J9");
  const committed = { progressed: true, huskRetries: 0, ciRed: false, convergedHead: false, prGone: "", readinessWaitKey: waitKey };
  const { data, waits } = memData(rows);
  const handler = makeHandler({
    // The sibling delivery of the SAME job commits its PARK (head sha-X, wait armed) while this one is
    // mid-flight; this delivery then observes a different head (sha-2) and tries to park too.
    readHead: async () => {
      Object.assign(rows[0]!, { status: "waiting_review", waiting_since: "t0", last_round_head: "sha-X", last_progress_job_key: "J9", last_progress_result: JSON.stringify(committed) });
      await armReadinessWait(data, "o/r#1", waitKey);
      return "sha-2";
    },
    readAgentWork: async () => true,
    readRounds: async () => [],
    readFindings: async () => null,
    readPrState: async () => null,
    promoteDraft: async () => "not-applicable",
  });
  const app = {
    engine: { searchAgentInstances: async () => [], searchProcessInstances: async () => [] },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    data,
  };
  const job = { jobKey: "J9", processInstanceKey: "pik", variables: { prKey: "o/r#1", status: "waiting", repo: "o/r", prNumber: 1 } };
  // biome-ignore lint/suspicious/noExplicitAny: worker test double.
  const out = await handler(job as any, app as any);
  assertEquals(out, committed, "replays the committed park outcome");
  assertEquals(rows[0]!.last_round_head, "sha-X", "the committed park's head is not overwritten");
  assertEquals(rows[0]!.waiting_since, "t0", "the committed review cutoff is not overwritten");
  assertEquals(rows[0]!.last_progress_result, JSON.stringify(committed), "the saved outcome is not overwritten");
  assertEquals(waits()[0]?.wait_key, waitKey);
});

test("#1593 review: a delayed duplicate of the K1 timeout job never consumes or clears a newer wait K2", async () => {
  const rows = [parkedRow()];
  const { data, waits } = memData(rows);
  // The instance parked K2 after K1's timeout job completed; a delayed duplicate of that job now runs.
  await armReadinessWait(data, PR_KEY, "K2");
  const before = { ...rows[0] };
  const verdict = await reconcileReviewTimeout(
    data,
    PR_KEY,
    {
      fetchReviews: async () => [{ id: 5, state: "COMMENTED", submitted_at: "2026-09-16T00:45:33Z", commit_id: "SHA" }],
      readHead: async () => "SHA",
      reviewPending: async () => false,
    },
    { waitKey: "K1" },
  );
  assertEquals(verdict.reviewFound, false);
  assertEquals(waits()[0]?.wait_key, "K2", "K2 stays armed");
  assertEquals(rows[0]!.status, before.status, "K2's row is not consumed");
  assertEquals(rows[0]!.last_review_id, before.last_review_id);
});

test("#1593 review: the timeout job's OWN wait key still consumes a fresh review", async () => {
  const { data, waits } = memData([parkedRow()]);
  await armReadinessWait(data, PR_KEY, "K1");
  const verdict = await reconcileReviewTimeout(
    data,
    PR_KEY,
    {
      fetchReviews: async () => [{ id: 5, state: "COMMENTED", submitted_at: "2026-09-16T00:45:33Z", commit_id: "SHA" }],
      readHead: async () => "SHA",
      reviewPending: async () => false,
    },
    { waitKey: "K1" },
  );
  assertEquals(verdict.reviewFound, true);
  assertEquals(waits().length, 0, "K1 is spent");
});

test("#1593 closer look: a replacement wait armed mid-reconcile stops the stale timeout before requestReview", async () => {
  const { data, waits } = memData([parkedRow()]);
  await armReadinessWait(data, PR_KEY, "K1");
  let requested = 0;
  const verdict = await reconcileReviewTimeout(
    data,
    PR_KEY,
    {
      fetchReviews: async () => {
        await armReadinessWait(data, PR_KEY, "K2"); // a re-park arms a new wait, same owner, still waiting_review
        return [];
      },
      readHead: async () => "SHA",
      reviewPending: async () => false,
      requestReview: async () => {
        requested++;
        return "requested";
      },
    },
    { waitKey: "K1", canExtend: true },
  );
  assertEquals(requested, 0, "the stale timeout never re-requests a review");
  assertEquals(verdict.reviewFound, false);
  assertStringIncludes(verdict.detail ?? "", "superseded: a newer readiness wait is armed");
  assertEquals(waits()[0]?.wait_key, "K2", "K2 stays armed");
});

/** A real-SQLite DataLayer double whose `tx` is a genuine BEGIN/COMMIT/ROLLBACK, so atomicity is real. */
function sqliteData() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE pull_requests (pr_key TEXT PRIMARY KEY, status TEXT, process_key TEXT, last_progress_job_key TEXT, waiting_since TEXT, updated_at TEXT);
    CREATE TABLE readiness_waits (pr_key TEXT PRIMARY KEY, wait_key TEXT, armed_at TEXT);
    CREATE TABLE closer_look_rounds (pr_key TEXT PRIMARY KEY, phase TEXT, head_sha TEXT, job_key TEXT, result TEXT, process_key TEXT, updated_at TEXT);`);
  const handle = {
    // biome-ignore lint/suspicious/noExplicitAny: node:sqlite binding params.
    exec: async (sql: string, p: unknown[] = []) => ({ changed: Number(db.prepare(sql).run(...(p as any[])).changes) }),
    // biome-ignore lint/suspicious/noExplicitAny: node:sqlite binding params.
    query: async (sql: string, p: unknown[] = []) => db.prepare(sql).all(...(p as any[])),
    tx: async <T>(fn: (h: unknown) => Promise<T>) => {
      db.exec("BEGIN");
      try {
        const r = await fn(handle);
        db.exec("COMMIT");
        return r;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  // biome-ignore lint/suspicious/noExplicitAny: DataLayer double.
  const data = { open: () => handle } as any;
  const state = () => [(db.prepare(`SELECT status FROM pull_requests`).get() as Row).status, (db.prepare(`SELECT wait_key FROM readiness_waits`).get() as Row | undefined)?.wait_key];
  const record = () => { const r = db.prepare(`SELECT phase, job_key FROM closer_look_rounds`).get(); return r ? { ...r } : undefined; };
  return { db, data, state, record };
}

test("#1593 review: endAssessmentWaitRow (real SQLite) — an older gate delivery never demotes a newer park nor deletes its key", async () => {
  const { db, data, state } = sqliteData();
  db.prepare(`INSERT INTO pull_requests VALUES (?, 'waiting_review', 'run', '200', NULL, NULL)`).run(PR_KEY);
  db.prepare(`INSERT INTO readiness_waits VALUES (?, 'K2', 'x')`).run(PR_KEY);
  // Older delivery (job 150) read the newer 'awaiting' record recorded with K2.
  assertEquals(await endAssessmentWaitRow(data, PR_KEY, "run", "K2", { jobKey: "150" }), false);
  assertEquals(state(), ["waiting_review", "K2"], "older delivery is fenced out atomically");
  // A replay of the parking job itself (same generation) is fenced too.
  assertEquals(await endAssessmentWaitRow(data, PR_KEY, "run", "K2", { jobKey: "200" }), false);
  assertEquals(state(), ["waiting_review", "K2"]);
  // A genuinely newer gate delivery ends the wait.
  assertEquals(await endAssessmentWaitRow(data, PR_KEY, "run", "K2", { jobKey: "1000" }), true);
  assertEquals(state(), ["converging", undefined]);
});

test("#1593 review: the entry exit does NOT stamp, so the SAME job's recheck re-park still holds", async () => {
  const { db, data, state } = sqliteData();
  db.prepare(`INSERT INTO pull_requests VALUES (?, 'waiting_review', 'run', '100', NULL, NULL)`).run(PR_KEY);
  db.prepare(`INSERT INTO readiness_waits VALUES (?, 'K1', 'x')`).run(PR_KEY);
  // J2 (a timer recheck on the same unaccepted head) exits J1's wait at entry...
  assertEquals(await endAssessmentWaitRow(data, PR_KEY, "run", "K1", { jobKey: "200" }), true);
  assertEquals(state(), ["converging", undefined]);
  assertEquals((db.prepare(`SELECT last_progress_job_key AS k FROM pull_requests`).get() as Row).k, "100", "entry exit leaves the stamp");
  // ...then re-parks K2: must hold, else the engine waits on an unarmed key.
  const row = { status: "waiting_review", waiting_since: "t", last_progress_job_key: "200", updated_at: "t" };
  assertEquals(await transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { jobKey: "200" } }, "K2", row), true);
  assertEquals(state(), ["waiting_review", "K2"]);
});

test("#1593 review: advanceGeneration after a non-park outcome fences out a concurrent duplicate of the SAME job", async () => {
  const { db, data, state } = sqliteData();
  db.prepare(`INSERT INTO pull_requests VALUES (?, 'waiting_review', 'run', '100', NULL, NULL)`).run(PR_KEY);
  db.prepare(`INSERT INTO readiness_waits VALUES (?, 'K1', 'x')`).run(PR_KEY);
  assertEquals(await endAssessmentWaitRow(data, PR_KEY, "run", "K1", { jobKey: "200" }), true);
  // Delivery A finishes non-park (e.g. reviewStale) and advances the generation.
  assertEquals(await advanceGeneration(data, PR_KEY, "run", "200"), true);
  assertEquals((db.prepare(`SELECT last_progress_job_key AS k FROM pull_requests`).get() as Row).k, "200");
  // Delivery B of J2 later tries to park K2: fenced out.
  const row = { status: "waiting_review", waiting_since: "t", last_progress_job_key: "200", updated_at: "t" };
  assertEquals(await transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { jobKey: "200" } }, "K2", row), false);
  assertEquals(state(), ["converging", undefined]);
  // Never regresses the generation, and is owner-fenced.
  assertEquals(await advanceGeneration(data, PR_KEY, "run", "150"), false);
  assertEquals(await advanceGeneration(data, PR_KEY, "other", "900"), false);
  assertEquals(await transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { jobKey: "300" } }, "K3", { ...row, last_progress_job_key: "300" }), true);
});

test("#1593 review: a stale gate exit never overwrites a newer park's closer-look record (fence + record are one tx)", async () => {
  const { demoteAssessmentWaitIn } = await import("./closerLook.ts");
  const { db, data, record } = sqliteData();
  // K1's delivery (job 300) sampled the record parked by job 100; job 200 then re-parked K2.
  db.prepare(`INSERT INTO pull_requests VALUES (?, 'waiting_review', 'run', '400', NULL, NULL)`).run(PR_KEY);
  db.prepare(`INSERT INTO readiness_waits VALUES (?, 'K2', 'x')`).run(PR_KEY);
  db.prepare(`INSERT INTO closer_look_rounds VALUES (?, 'awaiting', 'abc', '400', '{}', 'run', 'x')`).run(PR_KEY);
  const exit = { phase: "escalated" as const, head: "abc" };
  const held = await endAssessmentWaitRow(data, PR_KEY, "run", "K1", { jobKey: "300" }, (q) => demoteAssessmentWaitIn(q, PR_KEY, "100", exit));
  assertEquals(held, false, "the stale delivery is fenced out");
  assertEquals(record(), { phase: "awaiting", job_key: "400" }, "K2's awaiting record survives");
  // Even when the row fence holds, the demotion only applies to the SAME parked record it sampled.
  db.prepare(`UPDATE pull_requests SET last_progress_job_key = '100'`).run();
  assertEquals(await endAssessmentWaitRow(data, PR_KEY, "run", "K1", { jobKey: "300" }, (q) => demoteAssessmentWaitIn(q, PR_KEY, "100", exit)), true);
  assertEquals(record(), { phase: "awaiting", job_key: "400" }, "a record parked by another job is never demoted");
  // The genuine exit of the recorded park demotes it.
  assertEquals(await endAssessmentWaitRow(data, PR_KEY, "run", "K2", { jobKey: "500" }, (q) => demoteAssessmentWaitIn(q, PR_KEY, "400", exit)), true);
  assertEquals(record(), { phase: "escalated", job_key: null });
});

test("#1593 review: a park and its closer-look record commit or roll back TOGETHER", async () => {
  const { writeCloserLookIn } = await import("./closerLook.ts");
  const { db, data, state, record } = sqliteData();
  db.prepare(`INSERT INTO pull_requests VALUES (?, 'converging', 'run', NULL, NULL, NULL)`).run(PR_KEY);
  const rec = { phase: "awaiting" as const, head: "abc", jobKey: "10", result: "{}", owner: "run" };
  const row = { status: "waiting_review", waiting_since: "t", last_progress_job_key: "10", updated_at: "t" };
  // A failure inside the transaction rolls back the park AND the key — never a parked row without its record.
  await assertRejects(() =>
    transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { jobKey: "10" } }, "K1", row, async (q) => {
      await writeCloserLookIn(q, PR_KEY, rec);
      throw new Error("boom");
    }),
  );
  assertEquals(state(), ["converging", undefined]);
  assertEquals(record(), undefined);
  assertEquals(await transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { jobKey: "10" } }, "K1", row, (q) => writeCloserLookIn(q, PR_KEY, rec)), true);
  assertEquals(state(), ["waiting_review", "K1"]);
  assertEquals(record(), { phase: "awaiting", job_key: "10" });
  // A fenced-out (superseded) park writes no record either.
  db.prepare(`DELETE FROM closer_look_rounds`).run();
  assertEquals(await transitionWithReadinessWait(data, PR_KEY, { owner: "other", strict: true }, "K9", row, (q) => writeCloserLookIn(q, PR_KEY, rec)), false);
  assertEquals(record(), undefined);
});

test("#1593 review: a timeout reconcile racing the poller's consumption reports the review found, not superseded", async () => {
  const rows = [parkedRow()];
  const { data } = memData(rows);
  await armReadinessWait(data, PR_KEY, "K1");
  // The poller consumes K1's review between the reconcile's status read and its key read.
  const realGet = data.table("readiness_waits", "pr_key").get;
  const waitsTable = data.table("readiness_waits", "pr_key");
  waitsTable.get = async (k: unknown) => {
    rows[0]!.status = "converging";
    await clearReadinessWait(data, PR_KEY, "K1");
    return realGet(k);
  };
  const verdict = await reconcileReviewTimeout(
    data,
    PR_KEY,
    { fetchReviews: async () => [], readHead: async () => "SHA", reviewPending: async () => false },
    { waitKey: "K1" },
  );
  assertEquals(verdict.reviewFound, true, verdict.detail);
});

test("#1593 review: endAssessmentWait — an older gate delivery does not own the exit of a newer park", async () => {
  const { endAssessmentWait } = await import("./closerLook.ts");
  const parked = { phase: "awaiting" as const, head: "abc", jobKey: "200" };
  assertEquals(endAssessmentWait(parked, "150"), null);
  assertEquals(endAssessmentWait(parked, "99"), null, "numeric, not lexical");
  assertEquals(endAssessmentWait(parked, "201")?.phase, "escalated");
});

// ── Engine-backed (#1593 review): the per-wait correlation in convergence-loop.bpmn, run through the
// testkit WASM engine rather than XML inspection or a fake engine. A late `readiness-ready` addressed
// to a released wait's key must never release the NEXT wait on the same PR, for both the review wait
// and the assessment wait; an unarmed wait still correlates on the legacy prKey.
const LOOP_MODEL = readFileSync(new URL("../resources/processes/convergence-loop.bpmn", import.meta.url), "utf8");
const LOOP_PR = "o/r#1";
const LOOP_VARS: Record<string, unknown> = {
  prKey: LOOP_PR, repo: "o/r", prNumber: 1, prUrl: "https://example.test/pr/1", round: 1, maxRounds: 20,
  reviewWaitTimeout: "PT30M", ackRetryRound: 0, ackRetryMax: 2, advPass: 0, advMax: 0, abandonBrief: null,
  status: null, question: null, summary: null, answer: null, scopePending: false, scopeAnswer: null,
  convergeBlocked: null, convergeBlockReason: null, convergeAckOnly: null, reviewStale: null,
  assessmentPending: null, roundEntryHead: null, huskRetries: 0, progressed: true, escalated: null,
  humanApproval: false, readinessWaitKey: "",
};
const loopEngines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(loopEngines.map((e) => e.close()));
});

type JobOut = Record<string, unknown>;
async function bootLoop(handlers: Record<string, (n: number) => JobOut>) {
  const engine = await createWasmEngineClient();
  loopEngines.push(engine);
  await engine.deployResources([{ name: "convergence-loop.bpmn", content: LOOP_MODEL, contentType: "text/xml" }]);
  const calls: Record<string, number> = {};
  for (const [jobType, h] of Object.entries(handlers)) {
    calls[jobType] = 0;
    await engine.registerWorker(jobType, () => h(++calls[jobType]!));
  }
  await engine.createInstance({ processDefinitionId: "convergence-loop", awaitCompletion: false, variables: LOOP_VARS });
  return { engine, calls };
}
function completedAt(engine: WasmEngineClient, elementId: string): number {
  const snap = engine.snapshot() as { elementStats?: { elementId: string; completed: number }[] };
  return (snap.elementStats ?? []).find((s) => s.elementId === elementId)?.completed ?? 0;
}
const ready = (engine: WasmEngineClient, correlationKey: string) =>
  engine.publishMessage({ name: READINESS_READY_MESSAGE, correlationKey, variables: { ready: true, detail: "review 1 (COMMENTED)" } });

const COMMON: Record<string, (n: number) => JobOut> = {
  "senior:adversarial-review": () => ({ adversarialFindings: "", adversarialSummary: "" }),
  "lock.acquire": () => ({ lockGranted: true }),
  "lock.release": () => ({}),
  "pr.issue-claim": () => ({ claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false }),
  "pr.capture-head": () => ({ roundEntryHead: "sha-entry" }),
  "pr.liveness-check": () => ({ prGone: "" }),
  "pr.persist-round": () => ({}),
  "senior:scope-classify": () => ({ scopeBlocked: false, scopeBlockReason: "" }),
  "pr.scope-rulings": () => ({}),
  "pr.scope-rulings-check": () => ({}),
  "pr.finalize": () => ({}),
  "pr.persist-escalation": () => ({ escalated: true }),
  "pr.answer-escalation": () => ({}),
};

function reviewLoop(keys: string[]) {
  return bootLoop({
    ...COMMON,
    "senior:pr-review": () => ({ status: "addressed", summary: "pushed" }),
    "pr.progress-check": (n) => ({ progressed: true, huskRetries: 0, huskRetry: false, ciRed: false, prGone: "", readinessWaitKey: keys[n - 1] ?? "" }),
  });
}

test("engine #1593: a late readiness-ready on review wait A never releases the next review wait B", async () => {
  const { engine, calls } = await reviewLoop(["K-A", "K-B"]);
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
  assertEquals(calls["senior:pr-review"], 1);
  await ready(engine, "K-A");
  assertEquals(completedAt(engine, "wait-review"), 1, "A releases the first review wait");
  assertEquals(calls["senior:pr-review"], 2, "the loop ran the next round and parked on B");
  await ready(engine, "K-A"); // late / buffered publish for the already-released wait A
  assertEquals(completedAt(engine, "wait-review"), 1, "a late A publish must not release wait B");
  assertEquals(calls["senior:pr-review"], 2, "still parked on B");
  await ready(engine, "K-B");
  assertEquals(completedAt(engine, "wait-review"), 2, "B's own key releases wait B");
  assertEquals(calls["senior:pr-review"], 3);
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
});

test("engine #1593: an unarmed review wait (empty readinessWaitKey) correlates on the legacy prKey", async () => {
  const { engine, calls } = await reviewLoop(["", ""]);
  await ready(engine, "K-other");
  assertEquals(completedAt(engine, "wait-review"), 0, "a foreign key must not release an unarmed wait");
  await ready(engine, LOOP_PR);
  assertEquals(completedAt(engine, "wait-review"), 1, "prKey releases the unarmed wait");
  assertEquals(calls["senior:pr-review"], 2);
});

function assessmentLoop(keys: string[]) {
  const pending = (k: string): JobOut => ({ convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, reviewStale: false, assessmentPending: true, reviewWaitCutoff: "2026-12-07T00:00:00Z", readinessWaitKey: k });
  return bootLoop({
    ...COMMON,
    "senior:pr-review": () => ({ status: "converged", summary: "nothing left" }),
    "pr.progress-check": () => ({ progressed: true, huskRetries: 0, huskRetry: false, ciRed: false, prGone: "" }),
    "pr.converge-gate": (n) =>
      n <= keys.length ? pending(keys[n - 1]!) : { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, reviewStale: false },
  });
}

test("engine #1593: a late readiness-ready on assessment wait A never releases the next assessment wait B", async () => {
  const { engine, calls } = await assessmentLoop(["K-A", "K-B"]);
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
  assertEquals(calls["pr.converge-gate"], 1);
  await ready(engine, "K-A");
  assertEquals(completedAt(engine, "wait-assessment"), 1, "A releases the first assessment wait");
  assertEquals(calls["pr.converge-gate"], 2, "the gate re-ran and parked on B");
  await ready(engine, "K-A");
  assertEquals(completedAt(engine, "wait-assessment"), 1, "a late A publish must not release wait B");
  assertEquals(calls["pr.converge-gate"], 2, "still parked on B");
  await ready(engine, "K-B");
  assertEquals(completedAt(engine, "wait-assessment"), 2, "B's own key releases wait B");
  assertEquals(calls["pr.converge-gate"], 3);
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
});

test("engine #1593: an unarmed assessment wait (empty readinessWaitKey) correlates on the legacy prKey", async () => {
  const { engine, calls } = await assessmentLoop([""]);
  await ready(engine, "K-other");
  assertEquals(completedAt(engine, "wait-assessment"), 0, "a foreign key must not release an unarmed wait");
  await ready(engine, LOOP_PR);
  assertEquals(completedAt(engine, "wait-assessment"), 1, "prKey releases the unarmed wait");
  assertEquals(calls["pr.converge-gate"], 2);
});

test("#1593 review: a clean pass's closer-look clear commits only with a SUCCESSFUL finalisation", async () => {
  const { db, data, record } = sqliteData();
  db.prepare(`INSERT INTO pull_requests VALUES (?, 'waiting_review', 'run', '200', NULL, NULL)`).run(PR_KEY);
  // A sibling delivery of job 200 parked (stamp 200) first: the clean path's finalisation is rejected
  // and must leave the committed park record for replay.
  db.prepare(`INSERT INTO closer_look_rounds VALUES (?, 'awaiting', 'abc', '200', '{}', 'run', 'x')`).run(PR_KEY);
  assertEquals(await advanceGeneration(data, PR_KEY, "run", "200", true), false);
  assertEquals(record(), { phase: "awaiting", job_key: "200" });
  // A successful finalisation clears it in the same transaction.
  assertEquals(await advanceGeneration(data, PR_KEY, "run", "300", true), true);
  assertEquals(record(), undefined);
});

test("#1593 review: a new-head release demotion keeps the parking job's replay fields", async () => {
  const { demoteAssessmentWaitIn } = await import("./closerLook.ts");
  const { db, data } = sqliteData();
  db.prepare(`INSERT INTO closer_look_rounds VALUES (?, 'awaiting', 'abc', '400', '{"a":1}', 'run', 'x')`).run(PR_KEY);
  const { serialTx } = await import("./serialTx.ts");
  await serialTx(data.open(), (q) => demoteAssessmentWaitIn(q, PR_KEY, "400", { phase: "escalated", head: "abc", jobKey: "400", result: '{"a":1}', owner: "run" }));
  const r = db.prepare(`SELECT phase, job_key AS k, result, process_key AS o FROM closer_look_rounds`).get() as Row;
  assertEquals([r.phase, r.k, r.result, r.o], ["escalated", "400", '{"a":1}', "run"]);
});

test("#1593 review: the pending escalation record commits ATOMICALLY with the generation advance (rollback drops both; rejection writes nothing)", async () => {
  const { writeCloserLookIn } = await import("./closerLook.ts");
  const { db, data, record } = sqliteData();
  db.prepare(`INSERT INTO pull_requests VALUES (?, 'waiting_review', 'run', '100', NULL, NULL)`).run(PR_KEY);
  const esc = { phase: "escalated" as const, head: "abc", jobKey: "200", result: "{}" };
  // A failure inside the finalisation tx rolls back the generation too — never advanced-without-record.
  await assertRejects(() =>
    advanceGeneration(data, PR_KEY, "run", "200", false, async (q) => {
      await writeCloserLookIn(q, PR_KEY, esc);
      throw new Error("boom");
    }),
  );
  assertEquals((db.prepare(`SELECT last_progress_job_key AS k FROM pull_requests`).get() as Row).k, "100");
  assertEquals(record(), undefined);
  // Owner-fenced / generation-rejected finalisation writes no record.
  assertEquals(await advanceGeneration(data, PR_KEY, "other", "200", false, (q) => writeCloserLookIn(q, PR_KEY, esc)), false);
  assertEquals(record(), undefined);
  // A successful finalisation commits both together.
  assertEquals(await advanceGeneration(data, PR_KEY, "run", "200", false, (q) => writeCloserLookIn(q, PR_KEY, esc)), true);
  assertEquals(record(), { phase: "escalated", job_key: "200" });
});
