// Issue #1954: deterministic pre-plan sub-issue discovery — one red/green case per discovery source
// (native sub_issues, task-list refs, Depends-on edges) plus the closed / undecomposed cases.
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import type { Rest } from "./deliveryPrecheck.ts";
import { discoverSubIssues, parseTaskListRefs } from "./subIssueDiscovery.ts";

interface Iss {
  number: number;
  title?: string;
  body?: string;
  state?: string;
  pull_request?: unknown;
  html_url?: string;
}

function fakeRest(epic: Iss, native: Iss[], others: Iss[] = []): { rest: Rest; calls: string[] } {
  const calls: string[] = [];
  const all = new Map([epic, ...native, ...others].map((i) => [i.number, i]));
  const rest: Rest = async (_m, path) => {
    calls.push(path);
    const sub = path.match(/^repos\/o\/r\/issues\/(\d+)\/sub_issues\?per_page=100&page=(\d+)$/);
    if (sub) return Number(sub[1]) === epic.number && sub[2] === "1" ? native : [];
    const one = path.match(/^repos\/o\/r\/issues\/(\d+)$/);
    if (one && all.has(Number(one[1]))) return { state: "open", title: "", body: "", ...all.get(Number(one[1])) };
    throw new Error(`unexpected ${path}`);
  };
  return { rest, calls };
}

test("native sub_issues are adopted one task each, closed ones skipped", async () => {
  const { rest } = fakeRest({ number: 1, body: "" }, [
    { number: 2, title: "A", body: "do A", state: "open" },
    { number: 3, title: "B", body: "do B", state: "closed" },
  ]);
  const d = await discoverSubIssues(rest, "o/r", 1);
  assertEquals(d.subIssueCount, 2);
  assertEquals(d.adoptedTasks.map((t) => t.id), ["issue-2"]);
  assertEquals(d.adoptedTasks[0].title, "A");
  assertStringIncludes(d.adoptedTasks[0].prompt, "do A");
  assertStringIncludes(d.adoptedTasks[0].prompt, "Closes #2");
  assertStringIncludes(d.subIssueBrief, "`issue-2` — A");
});

test("task-list refs in the body are adopted (same repo only, PRs ignored), unioned with native", async () => {
  const body = "- [ ] #4 — four\n- [x] o/r#5\n- [ ] other/repo#6\n* [ ] #2 dup\nSee #7 in prose\n- [ ] #8";
  const { rest } = fakeRest({ number: 1, body }, [{ number: 2, title: "A" }], [
    { number: 4, title: "Four" },
    { number: 5, title: "Five", state: "closed" },
    { number: 8, title: "PR", pull_request: {} },
  ]);
  const d = await discoverSubIssues(rest, "o/r", 1);
  assertEquals(d.adoptedTasks.map((t) => t.id), ["issue-2", "issue-4"]);
  assertEquals(d.subIssueCount, 3);
});

test("parseTaskListRefs: checklist lines inside fenced code blocks are ignored", () => {
  const body = "- [ ] #2\n```md\n- [ ] #7\n```\n~~~\n- [ ] #8\n```\n- [ ] #9\n~~~\n- [ ] #3";
  assertEquals(parseTaskListRefs(body, "o/r"), [2, 3]);
});

test("parseTaskListRefs: only checklist lines, same repo, deduped", () => {
  assertEquals(parseTaskListRefs("- [ ] #3 and #4\n- [ ] #3\n#9\n- [ ] x/y#5\n- [ ] https://github.com/o/r/issues/6", "o/r"), [3, 4, 6]);
});

test("Depends-on edges between adopted siblings become dependsOn; external/closed refs dropped", async () => {
  const { rest } = fakeRest({ number: 1 }, [
    { number: 2, title: "scaffold" },
    { number: 3, title: "uses", body: "Depends-on: #2, #9\nBlocked by #4" },
    { number: 4, title: "done", state: "closed" },
  ]);
  const d = await discoverSubIssues(rest, "o/r", 1);
  assertEquals(d.adoptedTasks.find((t) => t.id === "issue-3")?.dependsOn, ["issue-2"]);
  assertEquals(d.adoptedTasks.find((t) => t.id === "issue-2")?.dependsOn, []);
  assertStringIncludes(d.subIssueBrief, "dependsOn: issue-2");
});

test("every sub-issue closed: no tasks, the brief says emit an empty plan", async () => {
  const { rest } = fakeRest({ number: 1 }, [{ number: 2, state: "closed" }]);
  const d = await discoverSubIssues(rest, "o/r", 1);
  assertEquals(d.adoptedTasks, []);
  assertStringIncludes(d.subIssueBrief, '{ "tasks": [] }');
});

test("an undecomposed issue yields nothing and an empty brief (planner decomposes)", async () => {
  const { rest } = fakeRest({ number: 1, body: "plain" }, []);
  const d = await discoverSubIssues(rest, "o/r", 1);
  assertEquals(d.subIssueCount, 0);
  assertEquals(d.subIssueBrief, "");
});

test("a GitHub read error propagates (never silently re-decomposes)", async () => {
  const rest: Rest = async () => {
    throw new Error("502");
  };
  let threw = false;
  try {
    await discoverSubIssues(rest, "o/r", 1);
  } catch {
    threw = true;
  }
  assert(threw);
});

for (const [label, bad] of [["null (tokenless transport)", null], ["an object", { message: "x" }]] as const) {
  test(`an unreadable sub_issues listing (${label}) fails instead of passing as empty`, async () => {
    const rest: Rest = async (_m, path) => (path.includes("sub_issues") ? bad : { number: 1, body: "" });
    await assertRejects(() => discoverSubIssues(rest, "o/r", 1));
  });
}

test("an unreadable epic or task-list child fails instead of being dropped", async () => {
  await assertRejects(() => discoverSubIssues(async () => null, "o/r", 1));
  const rest: Rest = async (_m, path) => (path.includes("sub_issues") ? [] : path.endsWith("/1") ? { number: 1, body: "- [ ] #2" } : null);
  await assertRejects(() => discoverSubIssues(rest, "o/r", 1));
});

test("an adopted prompt names its issue only as the bare #N the closing instruction uses", async () => {
  const { rest } = fakeRest({ number: 1 }, [{ number: 2, title: "A", body: "do A" }]);
  const d = await discoverSubIssues(rest, "o/r", 1);
  const p = d.adoptedTasks[0].prompt;
  assert(!/[\w.-]+\/[\w.-]+#\d+/.test(p), p);
  assertStringIncludes(p, "Closes #2");
  assertStringIncludes(p, "Implement #2");
});

test("a cross-repo native child is never adopted as a same-number local issue, and does not collide", async () => {
  const { rest } = fakeRest({ number: 1 }, [
    { number: 2, title: "local", html_url: "https://github.com/o/r/issues/2" },
    { number: 2, title: "foreign", html_url: "https://github.com/o/other/issues/2" },
  ]);
  const d = await discoverSubIssues(rest, "o/r", 1);
  assertEquals(d.subIssueCount, 2);
  assertEquals(d.adoptedTasks.map((t) => t.title), ["local"]);
  assertStringIncludes(d.subIssueBrief, "o/other#2");
});

async function assertRejects(fn: () => Promise<unknown>): Promise<void> {
  let threw = false;
  try {
    await fn();
  } catch {
    threw = true;
  }
  assert(threw, "expected rejection");
}

test("adopted prompts with other issue refs (e.g. Depends-on) pass the canonical partial-scope-close guard", async () => {
  const { partialScopeClosePhrase } = await import("./deliveryGraph.ts");
  const { adoptedPrompt } = await import("./subIssueDiscovery.ts");
  for (const body of ["Depends-on: #2", "See #7 and #9.\n\nDepends-on: #2", "", "plain scope"]) {
    const p = adoptedPrompt("o/r", { number: 3, title: "child", body });
    assert(partialScopeClosePhrase(p) === null, `rejected: ${body}`);
  }
});

test("a Markdown link is read by its destination, never its label (foreign links adopt nothing)", () => {
  assertEquals(parseTaskListRefs("- [ ] [#2](https://github.com/other/repo/issues/2)", "o/r"), []);
  assertEquals(parseTaskListRefs("- [ ] [o/r#3](https://github.com/other/repo/issues/3)", "o/r"), []);
  assertEquals(parseTaskListRefs("- [ ] [the child](https://github.com/o/r/issues/4)", "o/r"), [4]);
  assertEquals(parseTaskListRefs("- [ ] [#5](https://github.com/o/r/issues/6) and #7", "o/r"), [6, 7]);
});

test("every unreadable-response error carries the shared transient marker (revivable)", async () => {
  const { UNREADABLE_GITHUB_RESPONSE } = await import("./githubTransient.ts");
  const cases: Rest[] = [
    async () => null,
    async (_m, path) => (path.includes("sub_issues") ? null : { number: 1, body: "" }),
    async (_m, path) => (path.includes("sub_issues") ? [null] : { number: 1, body: "" }),
    async (_m, path) => (path.includes("sub_issues") ? [] : path.endsWith("/1") ? { number: 1, body: "- [ ] #2" } : null),
  ];
  for (const rest of cases) {
    let msg = "";
    try {
      await discoverSubIssues(rest, "o/r", 1);
    } catch (e) {
      msg = String(e);
    }
    assertStringIncludes(msg, UNREADABLE_GITHUB_RESPONSE);
  }
});

test("an unreadable-response discovery incident is revivable by the poller", async () => {
  const { decideRevival, resetIncidentRevivalForTests } = await import("./githubIncidentRevival.ts");
  resetIncidentRevivalForTests();
  let msg = "";
  try {
    await discoverSubIssues(async () => null, "o/r", 1);
  } catch (e) {
    msg = e instanceof Error ? e.message : String(e);
  }
  const d = decideRevival({ jobKey: "1", incidentKey: "2", errorMessage: msg } as Parameters<typeof decideRevival>[0], new Date(0));
  assert(d.revive || d.reason === "waiting", JSON.stringify(d));
  resetIncidentRevivalForTests();
});

test("text inside any link label never yields a ref: nested labels and reference-style links", () => {
  // Nested brackets in an inline-link label: only the foreign destination counts.
  assertEquals(parseTaskListRefs("- [ ] [[#2]](https://github.com/other/repo/issues/2)", "o/r"), []);
  // Reference-style link with a foreign definition adopts nothing.
  assertEquals(parseTaskListRefs("- [ ] [#2][ref]\n\n[ref]: https://github.com/other/repo/issues/2", "o/r"), []);
  // ... with a same-repo definition adopts that issue (not the label's number).
  assertEquals(parseTaskListRefs("- [ ] [#2][ref]\n\n[REF]: https://github.com/o/r/issues/8", "o/r"), [8]);
  // Collapsed and shortcut forms resolve through the definition too.
  assertEquals(parseTaskListRefs("- [ ] [#2][]\n- [ ] [#3]\n\n[#2]: https://github.com/other/repo/issues/2\n[#3]: https://github.com/o/r/issues/9", "o/r"), [9]);
  // An unresolved reference adopts nothing.
  assertEquals(parseTaskListRefs("- [ ] [#2][ref]", "o/r"), []);
  // Plain text outside labels keeps today's behaviour.
  assertEquals(parseTaskListRefs("- [ ] #2\n- [ ] https://github.com/o/r/issues/4", "o/r"), [2, 4]);
});

test("URL schemes match case-insensitively, in link destinations and plain text", () => {
  assertEquals(parseTaskListRefs("- [ ] [x](HTTPS://example.com/page/#2)", "o/r"), []);
  assertEquals(parseTaskListRefs("- [ ] HTTPS://example.com/page/#2", "o/r"), []);
  assertEquals(parseTaskListRefs("- [ ] HTTPS://github.com/o/r/issues/4", "o/r"), [4]);
});

test("link destinations count only as full URLs, and unmatched brackets stay linear", () => {
  assertEquals(parseTaskListRefs("- [ ] [section](#2)", "o/r"), []);
  assertEquals(parseTaskListRefs("- [ ] [section][s]\n\n[s]: #3", "o/r"), []);
  assertEquals(parseTaskListRefs("- [ ] [x](https://github.com/o/r/issues/5)", "o/r"), [5]);
  const t0 = Date.now();
  assertEquals(parseTaskListRefs(`- [ ] #4 ${"[".repeat(200000)}`, "o/r"), [4]);
  assert(Date.now() - t0 < 2000);
});

test("a quoted link title is consumed atomically, so a `)` inside it can't expose a ref", () => {
  assertEquals(parseTaskListRefs('- [ ] [reference](https://example.com/ "release ) #2")', "o/r"), []);
  assertEquals(parseTaskListRefs("- [ ] [reference](https://example.com/ 'release ) #2')", "o/r"), []);
  assertEquals(parseTaskListRefs('- [ ] [x](https://github.com/o/r/issues/5 "a ) b") and #6', "o/r"), [5, 6]);
  assertEquals(parseTaskListRefs('- [ ] [x](https://example.com/ "unterminated ) #2', "o/r"), []);
});

test("parseTaskListRefs: code spans, HTML comments and escapes never adopt (issue #1968)", () => {
  assertEquals(parseTaskListRefs("- [ ] `#5` and #6", "o/r"), [6]);
  assertEquals(parseTaskListRefs("- [ ] ``a `#5` b`` #7", "o/r"), [7]);
  assertEquals(parseTaskListRefs("- [ ] <!-- #5 --> #6", "o/r"), [6]);
  assertEquals(parseTaskListRefs("- [ ] #2\n<!--\n- [ ] #3\n- [ ] #4\n-->\n\n- [ ] #5", "o/r"), [2, 5]);
  assertEquals(parseTaskListRefs("- [ ] \\#2 and #3", "o/r"), [3]);
  assertEquals(parseTaskListRefs("- [ ] **#2**\n  - [x] #3\n  - plain #4", "o/r"), [2, 3]);
  assertEquals(parseTaskListRefs("    - [ ] #2\n\n- [ ] #3", "o/r"), [3]);
  assertEquals(parseTaskListRefs("- [ ] #2\nsee #3 in prose", "o/r"), [2]);
  // Dropped hard breaks / comments keep their line boundaries; HTML-block items keep reference defs.
  assertEquals(parseTaskListRefs("- [ ] #2  \nsee #3 in prose", "o/r"), [2]);
  assertEquals(parseTaskListRefs("- [ ] #2 `x\ny` #3", "o/r"), [2]);
  assertEquals(parseTaskListRefs("- [ ] <!--\n  --> #6", "o/r"), []);
  assertEquals(parseTaskListRefs("- [ ] <!-- note --> [child][ref]\n\n[ref]: https://github.com/o/r/issues/6", "o/r"), [6]);
  // The comment-prefixed item is lexed as Markdown, not regex-stripped: a quoted `>` in an attribute
  // keeps `#5` hidden, an autolink still counts, and a `<!--` in a code span is code, not a comment.
  assertEquals(parseTaskListRefs("- [ ] <!-- note --> <span title=\"a > #5\">label</span> #6", "o/r"), [6]);
  assertEquals(parseTaskListRefs("- [ ] <!-- note --> <https://github.com/o/r/issues/6>", "o/r"), [6]);
  assertEquals(parseTaskListRefs("- [ ] <!-- note --> `<!--` #6", "o/r"), [6]);
});

test("a link whose label spans two lines keeps its line boundary: a continuation-line ref never adopts", () => {
  assertEquals(parseTaskListRefs("- [ ] [a\nb](https://github.com/o/r/issues/3) #7", "o/r"), [3]);
  assertEquals(parseTaskListRefs("- [ ] [a\nb](https://example.com/x) see #7", "o/r"), []);
});

test("an image whose alt text spans two lines keeps its line boundary: a continuation-line ref never adopts", () => {
  assertEquals(parseTaskListRefs("- [ ] ![a\nb](https://example.com/i.png) #8", "o/r"), []);
});

test("an unclosed comment drops the rest of its block: nothing after `<!--` adopts", () => {
  assertEquals(parseTaskListRefs("- [ ] <!-- open #7", "o/r"), []);
});

test("a checklist item that opens with a heading adopts nothing, and a later line never stands in for it", () => {
  assertEquals(parseTaskListRefs("- [ ] ## #4\n  #6", "o/r"), []);
  // A loose list lexes the item as a paragraph whose raw keeps the `[ ] ` prefix.
  assertEquals(parseTaskListRefs("- [ ] ## #4\n\n- [ ] #7", "o/r"), [7]);
  assertEquals(parseTaskListRefs("- [x] ### #4\n\n- [ ] #7", "o/r"), [7]);
});

test("malformed-link floods lex in bounded time (no event-loop stall)", () => {
  const start = Date.now();
  assertEquals(parseTaskListRefs(`- [ ] #4 ${"[a](b".repeat(3200)}`, "o/r"), [4]);
  assert(Date.now() - start < 2000, `lexing took ${Date.now() - start}ms`);
});

test("parseTaskListRefs: a lexed link is one unit, adopted only when its destination is an issue URL", () => {
  for (const body of [
    "- [ ] [x](https://example.com/[a]#5)",
    "- [ ] [x][r]\n\n[r]: https://example.com/[a]#5",
    "- [ ] [x](<https://example.com/a b#5>)",
    "- [ ] [x](https://example.com/[a](b)#5)",
    "- [ ] https://example.com/[a]#5",
    "- [ ] <https://example.com/[a]#5>",
  ]) assertEquals(parseTaskListRefs(body, "o/r"), [], body);
  assertEquals(parseTaskListRefs("- [ ] [x](<https://github.com/o/r/issues/3>)", "o/r"), [3]);
});
