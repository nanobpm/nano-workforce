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
