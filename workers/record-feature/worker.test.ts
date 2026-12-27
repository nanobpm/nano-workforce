// Unit coverage for pr.record-feature's "PR opened" issue link (issue #907).
//
// record-feature is the ONE point every PR-delivering path of a single-issue feature run passes
// through — the agent's own `opened`, a retry's `opened`, and the reconcile step's ADOPTED `opened`
// all land here — so it is the canonical host-side writer of the idempotent
// `🤖 Pull request opened: #n` comment on the claimed issue. The decision itself lives in
// app/issuePrLink.ts (exhaustively covered in app/issuePrLink.test.ts); these tests pin the
// WIRING: the worker records the owed link + attempts it only for a claimed (single-issue) run
// that delivered a keyed PR, the comment targets the CLAIMED issue (the run row's repo +
// issue_number, not the PR's repository), and a failed comment never fails the job.
import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "#test-assert";
import { noopLog } from "../../test/log.ts";
import { KEYLESS_OPENED_SUMMARY } from "../../app/plan.ts";
import handler from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: tiny in-memory app double, mirrors record-feature-implementing.worker.test
function fakeApp(rows: Record<string, unknown>[]): { app: any; linkWrites: string[]; deferredWrites: Array<{ sql: string; params: unknown[] }> } {
  const stores: Record<string, Record<string, unknown>[]> = { feature_runs: rows };
  const linkWrites: string[] = [];
  const deferredWrites: Array<{ sql: string; params: unknown[] }> = [];
  return {
    app: {
      stores,
      // Engine liveness double (#846 review): every instance ACTIVE unless a test overrides it.
      engine: { searchProcessInstances: async (q: { processInstanceKeys: string[] }) => q.processInstanceKeys.map((k) => ({ processInstanceKey: k, state: "ACTIVE" })) },
      data: {
        table(name: string, key: string) {
          const store = (stores[name] ??= []);
          return {
            // biome-ignore lint/suspicious/noExplicitAny: test double
            get: (k: any) => Promise.resolve(store.find((r) => r[key] === k)),
            // biome-ignore lint/suspicious/noExplicitAny: test double
            findOne: (q: any) => Promise.resolve(store.find((r) => Object.entries(q).every(([f, v]) => r[f] === v))),
            // biome-ignore lint/suspicious/noExplicitAny: test double
            find: (q: any) => Promise.resolve(store.filter((r) => Object.entries(q).every(([f, v]) => r[f] === v))),
            // biome-ignore lint/suspicious/noExplicitAny: test double
            insert: (row: any) => {
              store.push({ id: store.length + 1, ...row });
              return Promise.resolve(row);
            },
            // biome-ignore lint/suspicious/noExplicitAny: test double
            update: (k: any, patch: any) => {
              const row = store.find((r) => r[key] === k);
              if (row) Object.assign(row, patch);
              return Promise.resolve(row);
            },
          };
        },
        // Issue #2028: the Deferred read model a verified close marks closed.
        source() {
          return { db: { run: (sql: string, params: unknown[] = []) => deferredWrites.push({ sql, params }), all: () => [{ r: 0 }] } };
        },
        open() {
          return {
            exec(sql: string, params: unknown[]) {
              linkWrites.push(sql);
              // Mirror the issue-link state machine's SQL on the in-memory row so the link record
              // is observable: the owed write, the lease CAS, and the confirm.
              const row = stores.feature_runs[0];
              if (!row) return { changed: 0 };
              if (/SET "pr_link_want_pr_key" = \?/.test(sql)) {
                row.pr_link_want_pr_key = String(params[0]);
                return { changed: 1 };
              }
              if (/SET "pr_link_lease_at" = \?/.test(sql)) {
                row.pr_link_lease_at = String(params[0]);
                return { changed: 1 };
              }
              if (/SET "pr_linked_pr_key" = \?, "pr_link_lease_at" = NULL/.test(sql)) {
                row.pr_linked_pr_key = String(params[0]);
                row.pr_link_lease_at = null;
                return { changed: 1 };
              }
              return { changed: 0 };
            },
          };
        },
      },
      log: noopLog(),
    },
    linkWrites,
    deferredWrites,
  };
}

/** Hermetic GitHub stub (token transport + fetch double) capturing posted comment bodies and the
 *  path of every call (so a test can pin WHICH repo/issue a comment or title read targeted). */
function stubGithubComments(existing: { body: string }[] = [], opts: { failPost?: boolean } = {}) {
  const prevTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevToken = process.env.GITHUB_TOKEN;
  const prevFetch = globalThis.fetch;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  process.env.GITHUB_TOKEN = "t";
  const posted: string[] = [];
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const u = new URL(String(url));
    calls.push(`${method} ${u.pathname}`);
    if (method === "GET" && /\/issues\/\d+\/comments$/.test(u.pathname)) {
      return new Response(JSON.stringify(existing), { status: 200 });
    }
    if (method === "GET" && /\/issues\/\d+$/.test(u.pathname)) {
      return new Response(JSON.stringify({ title: "the issue" }), { status: 200 });
    }
    if (method === "GET" && /\/pulls\/\d+$/.test(u.pathname)) {
      return new Response(JSON.stringify({ title: "the PR" }), { status: 200 });
    }
    if (method === "POST" && /\/issues\/\d+\/comments$/.test(u.pathname)) {
      if (opts.failPost) return new Response("boom", { status: 500 });
      // biome-ignore lint/plugin: runtime contract boundary for parsed JSON in a test double
      posted.push(String((JSON.parse(String(init?.body ?? "{}")) as { body?: string }).body ?? ""));
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
  return {
    posted,
    calls,
    restore: () => {
      globalThis.fetch = prevFetch;
      if (prevTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
      else process.env.NANO_PR_GITHUB_TRANSPORT = prevTransport;
      if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevToken;
    },
  };
}

const ROW = { feature_key: "owner/repo#7", repo: "owner/repo", issue_number: 7, status: "running" };

test("an opened run on a claimed issue posts the PR-opened comment and records the link", async () => {
  const gh = stubGithubComments();
  const rows = [{ ...ROW }];
  const { app } = fakeApp(rows);
  try {
    const out = await handler(
      { jobKey: "j1", variables: { featureKey: "owner/repo#7", status: "opened", pr: "owner/repo#101", claimIssue: true } } as never,
      app,
    );
    assertEquals(out.featureStatus, "opened");
    assertEquals(out.prKey, "owner/repo#101");
    assertEquals(gh.posted.length, 1, "the claimed issue got the PR-opened comment");
    assert(gh.posted[0].includes("Pull request opened: #101"), "the comment names the PR");
    assert(
      gh.posted[0].includes("<!-- nwf:pr-linked:#101 https://github.com/owner/repo/pull/101 -->"),
      "the comment carries the URL-keyed dedupe marker",
    );
    assertEquals(rows[0].pr_link_want_pr_key, "owner/repo#101", "the owed link was recorded");
    assertEquals(rows[0].pr_linked_pr_key, "owner/repo#101", "the durable link was confirmed");
  } finally {
    gh.restore();
  }
});

test("an ADOPTED opened (reconcile path) posts the comment too — the worker cannot tell the difference", async () => {
  const gh = stubGithubComments();
  const rows = [{ ...ROW }];
  const { app } = fakeApp(rows);
  try {
    // The reconcile step re-emitted status=opened + pr for a PR the harness never reported; the
    // record worker treats it exactly like an agent-reported opened.
    await handler(
      { jobKey: "j2", variables: { featureKey: "owner/repo#7", status: "opened", pr: "owner/repo#801", claimIssue: true } } as never,
      app,
    );
    assertEquals(gh.posted.length, 1, "the adopted PR was announced on the issue");
    assert(gh.posted[0].includes("#801"), "the comment names the adopted PR");
  } finally {
    gh.restore();
  }
});

test("a CROSS-REPO PR comments on the CLAIMED issue (the run row's repo + issue_number), not the PR's repo", async () => {
  // Regression for the review finding: the old worker derived the comment target from the PR's
  // repository + the issue NUMBER, so a run for owner/issues#7 delivering owner/code#101 commented
  // on owner/code#7 (or 404'd). The target must come from the run row; the PR repo is used only
  // for the title lookup.
  const gh = stubGithubComments();
  const rows = [{ feature_key: "owner/issues#7", repo: "owner/issues", issue_number: 7, status: "running" }];
  const { app } = fakeApp(rows);
  try {
    const out = await handler(
      { jobKey: "j2x", variables: { featureKey: "owner/issues#7", status: "opened", pr: "owner/code#101", claimIssue: true } } as never,
      app,
    );
    assertEquals(out.prKey, "owner/code#101");
    assertEquals(gh.posted.length, 1, "the claimed issue got the PR-opened comment");
    assert(
      gh.calls.some((c) => c === "POST /repos/owner/issues/issues/7/comments"),
      `the comment landed on the claimed issue owner/issues#7 (calls: ${gh.calls.join(", ")})`,
    );
    assert(
      gh.calls.some((c) => c === "GET /repos/owner/code/pulls/101"),
      "the PR title was read from the PR's OWN repository",
    );
    assert(
      !gh.calls.some((c) => c.includes("/repos/owner/code/issues/")),
      "the PR repository's issues were never targeted",
    );
    assert(gh.posted[0].includes("https://github.com/owner/code/pull/101"), "the comment links the cross-repo PR");
  } finally {
    gh.restore();
  }
});

test("a repeated record pass for the SAME PR posts nothing more (idempotent)", async () => {
  const gh = stubGithubComments();
  const rows = [{ ...ROW, pr_link_want_pr_key: "owner/repo#101", pr_linked_pr_key: "owner/repo#101" }];
  const { app, linkWrites } = fakeApp(rows);
  try {
    await handler(
      { jobKey: "j3", variables: { featureKey: "owner/repo#7", status: "opened", pr: "owner/repo#101", claimIssue: true } } as never,
      app,
    );
    assertEquals(gh.posted.length, 0, "no duplicate comment");
    assert(
      !linkWrites.some((sql) => /SET "pr_link_lease_at"/.test(sql)),
      "the confirmed link short-circuited before the lease CAS (and before any GitHub read)",
    );
  } finally {
    gh.restore();
  }
});

test("an epic slice (claimIssue unset) posts NOTHING on its parent epic", async () => {
  const gh = stubGithubComments();
  const rows = [{ ...ROW }];
  const { app, linkWrites } = fakeApp(rows);
  try {
    await handler(
      { jobKey: "j4", variables: { featureKey: "owner/repo#7", status: "opened", pr: "owner/repo#101" } } as never,
      app,
    );
    assertEquals(gh.posted.length, 0, "no comment was posted");
    assertEquals(linkWrites.length, 0, "no link state was written");
  } finally {
    gh.restore();
  }
});

test("a blocked run posts nothing", async () => {
  const gh = stubGithubComments();
  const rows = [{ ...ROW }];
  const { app } = fakeApp(rows);
  try {
    const out = await handler(
      { jobKey: "j5", variables: { featureKey: "owner/repo#7", status: "blocked", claimIssue: true } } as never,
      app,
    );
    assertEquals(out.featureStatus, "blocked");
    assertEquals(gh.posted.length, 0);
  } finally {
    gh.restore();
  }
});

test("a failed comment POST never fails the job — the run still records opened", async () => {
  const gh = stubGithubComments([], { failPost: true });
  const rows = [{ ...ROW }];
  const { app } = fakeApp(rows);
  try {
    const out = await handler(
      { jobKey: "j6", variables: { featureKey: "owner/repo#7", status: "opened", pr: "owner/repo#101", claimIssue: true } } as never,
      app,
    );
    assertEquals(out.featureStatus, "opened", "the job completed normally");
    assertEquals(rows[0].status, "opened", "the run row was still recorded");
    assertEquals(rows[0].pr_key, "owner/repo#101");
  } finally {
    gh.restore();
  }
});

// Issue #1011 review: an unreconciled keyless `opened` reaches record-feature as a provenance-stamped
// `blocked` ONLY via Abandon / escalation-SLA auto-abandon. Blocked-delivery recovery must NOT adopt an
// existing PR (or create a draft from a pushed branch) over that decision.
// The recovery is skipped BEFORE any GitHub read, so neither the adopt-existing-PR nor the
// create-draft-from-pushed-branch arm can run — asserted by zero pulls/branches/compare traffic.
{
  test("an abandoned keyless opened stays blocked and never recovers (no adopt, no draft create)", async () => {
    const gh = stubGithubComments();
    const rows = [{ ...ROW }];
    const { app } = fakeApp(rows);
    try {
      const out = await handler(
        {
          jobKey: "j9",
          variables: {
            featureKey: "owner/repo#7",
            status: "blocked",
            summary: `${KEYLESS_OPENED_SUMMARY} — did it`,
            task: { id: "t1" },
            baseBranch: "main",
            claimIssue: true,
            "io.nanobpm.agentResult": { headSha: "abc", branch: "feat/t1" },
          },
        } as never,
        app,
      );
      assertEquals(out.featureStatus, "blocked");
      assertEquals(out.prKey, null);
      // No GitHub reconcile traffic at all (no branch/compare/pulls read, no PR create).
      assertEquals(gh.calls.filter((c) => /\/(pulls|branches|compare|git)\b/.test(c)).length, 0);
    } finally {
      gh.restore();
    }
  });
}

// Issue #1081 review: a blocked-WITH-question result now escalates; when that escalation is abandoned
// (operator Abandon or escalation-SLA auto-abandon — both set resolution "abandon"), the cell ends with
// status "blocked" and pushed commits may exist. Recovery must NOT adopt/create a PR over the decision.
for (const via of ["operator abandon", "escalation SLA auto-abandon"]) {
  test(`an abandoned blocked-with-question escalation stays blocked and never recovers (${via})`, async () => {
    const gh = stubGithubComments();
    const { app } = fakeApp([{ ...ROW }]);
    try {
      const out = await handler(
        {
          jobKey: "ja",
          variables: {
            featureKey: "owner/repo#7",
            status: "blocked",
            question: "A or B?",
            cellResolution: "abandon",
            task: { id: "t1" },
            baseBranch: "main",
            "io.nanobpm.agentResult": { headSha: "abc", branch: "feat/t1" },
          },
        } as never,
        app,
      );
      assertEquals(out.featureStatus, "blocked");
      assertEquals(out.prKey, null);
      assertEquals(gh.calls.filter((c) => /\/(pulls|branches|compare|git)\b/.test(c)).length, 0);
    } finally {
      gh.restore();
    }
  });
}

// Issue #1081: a blocked run's reported question/summary must reach the `feature-blocked` inbox task —
// record-feature appends it (never blank) as the newest `feature_escalations` row the projection reads.
for (const [name, vars, expected] of [
  ["the question wins", { summary: "needs scope call", question: "A or B?" }, "A or B?"],
  ["the summary is the fallback", { summary: "needs scope call" }, "needs scope call"],
] as const) {
  test(`a blocked run persists its reason for the feature-blocked task: ${name}`, async () => {
    const gh = stubGithubComments();
    const { app } = fakeApp([{ ...ROW }]);
    try {
      await handler({ jobKey: "jb", variables: { featureKey: "owner/repo#7", status: "blocked", ...vars } } as never, app);
      const rows = app.stores.feature_escalations as Record<string, unknown>[];
      assertEquals(rows.length, 1);
      assertEquals(rows[0].question, expected);
      assertEquals(rows[0].feature_key, "owner/repo#7");
    } finally {
      gh.restore();
    }
  });
}

test("a blocked run with no reason still persists a non-blank question", async () => {
  const gh = stubGithubComments();
  const { app } = fakeApp([{ ...ROW }]);
  try {
    await handler({ jobKey: "jc", variables: { featureKey: "owner/repo#7", status: "blocked" } } as never, app);
    const rows = app.stores.feature_escalations as Record<string, unknown>[];
    assert(String(rows[0].question).trim().length > 0, "never blank");
  } finally {
    gh.restore();
  }
});

// Issue #1243: a SPLIT run reports `skipped` while its issue stays open — it must not end Done
// unowned. The guard reroutes it to the `feature-blocked` operator task (an escalation).
function stubIssueState(state: string | null) {
  const prevTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevToken = process.env.GITHUB_TOKEN;
  const prevFetch = globalThis.fetch;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  process.env.GITHUB_TOKEN = "t";
  globalThis.fetch = (async (url: string | URL | Request) => {
    const u = new URL(String(url));
    if (state !== null && /\/issues\/\d+$/.test(u.pathname)) return new Response(JSON.stringify({ state }), { status: 200 });
    return new Response("boom", { status: 500 });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = prevFetch;
    if (prevTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevTransport;
    if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevToken;
  };
}

for (const [state, label] of [["open", "open"], [null, "unreadable"]] as const) {
  test(`#1243: a "Part of" split reporting skipped on a ${label} issue escalates instead of ending Done`, async () => {
    const restore = stubIssueState(state);
    const rows = [{ ...ROW }];
    const { app } = fakeApp(rows);
    try {
      const out = await handler(
        {
          jobKey: "j-split",
          variables: {
            featureKey: "owner/repo#7",
            status: "skipped",
            summary: "Landed the kernel (Part of #7); filed #8 which closes #7",
            claimIssue: true,
          },
        } as never,
        app,
      );
      assertEquals(out.featureStatus, "blocked", "routes to the feature-blocked operator task");
      assertEquals(rows[0].status, "awaiting_operator", "the run stays live (non-terminal) for the operator");
      const esc = app.stores.feature_escalations as { question: string }[];
      assertEquals(esc.length, 1);
      assert(esc[0].question.includes("owner/repo#7"), "the question names the unowned issue");
      assert(esc[0].question.includes("follow-up"), "the question explains the split remedy");
    } finally {
      restore();
    }
  });
}

test("#1243: a skipped run whose issue is CLOSED stays skipped (scope delivered)", async () => {
  const restore = stubIssueState("closed");
  const rows = [{ ...ROW }];
  const { app, deferredWrites } = fakeApp(rows);
  try {
    const out = await handler(
      { jobKey: "j-closed", variables: { featureKey: "owner/repo#7", status: "skipped", claimIssue: true } } as never,
      app,
    );
    assertEquals(out.featureStatus, "skipped");
    assertEquals(rows[0].status, "skipped");
    // Issue #2028: observed closed → its Deferred row is marked closed, only as of the revision before the read.
    assertEquals(deferredWrites.map((w) => w.params.slice(1)), [["owner/repo#7", 0]]);
  } finally {
    restore();
  }
});

// Issue #1254: an agent that reports `skipped` because the scope is ALREADY delivered and links the
// merged PR gets its claim verified; a verified claim closes the issue with evidence (no escalation).
function stubDeliveredClaim(pr: { merged_at: string | null; body: string }) {
  const prevTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevToken = process.env.GITHUB_TOKEN;
  const prevFetch = globalThis.fetch;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  process.env.GITHUB_TOKEN = "t";
  const calls: string[] = [];
  const posted: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const u = new URL(String(url));
    calls.push(`${method} ${u.pathname}`);
    if (method === "GET" && /\/issues\/7$/.test(u.pathname)) return new Response(JSON.stringify({ state: "open" }), { status: 200 });
    if (method === "GET" && /\/issues\/7\/timeline$/.test(u.pathname)) return new Response("[]", { status: 200 });
    if (method === "GET" && /\/pulls\/3027$/.test(u.pathname)) {
      return new Response(JSON.stringify({
          ...pr,
          merged: pr.merged_at !== null,
          state: "closed",
          base: { ref: "main", repo: { full_name: "owner/repo" } },
          title: "feat: x",
          html_url: "https://github.com/owner/repo/pull/3027",
        }), { status: 200 });
    }
    if (method === "POST" && /\/issues\/7\/comments$/.test(u.pathname)) {
      posted.push(String(JSON.parse(String(init?.body ?? "{}")).body ?? ""));
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    }
    if (method === "PATCH" && /\/issues\/7$/.test(u.pathname)) return new Response(JSON.stringify({ state: "closed" }), { status: 200 });
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
  return {
    calls,
    posted,
    restore: () => {
      globalThis.fetch = prevFetch;
      if (prevTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
      else process.env.NANO_PR_GITHUB_TRANSPORT = prevTransport;
      if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevToken;
    },
  };
}

const deliveredJob = {
  jobKey: "j-delivered",
  variables: {
    featureKey: "owner/repo#7",
    status: "skipped",
    summary: "Scope already delivered by https://github.com/owner/repo/pull/3027 (merged).",
    claimIssue: true,
  },
};

test("#1254: a VERIFIED already-delivered skip closes the issue with evidence instead of escalating", async () => {
  const gh = stubDeliveredClaim({ merged_at: "2026-12-01T00:00:00Z", body: "Closes #7" });
  const rows = [{ ...ROW }];
  const { app, deferredWrites } = fakeApp(rows);
  try {
    const out = await handler(deliveredJob as never, app);
    assertEquals(out.featureStatus, "skipped");
    assertEquals(rows[0].status, "skipped");
    assertEquals(rows[0].delivery_label, "already delivered");
    // Issue #2028: nwf closed the issue, so its Deferred row is marked closed (no extra GitHub call).
    assertEquals(deferredWrites.map((w) => w.params[1]), ["owner/repo#7"]);
    assertEquals(app.stores.feature_escalations, undefined, "no escalation recorded");
    assertEquals(gh.posted.length, 1);
    assert(gh.posted[0].includes("https://github.com/owner/repo/pull/3027"), "the comment links the evidence");
    assert(gh.calls.includes("PATCH /repos/owner/repo/issues/7"), "the issue is closed");
  } finally {
    gh.restore();
  }
});

test("#1254: an UNVERIFIABLE already-delivered claim (PR not merged) still escalates", async () => {
  const gh = stubDeliveredClaim({ merged_at: null, body: "Closes #7" });
  const rows = [{ ...ROW }];
  const { app } = fakeApp(rows);
  try {
    const out = await handler(deliveredJob as never, app);
    assertEquals(out.featureStatus, "blocked");
    assertEquals(gh.posted.length, 0);
    assert(!gh.calls.some((c) => c.startsWith("PATCH")), "the issue is not closed");
  } finally {
    gh.restore();
  }
});

// Issue #1369: a MISSING status (engine var-spill) must fail the job, never record `blocked`.
for (const status of [undefined, null, "  "]) {
  test(`a missing status (${JSON.stringify(status)}) fails the job and records nothing`, async () => {
    const gh = stubGithubComments();
    const rows = [{ ...ROW }];
    const { app } = fakeApp(rows);
    try {
      await assertRejects(
        () => handler({ jobKey: "jm", variables: { featureKey: "owner/repo#7", status } } as never, app),
        Error,
        "required variable `status` missing",
      );
      assertEquals(rows[0].status, "running", "the run row was not recorded as blocked");
      assertEquals((app.stores.feature_escalations ?? []).length, 0, "no blocked escalation recorded");
    } finally {
      gh.restore();
    }
  });
}

test("a status-less ABANDONED cell escalation still records blocked (a human decision)", async () => {
  const gh = stubGithubComments();
  const { app } = fakeApp([{ ...ROW }]);
  try {
    const out = await handler(
      { jobKey: "ja", variables: { featureKey: "owner/repo#7", status: null, cellResolution: "abandon" } } as never,
      app,
    );
    assertEquals(out.featureStatus, "blocked");
  } finally {
    gh.restore();
  }
});

test("a blocked result without a reason says the agent gave no reason", async () => {
  const gh = stubGithubComments();
  const { app } = fakeApp([{ ...ROW }]);
  try {
    await handler({ jobKey: "jr", variables: { featureKey: "owner/repo#7", status: "blocked" } } as never, app);
    const rows = app.stores.feature_escalations as Record<string, unknown>[];
    assert(String(rows[0].question).includes("agent gave no reason"));
  } finally {
    gh.restore();
  }
});

test("record-feature (#846 review): a raise-only delivery promotes the first-push draft; a converging one leaves it to the loop", async () => {
  const { isRaiseOnlyDelivery, makeHandler } = await import("./worker.ts");
  assertEquals(isRaiseOnlyDelivery("opened", "o/r#5", undefined), true);
  assertEquals(isRaiseOnlyDelivery("opened", "o/r#5", false), true);
  assertEquals(isRaiseOnlyDelivery("opened", "o/r#5", true), false, "the convergence loop's park promotes it");
  assertEquals(isRaiseOnlyDelivery("opened", null, false), false, "keyless: nothing to promote");
  assertEquals(isRaiseOnlyDelivery("blocked", "o/r#5", false), false);
  for (const converge of [false, true]) {
    const calls: string[] = [];
    const h = makeHandler({
      promoteDraft: async (repo, n) => {
        calls.push(`${repo}#${n}`);
        throw new Error("boom: a failed promotion never fails the run");
      },
    });
    const { app } = fakeApp([{ feature_key: "o/r#1", repo: "o/r", issue_number: 1 }]);
    const out = await h(
      // biome-ignore lint/suspicious/noExplicitAny: test-only job double
      { jobKey: "j", variables: { featureKey: "o/r#1", status: "opened", pr: "o/r#5", converge } } as any,
      app,
    );
    assertEquals(out.featureStatus, "opened");
    assertEquals(calls, converge ? [] : ["o/r#5"]);
  }
});

test("record-feature (#846 review): raise-only promotion re-checks THIS incarnation's ownership before mutating", async () => {
  const { makeHandler } = await import("./worker.ts");
  const cases: Array<{ name: string; tracking: Record<string, unknown>[]; owns: boolean; state?: string }> = [
    { name: "live same incarnation", tracking: [{ feature_key: "o/r#1", process_key: "77", derived_status: "opened" }], owns: true },
    { name: "cancelled (derived abandoned)", tracking: [{ feature_key: "o/r#1", process_key: "77", derived_status: "abandoned" }], owns: false },
    { name: "replaced by a new incarnation", tracking: [{ feature_key: "o/r#1", process_key: "99", derived_status: "running" }], owns: false },
    { name: "row missing", tracking: [], owns: false },
    // `opened` is not an activeStatus, so the view never folds a terminated run: the engine decides.
    { name: "terminated after the opened write", tracking: [{ feature_key: "o/r#1", process_key: "77", derived_status: "opened" }], owns: false, state: "TERMINATED" },
    { name: "engine read fails", tracking: [{ feature_key: "o/r#1", process_key: "77", derived_status: "opened" }], owns: false, state: "THROW" },
  ];
  for (const c of cases) {
    const verdicts: boolean[] = [];
    const h = makeHandler({
      promoteDraft: async (_repo, _n, stillOwns) => {
        verdicts.push(await stillOwns());
        return "promoted";
      },
    });
    const { app } = fakeApp([{ feature_key: "o/r#1", repo: "o/r", issue_number: 1 }]);
    app.stores.feature_runs__tracking = c.tracking;
    if (c.state) {
      const state = c.state;
      app.engine.searchProcessInstances = async (q: { processInstanceKeys: string[] }) => {
        if (state === "THROW") throw new Error("engine unreachable");
        return q.processInstanceKeys.map((k) => ({ processInstanceKey: k, state }));
      };
    }
    await h(
      // biome-ignore lint/suspicious/noExplicitAny: test-only job double
      { jobKey: "j", processInstanceKey: "77", variables: { featureKey: "o/r#1", status: "opened", pr: "o/r#5", converge: false } } as any,
      app,
    );
    assertEquals(verdicts, [c.owns], c.name);
  }
});
