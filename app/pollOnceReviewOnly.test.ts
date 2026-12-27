// Regression for issue #1421: a quota-paced tick (`pollOnce(..., { github: false, reviews: true })`)
// runs ONLY the review sweep — a waiting PR with a landed, head-current review publishes readiness
// while every other GitHub stage stays skipped — and refreshes the waiter snapshots WITHOUT evicting
// unrelated cached snapshots (`retain: false`). With no waiter the sweep spends nothing.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { reviewCasOpen } from "../test/reviewCas.ts";
import { withTrackingViews } from "../test/trackingViews.ts";
import { prSnapshots } from "./github.ts";
import type { PrSnapshot } from "./prSnapshot.ts";
import { READINESS_READY_MESSAGE } from "./readiness.ts";
import { pollOnce } from "./service.ts";

const REPO = "owner/repo";
const NUMBER = 7;
const HEAD_REF = "feat/x";
const OTHER = 99;

function memTable(rows: any[], key: string) {
  return {
    get: (k: any) => Promise.resolve(rows.find((r) => r[key] === k) ?? null),
    all: () => Promise.resolve([...rows]),
    find: (q: any) => Promise.resolve(rows.filter((r) => Object.entries(q ?? {}).every(([f, v]) => r[f] === v))),
    findOne: (q: any) => Promise.resolve(rows.find((r) => Object.entries(q ?? {}).every(([f, v]) => r[f] === v)) ?? null),
    insert: (r: any) => {
      rows.push(r);
      return Promise.resolve(r);
    },
    update: (k: any, patch: any) => {
      const r = rows.find((x) => x[key] === k);
      if (r) Object.assign(r, patch);
      return Promise.resolve(r);
    },
    delete: () => Promise.resolve(),
  };
}

function unrelatedSnapshot(): PrSnapshot {
  const now = Date.now();
  return {
    repo: REPO, number: OTHER, fetchedAt: now, validatedAt: now, fingerprint: "", state: "OPEN", mergedAt: null, isDraft: false,
    headRefOid: "h", baseRefName: "main", mergeStateStatus: "BLOCKED", updatedAt: null, rollup: [], rollupComplete: true,
    mergeQueueProbed: false, mergeQueueEntry: null, unresolvedThreads: 0,
  } as PrSnapshot;
}

async function run(status: string) {
  const row: any = {
    pr_key: `${REPO}#${NUMBER}`, repo: REPO, number: NUMBER, status, last_review_id: 0,
    waiting_since: "2026-09-16T00:00:00Z", last_nudge_at: "2000-01-01T00:00:00Z", updated_at: "t0",
  };
  const stores: Record<string, { rows: unknown[]; key: string }> = { pull_requests: { rows: [row], key: "pr_key" } };
  const db = {
    all: (sql: string) => (sql.includes("status = 'waiting_review'") && row.status === "waiting_review" ? [{ pr_key: row.pr_key }] : []),
    get: () => undefined,
    run: () => undefined,
  };
  const cas = reviewCasOpen(stores.pull_requests.rows as never);
  const data = {
    table: withTrackingViews((name: string, key: string) => {
      stores[name] ??= { rows: [], key };
      return memTable(stores[name].rows, stores[name].key);
    }),
    open: () => ({ ...cas(), query: () => Promise.resolve([]) }),
    source: () => ({ db }),
  } as any;
  const published: string[] = [];
  const engine = {
    publishMessage: (m: { name: string }) => {
      published.push(m.name);
      return Promise.resolve();
    },
    searchProcessInstances: () => Promise.resolve([]),
  } as any;
  const urls: string[] = [];
  const prevFetch = globalThis.fetch;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  prSnapshots.put(unrelatedSnapshot());
  globalThis.fetch = ((url: string | URL | Request) => {
    const u = String(url);
    urls.push(u);
    const json = (b: unknown) => Promise.resolve(new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } }));
    if (u.includes(`/pulls/${NUMBER}/requested_reviewers`)) return json({ users: [] });
    if (u.includes(`/pulls/${NUMBER}/reviews`)) return json([{ id: 5, state: "COMMENTED", submitted_at: "2026-09-16T00:45:33Z", commit_id: "SHA" }]);
    if (u.includes(`/issues/${NUMBER}/comments`)) return json([]);
    if (u.includes(`/git/ref/heads/${HEAD_REF}`)) return json({ object: { sha: "SHA" } });
    if (u.endsWith(`/pulls/${NUMBER}`)) return json({ head: { ref: HEAD_REF, sha: "SHA", repo: { full_name: REPO } }, base: { ref: "main" } });
    throw new Error(`unexpected fetch: ${u}`);
  }) as typeof fetch;
  try {
    await pollOnce(data, engine, "test-token", undefined, { github: false, reviews: true });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
  return { row, published, urls };
}

test("#1421 pollOnce review-only tick: a head-current review publishes readiness, other GitHub stages stay skipped", async () => {
  const { row, published, urls } = await run("waiting_review");
  assertEquals(published, [READINESS_READY_MESSAGE]);
  assertEquals(row.status, "converging");
  assertEquals(row.last_review_id, 5);
  // Only the review stage's reads ran: no merge / promotion / missing-PR / issue reads.
  for (const u of urls) assert(/\/pulls\/7(\/reviews|\/requested_reviewers|$)|\/git\/ref\/heads\/|\/issues\/7\/comments/.test(u), `unexpected GitHub read ${u}`);
  // `retain: false`: the unrelated cached snapshot survives the waiter-only refresh.
  assert(prSnapshots.get(REPO, OTHER) !== null, "unrelated snapshot evicted by the review-only sweep");
});

test("#1421 pollOnce review-only tick with no waiter spends no GitHub quota and keeps snapshots", async () => {
  const { published, urls } = await run("converging");
  assertEquals(published, []);
  assertEquals(urls, []);
  assert(prSnapshots.get(REPO, OTHER) !== null, "unrelated snapshot evicted");
});
