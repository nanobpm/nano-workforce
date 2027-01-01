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

// ── Issue #2111: remaining scope covered by filed follow-ups ──────────────────────────────────────

/** A delivery whose PR body is `body`; `issues` maps `owner/repo#N` to its GitHub response (absent = 404). */
async function settleRemaining(body: string, issues: Record<string, unknown>, v: Record<string, unknown>, opts: { ledger?: string[]; reopened?: boolean } = {}) {
  const calls: string[] = [];
  const questions: string[] = [];
  const rest: Rest = async (method, path, b) => {
    const p = path.split("?")[0];
    calls.push(`${method} ${p}${b ? ` ${JSON.stringify(b)}` : ""}`);
    if (method !== "GET") return {};
    if (p === "repos/o/r/issues/7") return { state: "open" };
    if (p === "repos/o/r/issues/7/timeline") return opts.reopened ? [{ event: "reopened", created_at: "2026-02-01T00:00:00Z" }] : [];
    if (p === "repos/o/r/pulls/9") return { merged: true, state: "closed", merged_at: "2026-01-01T00:00:00Z", base: { repo: { full_name: "o/r" } }, body };
    const m = p.match(/^repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/);
    if (!m) return [];
    const key = `${m[1]}#${m[2]}`;
    if (!(key in issues)) throw new Error("gh: Not Found (HTTP 404)");
    return issues[key];
  };
  const out = await runDeliveredIssueSettle(
    { rest, recordQuestion: async (q) => void questions.push(q), stillOwns: async () => true, ledgerFollowUps: () => opts.ledger ?? [] },
    { ...base, issueDeliveryComplete: false, ...v },
  );
  return { out, calls, questions, closed: calls.some((c) => c.startsWith("PATCH repos/o/r/issues/7")), comment: calls.find((c) => c.startsWith("POST")) ?? "" };
}

test("#2111 every remaining item has a follow-up → closed as completed, comment lists item → follow-up, no escalation", async () => {
  const r = await settleRemaining(
    "Part of #7\n\nFollow-up: https://github.com/o/r/issues/20, for the archived copy.\nThe release is left to [the release issue](https://github.com/o/r/issues/21).",
    { "o/r#20": { state: "open" }, "o/r#21": { state: "closed", state_reason: "completed" }, "o/x#22": { state: "open" } },
    { issueRemainingItems: [{ item: "archived copy", followUp: "o/r#20" }, { item: "npm release", followUp: "https://github.com/o/r/issues/21" }, { item: "ledger only", followUp: "o/x#22" }] },
    { ledger: ["O/X#22"] },
  );
  assert.deepEqual(r.out, { issueSettled: true });
  assert.deepEqual(r.questions, []);
  assert.ok(r.calls.includes('PATCH repos/o/r/issues/7 {"state":"closed","state_reason":"completed"}'));
  for (const s of ["pull/9", "- archived copy → https://github.com/o/r/issues/20", "- npm release → https://github.com/o/r/issues/21", "- ledger only → https://github.com/o/x/issues/22", "nano-workforce:delivered-issue-close"]) assert.ok(r.comment.includes(s), s);
});

test("#2111 one item without a follow-up → one escalation naming only that item, issue untouched", async () => {
  const r = await settleRemaining("Part of #7. Follow-up: #20", { "o/r#20": { state: "open" } }, {
    issueRemainingItems: [{ item: "archived copy", followUp: "o/r#20" }, { item: "the docs page", followUp: null }],
  });
  assert.deepEqual(r.out, { issueSettled: false });
  assert.equal(r.questions.length, 1);
  assert.match(r.questions[0], /^Issue o\/r#7 is still open[\s\S]*- the docs page \(no follow-up issue\)$/);
  assert.doesNotMatch(r.questions[0], /archived copy/);
  assert.ok(!r.calls.some((c) => !c.startsWith("GET")));
});

test("#2111 a remainder that only predates the PR, with no follow-up → escalation naming it", async () => {
  const r = await settleRemaining("Part of #7. The snapshot gap predates this PR.", {}, { issueRemainingItems: [{ item: "snapshot-gap dates (predates the PR)", followUp: null }] });
  assert.equal(r.closed, false);
  assert.match(r.questions[0], /snapshot-gap dates \(predates the PR\)/);
});

test("#2111 a named follow-up that cannot carry the item never closes the issue", async () => {
  const cases: Array<[string, string, string, unknown, RegExp]> = [
    ["not planned", "Follow-up: #20", "o/r#20", { state: "closed", state_reason: "not_planned" }, /was closed as not planned/],
    ["a pull request", "Follow-up: #20", "o/r#20", { state: "open", pull_request: {} }, /is a pull request/],
    ["missing", "Follow-up: #20", "o/r#20", undefined, /could not be read/],
    ["never declared", "Part of #7", "o/r#20", { state: "open" }, /is not referenced by the delivered PRs/],
    ["the source itself", "Part of #7", "O/R#7", { state: "open" }, /no follow-up issue/],
  ];
  for (const [name, body, followUp, issue, why] of cases) {
    const r = await settleRemaining(body, issue === undefined ? {} : { "o/r#20": issue }, { issueRemainingItems: [{ item: "x", followUp }] });
    assert.equal(r.closed, false, name);
    assert.match(r.questions[0], why, name);
  }
});

test("#2111 incomplete with no remainder named, or a malformed remainder, escalates (even beside a complete verdict)", async () => {
  for (const v of [{ issueRemainingItems: [] }, { issueRemainingItems: null }, { issueDeliveryComplete: true, issueRemainingItems: "some text" }, { issueDeliveryComplete: true, issueRemainingItems: [{ followUp: "o/r#20" }] }]) {
    const r = await settleRemaining("Follow-up: #20", { "o/r#20": { state: "open" } }, v);
    assert.equal(r.closed, false, JSON.stringify(v));
    assert.equal(r.questions.length, 1, JSON.stringify(v));
  }
});

test("#2111 tracked remainder never closes over a later reopen or an operator's keep-open answer", async () => {
  const v = { issueRemainingItems: [{ item: "x", followUp: "o/r#20" }] };
  const issues = { "o/r#20": { state: "open" } };
  const reopened = await settleRemaining("Follow-up: #20", issues, v, { reopened: true });
  assert.equal(reopened.closed, false);
  assert.match(reopened.questions[0], /reopened after this delivery/);
  const kept = await settleRemaining("Follow-up: #20", issues, { ...v, issueOpenResolution: "remaining", issueOpenNote: " " });
  assert.equal(kept.closed, false);
  assert.equal(kept.questions.length, 1);
});

test("#2111 an unreadable follow-up read retries instead of escalating", async () => {
  await assert.rejects(settleRemaining("Follow-up: #20", { "o/r#20": null }, { issueRemainingItems: [{ item: "x", followUp: "o/r#20" }] }), (e: unknown) => isRetryableSettleError(e));
});

test("#2112 review: a missing or non-boolean completion verdict never closes the issue, even when every named item is tracked", async () => {
  for (const issueDeliveryComplete of [undefined, null, "false", "true", 0, {}]) {
    const r = await settleRemaining("Follow-up: #20", { "o/r#20": { state: "open" } }, { issueDeliveryComplete, issueRemainingItems: [{ item: "x", followUp: "o/r#20" }] });
    assert.deepEqual(r.out, { issueSettled: false }, String(issueDeliveryComplete));
    assert.equal(r.questions.length, 1, String(issueDeliveryComplete));
    assert.ok(!r.calls.some((c) => !c.startsWith("GET")), String(issueDeliveryComplete));
  }
});

test("#2112 review: the classifier's follow-up is validated as supplied, never trimmed into a valid URL first", async () => {
  const url = "https://github.com/o/r/issues/20";
  const settle = (followUp: string) => settleRemaining("Follow-up: #20", { "o/r#20": { state: "open" } }, { issueRemainingItems: [{ item: "x", followUp }] });
  for (const followUp of ["\u00a0", "\u3000", "\ufeff", "\u2028"].flatMap((sp) => [`${url}${sp}`, `${url}?q=1${sp}`, `${sp}${url}`]).concat(" ")) {
    const r = await settle(followUp);
    assert.equal(r.closed, false, JSON.stringify(followUp));
    assert.match(r.questions[0], /- x \(no follow-up issue\)$/, JSON.stringify(followUp));
  }
  for (const followUp of [` ${url}\n`, " o/r#20 "]) assert.equal((await settle(followUp)).closed, true, JSON.stringify(followUp));
});

test("#2112 review: an open issue named only by a link's label is not verified coverage", async () => {
  const issues = { "o/r#20": { state: "open" }, "other/release#22": { state: "open" } };
  for (const url of ["https://github.com/other/release/issues/22", "https://example.com/x"]) {
    const r = await settleRemaining(`Follow-up: [#20](${url})`, issues, { issueRemainingItems: [{ item: "x", followUp: "o/r#20" }] });
    assert.equal(r.closed, false, url);
    assert.match(r.questions[0], /o\/r#20 is not referenced by the delivered PRs/, url);
  }
  // Issue #2112 review: the same when a blank line splits the link, or a no-break space makes `href` another name.
  for (const body of [
    "<div>\n<a href=\"https://example.com\">\n\n#20\n\n</a>\n</div>",
    "<div>\n<a \u00a0href=\"https://github.com/o/r/issues/20\">docs</a>\n</div>",
  ]) {
    const r = await settleRemaining(body, issues, { issueRemainingItems: [{ item: "x", followUp: "o/r#20" }] });
    assert.equal(r.closed, false, body);
    assert.match(r.questions[0], /o\/r#20 is not referenced by the delivered PRs/, body);
  }
  const linked = await settleRemaining("Follow-up: [#20](https://github.com/other/release/issues/22)", issues, { issueRemainingItems: [{ item: "x", followUp: "other/release#22" }] });
  assert.equal(linked.closed, true);
});

test("#2112 review: a follow-up named only in an HTML strike-out is not verified coverage", async () => {
  const r = await settleRemaining("<del>Follow-up: #20</del>", { "o/r#20": { state: "open" } }, { issueRemainingItems: [{ item: "x", followUp: "o/r#20" }] });
  assert.equal(r.closed, false);
  assert.equal(r.questions.length, 1);
  assert.match(r.questions[0], /o\/r#20 is not referenced by the delivered PRs/);
});

test("#2112 review: a follow-up named only by a URL that runs on past a non-ASCII space is not verified coverage", async () => {
  const url = "https://github.com/o/r/issues/20";
  for (const link of [`${url}\u00a0/../21`, `${url}\u3000/../21`, `${url}\u00a0`, `[docs](${url}\u00a0)`, `<${url}\u00a0>`, `<a href="${url}\u00a0">docs</a>`, `<a href="${url}?q=1\u00a0">docs</a>`, `<a href="${url}/.. ">docs</a>`, "github.com/o/r/issues/20\u00a0/../21"]) {
    const r = await settleRemaining(`Follow-up: ${link}`, { "o/r#20": { state: "open" } }, { issueRemainingItems: [{ item: "x", followUp: "o/r#20" }] });
    assert.equal(r.closed, false, JSON.stringify(link));
    assert.match(r.questions[0], /o\/r#20 is not referenced by the delivered PRs/, JSON.stringify(link));
  }
});

test("#2112 review: an undecodable GitHub body on ANY settle call retries, never parks on a human", async () => {
  const answer = (method: string, p: string): unknown => {
    if (method !== "GET") return { id: 1 };
    if (p === "repos/o/r/pulls/9") return { merged: true, state: "closed", merged_at: "2026-01-01T00:00:00Z", body: "Follow-up: #20" };
    return /\/issues\/\d+$/.test(p) ? { state: "open" } : [];
  };
  for (const broken of ["GET repos/o/r/issues/7", "GET repos/o/r/pulls/9", "GET repos/o/r/issues/20", "GET repos/o/r/issues/7/timeline", "GET repos/o/r/issues/7/comments", "POST repos/o/r/issues/7/comments", "PATCH repos/o/r/issues/7"]) {
    const questions: string[] = [];
    let hit = false;
    const rest: Rest = async (method, path) => {
      const p = path.split("?")[0];
      if (`${method} ${p}` !== broken) return answer(method, p);
      hit = true;
      return JSON.parse('{"state":"op');
    };
    const err = await runDeliveredIssueSettle(
      { rest, recordQuestion: async (q) => void questions.push(q), stillOwns: async () => true },
      { ...base, issueDeliveryComplete: false, issueRemainingItems: [{ item: "x", followUp: "o/r#20" }] },
    ).then(() => null, (e: unknown) => e);
    assert.ok(hit, `${broken}: reached`);
    assert.equal(isRetryableSettleError(err), true, `${broken}: ${String(err)}`);
    assert.deepEqual(questions, [], broken);
  }
});
