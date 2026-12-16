// Unit coverage for pr.reconcile-implement — the implement-cell's reconcile-before-escalate step
// (issue #801). It wraps the canonical `reconcileImplement` decision with the injected GitHub read;
// here we assert the handler wires job variables through and re-emits the decision (the gate variable
// `reconciled` plus the adopted `status`/`pr`). The decision logic itself is exhaustively covered in
// app/implementReconcile.test.ts.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { noopLog } from "../../test/log.ts";
import handler from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: tiny app double — the handler only touches app.log.
const fakeApp: any = { log: noopLog() };

test("adopts an open PR on the branch: emits reconciled + status=opened + pr", async () => {
  const prevToken = process.env.GITHUB_TOKEN;
  const prevTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevFetch = globalThis.fetch;
  process.env.GITHUB_TOKEN = "t";
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  // Token transport (never shells out to `gh`): stub the pulls listing so `listPrsForHead` returns one
  // open PR opened from `feat/issue-801`.
  globalThis.fetch = (async () =>
    new Response(JSON.stringify([{ number: 801, html_url: "https://github.com/owner/repo/pull/801", state: "open", base: { ref: "main" } }]), {
      status: 200,
    })) as typeof fetch;
  try {
    const out = await handler(
      { jobKey: "j1", variables: { subjectKey: "owner/repo#801", task: { id: "issue-801" }, status: null } } as never,
      fakeApp,
    );
    assertEquals(out, { reconciled: true, status: "opened", pr: "owner/repo#801", retry: false, retryNudge: null, retried: false, deliveryVerified: true, summary: null });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevToken;
    if (prevTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevTransport;
  }
});

test("wires baseBranch through: a wrong-base open PR is NOT adopted (and the branch is not comparable) → escalate", async () => {
  const prevToken = process.env.GITHUB_TOKEN;
  const prevTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevFetch = globalThis.fetch;
  process.env.GITHUB_TOKEN = "t";
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  // The only open PR on the head branch targets a different base than the run's pinned `baseBranch`.
  globalThis.fetch = (async (url: string | URL | Request) =>
    String(url).includes("/git/ref/") ? new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }) :
    new Response(JSON.stringify([{ number: 55, html_url: "https://github.com/owner/repo/pull/55", state: "open", base: { ref: "stale-base" } }]), {
      status: 200,
    })) as typeof fetch;
  try {
    const out = await handler(
      { jobKey: "j3", variables: { subjectKey: "owner/repo#7", task: { id: "issue-7" }, status: null, baseBranch: "epic/feat-x" } } as never,
      fakeApp,
    );
    assertEquals(out, { reconciled: false, status: null, pr: null, retry: false, retryNudge: null, retried: false, deliveryVerified: true, summary: null });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevToken;
    if (prevTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevTransport;
  }
});

test("no open PR on the branch: falls through to escalate (reconciled=false)", async () => {
  const prevToken = process.env.GITHUB_TOKEN;
  const prevTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevFetch = globalThis.fetch;
  process.env.GITHUB_TOKEN = "t";
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  globalThis.fetch = (async (url: string | URL | Request) => String(url).includes("/git/ref/") ? new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }) : new Response(JSON.stringify([]), { status: 200 })) as typeof fetch;
  try {
    const out = await handler(
      { jobKey: "j2", variables: { subjectKey: "owner/repo#7", task: { id: "issue-7" }, status: null, baseBranch: "main" } } as never,
      fakeApp,
    );
    assertEquals(out, { reconciled: false, status: null, pr: null, retry: false, retryNudge: null, retried: false, deliveryVerified: true, summary: null });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevToken;
    if (prevTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevTransport;
  }
});

test("claimed-completion (off-vocabulary status) + no PR → auto-retry once with a nudge (issue #865)", async () => {
  const prevToken = process.env.GITHUB_TOKEN;
  const prevTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevFetch = globalThis.fetch;
  process.env.GITHUB_TOKEN = "t";
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  globalThis.fetch = (async (url: string | URL | Request) => String(url).includes("/git/ref/") ? new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }) : new Response(JSON.stringify([]), { status: 200 })) as typeof fetch;
  try {
    const out = await handler(
      {
        jobKey: "j4",
        variables: { subjectKey: "owner/repo#41", task: { id: "issue-41" }, status: "completed", baseBranch: "main" },
      } as never,
      fakeApp,
    );
    assertEquals(out.reconciled, false);
    assertEquals(out.retry, true);
    assertEquals(out.retried, true);
    assertEquals(typeof out.retryNudge === "string" && out.retryNudge.length > 0, true);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevToken;
    if (prevTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevTransport;
  }
});

test("resolveReportedBranch falls back to the harness io.nanobpm.agentResult.branch (issue #1011)", async () => {
  const { resolveReportedBranch } = await import("./worker.ts");
  assertEquals(resolveReportedBranch({ reportedBranch: " feat/x " }), "feat/x");
  assertEquals(resolveReportedBranch({ reportedBranch: "  ", "io.nanobpm.agentResult": { branch: "feat/pushed" } }), "feat/pushed");
  assertEquals(resolveReportedBranch({ reportedBranch: null, "io.nanobpm.agentResult": { branch: "feat/pushed" } }), "feat/pushed");
  assertEquals(resolveReportedBranch({ "io.nanobpm.agentResult": { branch: "" } }), undefined);
  assertEquals(resolveReportedBranch({}), undefined);
});

// Issue #1138: an agent that pushed `feat/<task.id>` and then crashed / ended with no result and no PR
// gets its draft PR opened from the pushed branch and adopted — the worker wires compare + create.
test("pushed branch with no PR (crash mid-implementation): opens a draft PR on the run's base and adopts it", async () => {
  const prevToken = process.env.GITHUB_TOKEN;
  const prevTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevFetch = globalThis.fetch;
  process.env.GITHUB_TOKEN = "t";
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ number: 1200, html_url: "https://github.com/owner/repo/pull/1200" }), { status: 201 });
    }
    if (url.includes("/git/ref/")) return new Response(JSON.stringify({ object: { sha: "abc123" } }), { status: 200 });
    if (url.includes("/compare/")) return new Response(JSON.stringify({ status: "ahead", ahead_by: 2, behind_by: 0, commits: [{ commit: { message: "feat: x (#9)" } }] }), { status: 200 });
    return new Response(JSON.stringify([]), { status: 200 });
  }) as typeof fetch;
  try {
    const out = await handler(
      { jobKey: "j9", variables: { subjectKey: "owner/repo#9", task: { id: "issue-9" }, status: null, baseBranch: "main" } } as never,
      fakeApp,
    );
    assertEquals(out.reconciled, true);
    assertEquals(out.status, "opened");
    assertEquals(out.pr, "owner/repo#1200");
    assertEquals(posts.length, 1);
    assertEquals([posts[0].body.head, posts[0].body.base, posts[0].body.draft], ["feat/issue-9", "main", true]);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevToken;
    if (prevTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevTransport;
  }
});

// Issue #1198 review: the handler must feed reconcileImplement the RUN-AUTHORED head
// (`runAuthoredHead`), not the raw supervisor push head. A re-push of an unchanged leftover `feat/t1`
// head (pushed:true, headSha == remote head, but no commits authored this run) is not ownership.
// #1198 decision: ownership also needs the slice-start absence marker (`sliceBranchAbsentAtStart`).
for (const [name, commits, absent, adopts] of [
  ["re-pushed leftover head (commits: []) is NOT adopted", [], true, false],
  ["run-authored head (commits: [headSha]) IS adopted", ["abc123"], true, true],
  ["run-authored head on a branch that EXISTED at slice start is NOT adopted", ["abc123"], false, false],
  ["run-authored head with no slice-start absence marker is NOT adopted", ["abc123"], undefined, false],
] as const) {
  test(`plan-local id + supervisor push: ${name}`, async () => {
    const prevToken = process.env.GITHUB_TOKEN;
    const prevTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
    const prevFetch = globalThis.fetch;
    process.env.GITHUB_TOKEN = "t";
    process.env.NANO_PR_GITHUB_TRANSPORT = "token";
    const posts: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        posts.push(url);
        return new Response(JSON.stringify({ number: 1300, html_url: "https://github.com/owner/repo/pull/1300" }), { status: 201 });
      }
      if (url.includes("/git/ref/")) return new Response(JSON.stringify({ object: { sha: "abc123" } }), { status: 200 });
      if (url.includes("/compare/")) return new Response(JSON.stringify({ status: "ahead", ahead_by: 1, behind_by: 0, commits: [{ commit: { message: "feat: t1" } }] }), { status: 200 });
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;
    try {
      const out = await handler(
        {
          jobKey: "j1198",
          variables: {
            subjectKey: "owner/repo#7",
            task: { id: "t1" },
            status: "completed",
            baseBranch: "main",
            sliceBranchAbsentAtStart: absent,
            "io.nanobpm.agentResult": { pushed: true, headSha: "abc123", commits: [...commits] },
          },
        } as never,
        fakeApp,
      );
      assertEquals(out.reconciled, adopts);
      assertEquals(posts.length, adopts ? 1 : 0);
      if (adopts) assertEquals(out.pr, "owner/repo#1300");
    } finally {
      globalThis.fetch = prevFetch;
      if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevToken;
      if (prevTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
      else process.env.NANO_PR_GITHUB_TRANSPORT = prevTransport;
    }
  });
}
