// Issue #1407: `readiness-ready` correlates PER WAIT, not per PR.
//
// Every review / assessment wait of a PR used to subscribe on `prKey`, so a publish delayed past the
// wait it was meant for (buffered by the engine) could release a LATER wait on the same PR without a
// new review. The parking worker now arms a per-wait key, the subscription correlates on it, and
// every publisher correlates on the key it sampled with the wait — so a late publish addresses a wait
// that no longer exists. These tests lock each side of that contract.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import { reviewCasOpen } from "../test/reviewCas.ts";
import { applyWaitTransition } from "../test/waitTransition.ts";
import { withTrackingViews } from "../test/trackingViews.ts";
import { READINESS_READY_MESSAGE } from "./readiness.ts";
import { armReadinessWait, clearReadinessWait, readinessCorrelationKey, readinessWaitKeyFor, WAIT_KEY_HELD_SQL } from "./readinessWait.ts";
import { pollReviews, reconcileReviewTimeout } from "./service.ts";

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
  db.exec(readFileSync(new URL("../db/migrations/231_readiness_waits.sql", import.meta.url), "utf8"));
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
    const staged = applyWaitTransition(sql, p, (k) => prRows.find((r) => r.pr_key === k));
    if (staged) return Promise.resolve(staged);
    if (!sql.includes("readiness_waits")) return cas.exec(sql, p);
    // biome-ignore lint/suspicious/noExplicitAny: node:sqlite binding params.
    const r = db.prepare(sql).run(...(p as any[]));
    return Promise.resolve({ changed: Number(r.changes) });
  };
  const handle = { exec, tx: <T>(fn: (h: unknown) => Promise<T>) => fn(handle) };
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
  const { transitionWithReadinessWait } = await import("./readinessWait.ts");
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
  const { transitionWithReadinessWait } = await import("./readinessWait.ts");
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
  const { consumeReview } = await import("./service.ts");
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

test("#1593 review: an older same-owner delivery resuming after a newer park never overwrites the newer wait key", async () => {
  const { transitionWithReadinessWait } = await import("./readinessWait.ts");
  const rows: Row[] = [{ pr_key: PR_KEY, process_key: "run", status: "converging", last_progress_job_key: "J0" }];
  const { data } = memData(rows);
  // Job J1 started (observed stamp J0) then stalled in GitHub I/O. The process moved on: J2 observed J0
  // too, parked and stamped itself, arming K2.
  assert(await transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { observed: "J0", jobKey: "J2" } }, "K2", { status: "waiting_review", last_progress_job_key: "J2" }));
  const stale = await transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { observed: "J0", jobKey: "J1" } }, "K1", { status: "waiting_review", last_progress_job_key: "J1" });
  assertEquals(stale, false, "the older delivery's park is fenced out by the newer generation");
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K2");
  assertEquals(rows[0]!.last_progress_job_key, "J2");
  // A redelivery of J2 itself (it observes its own stamp) still re-arms its same key.
  assert(await transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { observed: "J2", jobKey: "J2" } }, "K2", { status: "waiting_review", last_progress_job_key: "J2" }));
});

test("#1593 review: a stale progress-check delivery never overwrites a newer ASSESSMENT park (shared generation)", async () => {
  const { transitionWithReadinessWait } = await import("./readinessWait.ts");
  const rows: Row[] = [{ pr_key: PR_KEY, process_key: "run", status: "converging", last_progress_job_key: "J0" }];
  const { data } = memData(rows);
  // Progress-check J1 observed J0 then stalled. The gate G2 (also observing J0) parks the assessment
  // wait, advancing the shared generation to G2 and arming K_G2.
  assert(await transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { observed: "J0", jobKey: "G2" } }, "K_G2", { status: "waiting_review", last_progress_job_key: "G2" }));
  const stale = await transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { observed: "J0", jobKey: "J1" } }, "K_J1", { status: "waiting_review", last_progress_job_key: "J1" });
  assertEquals(stale, false);
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K_G2");
});

test("#1593 review: a slow assessment delivery never overwrites a newer progress-check park after its redelivery advanced the process", async () => {
  const { transitionWithReadinessWait } = await import("./readinessWait.ts");
  const rows: Row[] = [{ pr_key: PR_KEY, process_key: "run", status: "converging", last_progress_job_key: "J0" }];
  const { data } = memData(rows);
  // Gate G1 delivery A observed J0 and stalled; its redelivery A' parked K_G1, the re-check timer
  // fired, and progress-check J2 (observing G1) parked K_J2.
  assert(await transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { observed: "J0", jobKey: "G1" } }, "K_G1", { status: "waiting_review", last_progress_job_key: "G1" }));
  assert(await transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { observed: "G1", jobKey: "J2" } }, "K_J2", { status: "waiting_review", last_progress_job_key: "J2" }));
  const stale = await transitionWithReadinessWait(data, PR_KEY, { owner: "run", stamp: { observed: "J0", jobKey: "G1" } }, "K_G1", { status: "waiting_review", last_progress_job_key: "G1" });
  assertEquals(stale, false, "delivery A is fenced out: the generation moved past both J0 and G1");
  assertEquals(await readinessCorrelationKey(data, PR_KEY), "K_J2");
});

test("#1593 review: the progress-check replay read waits for an in-flight park transaction (never sees an uncommitted stamp)", async () => {
  const { serialTx } = await import("./serialTx.ts");
  const { makeHandler } = await import("../workers/progress-check/worker.ts");
  const handler = makeHandler({
    readHead: async () => "sha-2",
    readAgentWork: async () => true,
    readRounds: async () => [],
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
