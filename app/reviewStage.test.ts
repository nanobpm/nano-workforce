// Tests for app/reviewStage.ts — split out of app/service.test.ts (issue #1473).

import { reviewCasOpen } from "../test/reviewCas.ts";
import { READINESS_READY_MESSAGE } from "./readiness.ts";
import { pollReviews } from "./reviewStage.ts";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { test } from "node:test";
import { memTable, reviewPagesFetch } from "../test/serviceHarness.ts";


test("pollReviews publishes readiness-ready for a fresh review on the final page (#793)", async () => {
  const oldReviews = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1,
    state: "COMMENTED",
    submitted_at: "2026-09-01T00:00:00Z",
    commit_id: "SHA_CURRENT",
  }));
  const pages = [
    oldReviews,
    [{ id: 101, state: "APPROVED", submitted_at: "2026-09-15T12:00:00Z", commit_id: "SHA_CURRENT" }],
  ];
  const requests: string[] = [];
  const pr = {
    pr_key: "owner/repo#42",
    repo: "owner/repo",
    number: 42,
    status: "waiting_review",
    waiting_since: "2026-09-10T00:00:00Z",
    last_review_id: 100,
  };
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [pr], key: "pr_key" },
  };
  const data = {
    table: (name: string, key: string) => memTable(stores[name]?.rows ?? [], key),
    open: reviewCasOpen(stores.pull_requests.rows),
  } as any as DataLayer;
  const messages: { name: string; correlationKey?: string; variables?: Record<string, unknown> }[] = [];
  const engine = {
    publishMessage: async (message: { name: string; correlationKey?: string; variables?: Record<string, unknown> }) => {
      messages.push(message);
    },
  } as any;

  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = reviewPagesFetch(pages, requests) as typeof fetch;
  try {
    await pollReviews(data, engine, "tok");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }

  assertEquals(requests.length, 2, "the poller must read the final reviews page");
  assertEquals(
    messages,
    [{
      name: READINESS_READY_MESSAGE,
      correlationKey: "owner/repo#42",
      variables: { ready: true, detail: "review 101 (APPROVED)" },
    }],
    "fresh review must release the review wait",
  );
  assertEquals(pr.last_review_id, 101);
  assertEquals(pr.status, "converging");
});
