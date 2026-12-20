// Issue #1711 (PR #1770 review): a CLOSED PR whose row still carries nwf's own close evidence (in either
// recovery slot) must never have its review wait / incident retired — the close may be nwf's close+reopen
// nudge, and cancelling the run would discard the evidence and abandon finished work.
import { test } from "node:test";
import { strictEqual as assertEquals } from "node:assert";
import { retireTerminalReviewWait } from "./reviewStage.ts";

async function run(row: Record<string, unknown>, failGet = false): Promise<{ out: boolean | null; cancels: number }> {
  const oldTransport = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const oldFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = (async (input: string | URL | Request) =>
    /\/pulls\/\d+$/.test(String(input)) ? new Response(JSON.stringify({ merged: false, state: "closed" })) : new Response("nf", { status: 404 })) as typeof fetch;
  let cancels = 0;
  const data = {
    table: () => ({ get: async () => { if (failGet) throw new Error("db"); return row; }, update: async () => row, find: async () => [row] }),
    open: () => ({ exec: async () => ({ changed: 0 }), query: async () => [] }),
  };
  const engine = new Proxy({}, { get: () => async () => { cancels++; return []; } });
  try {
    const out = await retireTerminalReviewWait(data as never, engine as never, row as never, "t");
    return { out, cancels };
  } finally {
    if (oldTransport == null) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = oldTransport;
    globalThis.fetch = oldFetch;
  }
}

for (const [slot, row] of [
  ["side", { fresh_head_run_head: "toggle-pending:h2@3", close_recovery_marker: "reopen-closed:h1" }],
  ["primary", { fresh_head_run_head: "reopen-closed:h1", close_recovery_marker: null }],
] as const) {
  test(`retireTerminalReviewWait: CLOSED with ${slot}-slot nwf close evidence is not retired (PR #1770 review)`, async () => {
    const { out, cancels } = await run({ pr_key: "o/r#1", repo: "o/r", number: 1, status: "waiting_review", process_key: "c2", ...row });
    assertEquals(out, false);
    assertEquals(cancels, 0);
  });
}

test("retireTerminalReviewWait: a failed fresh evidence read retries instead of abandoning on the snapshot (PR #1770 review)", async () => {
  const { out, cancels } = await run({ pr_key: "o/r#1", repo: "o/r", number: 1, status: "waiting_review", process_key: "c2", fresh_head_run_head: null, close_recovery_marker: null }, true);
  assertEquals(out, null);
  assertEquals(cancels, 0);
});
