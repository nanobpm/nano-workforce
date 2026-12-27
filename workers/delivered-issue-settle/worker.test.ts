import assert from "node:assert/strict";
import { test } from "node:test";
import type { Rest } from "../../app/deliveryPrecheck.ts";
import { isRetryableSettleError, runDeliveredIssueSettle } from "./worker.ts";

function fakeRest(): { rest: Rest; calls: string[] } {
  const calls: string[] = [];
  const rest: Rest = async (method, path, body) => {
    calls.push(`${method} ${path.split("?")[0]}${body ? ` ${JSON.stringify(body)}` : ""}`);
    if (method === "GET") return path === "repos/o/r/issues/7" ? { state: "open" } : [];
    return {};
  };
  return { rest, calls };
}

const base = { repo: "o/r", issueNumber: 7, deliveredPrs: "https://github.com/o/r/pull/9" };

test("settle: classifier judged complete → issue closed with a comment linking the PRs", async () => {
  const { rest, calls } = fakeRest();
  const questions: string[] = [];
  const out = await runDeliveredIssueSettle({ rest, recordQuestion: async (q) => void questions.push(q), stillOwns: async () => true }, { ...base, issueDeliveryComplete: true, issueDeliveryReason: "done" });
  assert.deepEqual(out, { issueSettled: true });
  assert.ok(calls.some((c) => c.startsWith("POST repos/o/r/issues/7/comments") && c.includes("pull/9")));
  assert.ok(calls.includes('PATCH repos/o/r/issues/7 {"state":"closed","state_reason":"completed"}'));
  assert.deepEqual(questions, []);
});

test("settle: not judged complete → one escalation question on the run, issue untouched", async () => {
  const { rest, calls } = fakeRest();
  const questions: string[] = [];
  const out = await runDeliveredIssueSettle({ rest, recordQuestion: async (q) => void questions.push(q), stillOwns: async () => true }, { ...base, issueDeliveryComplete: false });
  assert.deepEqual(out, { issueSettled: false });
  assert.deepEqual(calls, ["GET repos/o/r/issues/7"]);
  assert.deepEqual(questions, ["Issue o/r#7 is still open after its run delivered PRs https://github.com/o/r/pull/9; close it or name the remaining scope."]);
});

test("settle: operator names the remaining scope → noted on the issue, kept open", async () => {
  const { rest, calls } = fakeRest();
  const out = await runDeliveredIssueSettle({ rest, recordQuestion: async () => {}, stillOwns: async () => true }, { ...base, issueDeliveryComplete: false, issueOpenResolution: "remaining", issueOpenNote: "the docs page" });
  assert.deepEqual(out, { issueSettled: true });
  assert.ok(calls.some((c) => c.startsWith("POST") && c.includes("the docs page")));
  assert.ok(!calls.some((c) => c.startsWith("PATCH")));
});

test("settle: operator says close → closed even though the classifier said incomplete", async () => {
  const { rest, calls } = fakeRest();
  const out = await runDeliveredIssueSettle({ rest, recordQuestion: async () => {}, stillOwns: async () => true }, { ...base, issueDeliveryComplete: false, issueOpenResolution: "close" });
  assert.deepEqual(out, { issueSettled: true });
  assert.ok(calls.some((c) => c.startsWith("PATCH")));
});

test("settle: a superseded incarnation never auto-closes or escalates (the successor run owns the issue)", async () => {
  for (const v of [{ issueDeliveryComplete: true }, { issueDeliveryComplete: false }]) {
    const { rest, calls } = fakeRest();
    const questions: string[] = [];
    const out = await runDeliveredIssueSettle({ rest, recordQuestion: async (q) => void questions.push(q), stillOwns: async () => false }, { ...base, ...v });
    assert.deepEqual(out, { issueSettled: true });
    assert.deepEqual(calls, []);
    assert.deepEqual(questions, []);
  }
});

test("settle: an operator answer is honoured even after the incarnation was superseded", async () => {
  const { rest, calls } = fakeRest();
  await runDeliveredIssueSettle({ rest, recordQuestion: async () => {}, stillOwns: async () => false }, { ...base, issueOpenResolution: "close" });
  assert.ok(calls.some((c) => c.startsWith("PATCH")));
});

test("#1511 a lost GitHub transport during settlement (read, comment, close) is retryable, never parked on a human", async () => {
  const { DeliveredIssueUnreadableError } = await import("../../app/deliveredIssue.ts");
  // Each fixture answers every read validly (the issue is open, lists are arrays) up to the write under
  // test, so the run reaches — and stops at — that write's unreadable response.
  const ok = (method: string, path: string): unknown => (method === "GET" ? (path === "repos/o/r/issues/7" ? { state: "open" } : []) : { id: 1 });
  const variants: Array<[string, string, (method: string, path: string) => unknown]> = [
    ["comment read", "GET repos/o/r/issues/7/comments", (m, p) => (m === "GET" && p.startsWith("repos/o/r/issues/7/comments") ? null : ok(m, p))],
    ["comment post", "POST repos/o/r/issues/7/comments", (m, p) => (m === "POST" ? null : ok(m, p))],
    ["close", "PATCH repos/o/r/issues/7", (m, p) => (m === "PATCH" ? null : ok(m, p))],
  ];
  for (const [name, failingCall, answer] of variants) {
    const calls: string[] = [];
    const rest: Rest = async (method, path) => {
      calls.push(`${method} ${path.split("?")[0]}`);
      return answer(method, path.split("?")[0]);
    };
    const questions: string[] = [];
    const err = await runDeliveredIssueSettle({ rest, recordQuestion: async (q) => void questions.push(q), stillOwns: async () => true }, { repo: "o/r", issueNumber: 7, deliveredPrs: "https://github.com/o/r/pull/1", issueDeliveryComplete: true, issueDeliveryReason: "done" }).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(err instanceof DeliveredIssueUnreadableError, `${name}: expected an unreadable error, got ${String(err)}`);
    assert.equal(isRetryableSettleError(err), true, name);
    assert.deepEqual(questions, [], name);
    assert.equal(calls.at(-1), failingCall, `${name}: execution stops at the intended failing write (${calls.join(", ")})`);
  }
  assert.equal(isRetryableSettleError(new Error("403 forbidden")), false);
});

test("settle: the ownership check and the GitHub writes run INSIDE the feature launch lock", async () => {
  const { rest, calls } = fakeRest();
  const trace: string[] = [];
  let inside = false;
  const serialize = async <T>(fn: () => Promise<T>): Promise<T> => {
    inside = true;
    try {
      return await fn();
    } finally {
      inside = false;
    }
  };
  const out = await runDeliveredIssueSettle(
    {
      rest: async (m, p, b) => {
        trace.push(`${m}:${inside}`);
        return rest(m, p, b);
      },
      recordQuestion: async () => {},
      stillOwns: async () => {
        trace.push(`owns:${inside}`);
        return true;
      },
      serialize,
    },
    { ...base, issueDeliveryComplete: true },
  );
  assert.deepEqual(out, { issueSettled: true });
  assert.ok(calls.length > 0);
  assert.ok(trace.every((t) => t.endsWith(":true")), trace.join(","));
});

test("#1511 a permanent settle failure records the fallback question INSIDE the launch lock", async () => {
  let inside = false;
  const trace: string[] = [];
  const serialize = async <T>(fn: () => Promise<T>): Promise<T> => {
    inside = true;
    try {
      return await fn();
    } finally {
      inside = false;
    }
  };
  const forbidden: Rest = async (method, path) => {
    if (method === "GET") return path === "repos/o/r/issues/7" ? { state: "open" } : [];
    throw new Error("403 forbidden");
  };
  const out = await runDeliveredIssueSettle(
    { rest: forbidden, recordQuestion: async () => void trace.push(`question:${inside}`), stillOwns: async () => true, serialize },
    { ...base, issueDeliveryComplete: true, issueDeliveryReason: "done" },
  );
  assert.deepEqual(out, { issueSettled: false });
  assert.deepEqual(trace, ["question:true"]);
});

test("#1511 the classifier's friction result reaches the settle worker, which captures it", async () => {
  const { readFile } = await import("node:fs/promises");
  const bpmn = await readFile(new URL("../../resources/processes/issue-delivery-settle.bpmn", import.meta.url), "utf8");
  const classify = bpmn.slice(bpmn.indexOf('id="classify-issue-delivery"'), bpmn.indexOf("</bpmn:serviceTask>", bpmn.indexOf('id="classify-issue-delivery"')));
  assert.match(classify, /<zeebe:output source="=if \(is defined\(friction\)\) then friction else null" target="friction" \/>/);
  const worker = await readFile(new URL("./worker.ts", import.meta.url), "utf8");
  assert.match(worker, /await captureFrictionFromJob\(app\.data, job\)/);
});

test("settle: an ownership-read failure propagates (retry) — never a human task", async () => {
  const questions: string[] = [];
  const rest: Rest = async () => ({});
  const base = { repo: "o/r", issueNumber: 5, deliveredPrs: "https://github.com/o/r/pull/9" };
  for (const v of [{ issueDeliveryComplete: true }, { issueDeliveryComplete: false }]) {
    await assert.rejects(
      runDeliveredIssueSettle({ rest, recordQuestion: async (q) => void questions.push(q), stillOwns: async () => { throw new Error("database is locked"); } }, { ...base, ...v }),
      /database is locked/,
    );
  }
  assert.deepEqual(questions, []);
});

test("#1527 review: an issue closed while classification/an operator answer was pending is never escalated or noted", async () => {
  for (const v of [{ issueDeliveryComplete: false }, { issueOpenResolution: "remaining", issueOpenNote: "the docs page" }]) {
    const calls: string[] = [];
    const rest: Rest = async (method, path) => {
      calls.push(`${method} ${path.split("?")[0]}`);
      return method === "GET" && path === "repos/o/r/issues/7" ? { state: "closed" } : [];
    };
    const questions: string[] = [];
    const deferredKeys: unknown[] = [];
    const deferredDb = { run: (_sql: string, params: unknown[] = []) => deferredKeys.push(params[1]), all: <T>(): T[] => [] };
    const out = await runDeliveredIssueSettle({ rest, deferredDb, recordQuestion: async (q) => void questions.push(q), stillOwns: async () => true }, { ...base, ...v });
    assert.deepEqual(out, { issueSettled: true }, JSON.stringify(v));
    assert.deepEqual(questions, [], JSON.stringify(v));
    assert.ok(!calls.some((c) => !c.startsWith("GET")), JSON.stringify(v));
    // Issue #2028: observed closed → its Deferred row is marked closed.
    assert.deepEqual(deferredKeys, ["o/r#7"], JSON.stringify(v));
  }
});

test("#1527 review: an unreadable issue re-read before escalating retries instead of escalating", async () => {
  const questions: string[] = [];
  const err = await runDeliveredIssueSettle({ rest: async () => null, recordQuestion: async (q) => void questions.push(q), stillOwns: async () => true }, { ...base, issueDeliveryComplete: false }).then(
    () => null,
    (e: unknown) => e,
  );
  assert.equal(isRetryableSettleError(err), true);
  assert.deepEqual(questions, []);
});

test("#1527 review: a classifier close over evidence predating the issue's latest reopen asks the operator instead", async () => {
  const mk = (mergedAt: string) => {
    const calls: string[] = [];
    const rest: Rest = async (method, path, body) => {
      calls.push(`${method} ${path.split("?")[0]}${body ? ` ${JSON.stringify(body)}` : ""}`);
      if (method !== "GET") return {};
      const p = path.split("?")[0];
      if (p === "repos/o/r/issues/7") return { state: "open" };
      if (p === "repos/o/r/issues/7/timeline") return [{ event: "reopened", created_at: "2026-02-01T00:00:00Z" }];
      if (p === "repos/o/r/pulls/9") return { merged: true, state: "closed", merged_at: mergedAt, base: { repo: { full_name: "o/r" } } };
      return [];
    };
    return { rest, calls };
  };
  // Stale: merged before the reopen → no close, one operator question.
  const stale = mk("2026-01-01T00:00:00Z");
  const questions: string[] = [];
  const out = await runDeliveredIssueSettle({ rest: stale.rest, recordQuestion: async (q) => void questions.push(q), stillOwns: async () => true }, { ...base, issueDeliveryComplete: true, issueDeliveryReason: "done" });
  assert.deepEqual(out, { issueSettled: false });
  assert.equal(questions.length, 1);
  assert.match(questions[0], /reopened after this delivery/);
  assert.ok(!stale.calls.some((c) => c.startsWith("PATCH") || c.startsWith("POST")));
  // Fresh: merged after the reopen → closes.
  const fresh = mk("2026-03-01T00:00:00Z");
  assert.deepEqual(await runDeliveredIssueSettle({ rest: fresh.rest, recordQuestion: async () => {}, stillOwns: async () => true }, { ...base, issueDeliveryComplete: true }), { issueSettled: true });
  assert.ok(fresh.calls.some((c) => c.startsWith("PATCH repos/o/r/issues/7")));
  // An operator's close stays authoritative even over stale evidence.
  const op = mk("2026-01-01T00:00:00Z");
  assert.deepEqual(await runDeliveredIssueSettle({ rest: op.rest, recordQuestion: async () => {}, stillOwns: async () => true }, { ...base, issueOpenResolution: "close" }), { issueSettled: true });
  assert.ok(op.calls.some((c) => c.startsWith("PATCH repos/o/r/issues/7")));
  assert.ok(!op.calls.some((c) => c.includes("timeline")));
});
