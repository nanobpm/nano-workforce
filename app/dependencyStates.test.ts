// Issue #1509: `blockedOn` dependency reads are batched (one GraphQL query per poll window for every
// distinct handle), cached by handle (pending for a TTL, closed/merged forever), and keep the
// `issueStateCommand` semantics: `closed` only for a closed issue or a merged PR.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
  DependencyStateBatcher,
  dependencyStateOfNode,
  dependencyStatesQuery,
  parseDependencyStates,
} from "./dependencyStates.ts";
import { issueStateCommand, type ProbeExec, probeOnce } from "./readiness.ts";

type Node = { __typename: string; state?: string; merged?: boolean } | null;

/** A fake GraphQL endpoint answering every aliased handle from `world`, recording each query. */
function fakePost(world: Record<string, Node>) {
  const queries: string[] = [];
  const post = (query: string) => {
    queries.push(query);
    const { aliases } = dependencyStatesQuery(handlesIn(query));
    const data: Record<string, Record<string, Node>> = {};
    for (const [alias, handle] of aliases) {
      const [r, n] = alias.split(".");
      data[r] ??= {};
      data[r][n] = world[handle] ?? null;
    }
    return Promise.resolve({ data });
  };
  return { post, queries };
}

/** Recover the handles a query asks for (repo blocks in order, numbers within each). */
function handlesIn(query: string): { repo: string; number: number }[] {
  const out: { repo: string; number: number }[] = [];
  for (const block of query.split("repository(").slice(1)) {
    const m = /^owner: "([^"]+)", name: "([^"]+)"/.exec(block);
    if (!m) continue;
    for (const n of block.matchAll(/issueOrPullRequest\(number: (\d+)\)/g)) out.push({ repo: `${m[1]}/${m[2]}`, number: Number(n[1]) });
  }
  return out;
}

test("#1509 state semantics: closed only for a closed issue or a MERGED PR", () => {
  assertEquals(dependencyStateOfNode({ __typename: "Issue", state: "CLOSED" }), "closed");
  assertEquals(dependencyStateOfNode({ __typename: "Issue", state: "OPEN" }), "pending");
  assertEquals(dependencyStateOfNode({ __typename: "PullRequest", merged: true, state: "MERGED" }), "closed");
  assertEquals(dependencyStateOfNode({ __typename: "PullRequest", merged: false, state: "CLOSED" }), "pending");
  assertEquals(dependencyStateOfNode({ __typename: "PullRequest", merged: false, state: "OPEN" }), "pending");
  assertEquals(dependencyStateOfNode(null), null);
});

test("#1509 the query groups handles per repo and refuses unsafe slugs", () => {
  const { query, aliases } = dependencyStatesQuery([
    { repo: "o/a", number: 1 },
    { repo: "o/a", number: 2 },
    { repo: "o/b", number: 1 },
    { repo: "o/x\"){evil}", number: 3 },
  ]);
  assertEquals([...aliases.values()], ["o/a#1", "o/a#2", "o/b#1"]);
  assertEquals((query.match(/repository\(/g) ?? []).length, 2);
  assertEquals(query.includes("evil"), false);
  assertEquals(parseDependencyStates({ data: { r0: { n1: { __typename: "Issue", state: "CLOSED" } } } }, aliases).get("o/a#1"), "closed");
  assertEquals(parseDependencyStates({ errors: [{}] }, aliases).get("o/a#2"), null);
});

test("#1509 N blocked runs on M distinct issues → ONE batched lookup per poll", async () => {
  const { post, queries } = fakePost({
    "o/a#1": { __typename: "Issue", state: "OPEN" },
    "o/a#2": { __typename: "PullRequest", merged: true },
    "o/b#7": { __typename: "PullRequest", merged: false, state: "CLOSED" },
  });
  const batcher = new DependencyStateBatcher(post, { windowMs: 5 });
  const runs = [1, 2, 1, 2, 1].map((n) => batcher.lookup({ repo: "o/a", number: n }));
  runs.push(batcher.lookup({ repo: "o/b", number: 7 }), batcher.lookup({ repo: "o/b", number: 7 }));
  assertEquals(await Promise.all(runs), ["pending", "closed", "pending", "closed", "pending", "pending", "pending"]);
  assertEquals(queries.length, 1);
  assertEquals(handlesIn(queries[0]).length, 3, "each distinct handle asked once");
});

test("#1509 pending is reused within the TTL; closed/merged stays cached forever", async () => {
  let clock = 0;
  const world: Record<string, Node> = {
    "o/a#1": { __typename: "Issue", state: "OPEN" },
    "o/a#2": { __typename: "Issue", state: "CLOSED" },
  };
  const { post, queries } = fakePost(world);
  const batcher = new DependencyStateBatcher(post, { windowMs: 1, ttlMs: 100, now: () => clock });
  await Promise.all([batcher.lookup({ repo: "o/a", number: 1 }), batcher.lookup({ repo: "o/a", number: 2 })]);
  assertEquals(queries.length, 1);
  clock = 50; // within the TTL: no lookup for either
  assertEquals(await batcher.lookup({ repo: "o/a", number: 1 }), "pending");
  assertEquals(await batcher.lookup({ repo: "o/a", number: 2 }), "closed");
  assertEquals(queries.length, 1);
  clock = 10_000; // TTL elapsed: only the pending handle is re-read
  world["o/a#1"] = { __typename: "Issue", state: "CLOSED" };
  world["o/a#2"] = { __typename: "Issue", state: "OPEN" }; // never consulted again
  assertEquals(await batcher.lookup({ repo: "o/a", number: 1 }), "closed");
  assertEquals(await batcher.lookup({ repo: "o/a", number: 2 }), "closed");
  assertEquals(queries.length, 2);
  assertEquals(handlesIn(queries[1]), [{ repo: "o/a", number: 1 }]);
});

test("#1509 a failed or partial batch answers null (caller falls back) and caches nothing", async () => {
  let fail = true;
  const batcher = new DependencyStateBatcher(
    () => (fail ? Promise.reject(new Error("rate limited")) : Promise.resolve({ data: { r0: { n1: null } } })),
    { windowMs: 1 },
  );
  assertEquals(await batcher.lookup({ repo: "o/a", number: 1 }), null);
  fail = false;
  assertEquals(await batcher.lookup({ repo: "o/a", number: 1 }), null);
});

function execWith(read: ProbeExec["readDependencyState"], runs: string[]): ProbeExec {
  return {
    httpGet: () => Promise.reject(new Error("no http")),
    run: (command) => {
      runs.push(command);
      return Promise.resolve({ code: 0, stdout: "closed\n", stderr: "" });
    },
    readDependencyState: read,
  };
}

const blockedOn = (n: number) => ({
  kind: "command" as const,
  target: issueStateCommand("o/a", n),
  match: { stdoutIncludes: "closed" },
});

test("#1509 a blockedOn probe reads the batched state and spawns no gh command", async () => {
  const runs: string[] = [];
  const exec = execWith((_repo, n) => Promise.resolve(n === 1 ? "closed" : "pending"), runs);
  assertEquals((await probeOnce(blockedOn(1), exec, {})).ready, true);
  assertEquals((await probeOnce(blockedOn(2), exec, {})).ready, false);
  assertEquals(runs, []);
});

test("#1509 an unanswered batched read falls back to the gh command; other command probes never batch", async () => {
  const runs: string[] = [];
  const asked: number[] = [];
  const exec = execWith((_repo, n) => {
    asked.push(n);
    return Promise.resolve(null);
  }, runs);
  assertEquals((await probeOnce(blockedOn(3), exec, {})).ready, true);
  assertEquals(runs, [issueStateCommand("o/a", 3)]);
  await probeOnce({ kind: "command", target: "./check.sh", match: { stdoutIncludes: "closed" } }, exec, {});
  assertEquals(asked, [3]);
});

test("#1509 the query never selects conflicting `state` fields across Issue/PullRequest fragments", () => {
  const { query } = dependencyStatesQuery([{ repo: "o/a", number: 1 }]);
  // GitHub rejects `state` on both fragments (IssueState! vs PullRequestState!), failing every batch.
  assertEquals(/on PullRequest \{[^}]*\bstate\b/.test(query), false);
  assertEquals(/on PullRequest \{[^}]*\bmerged\b/.test(query), true);
});

test("#1509 a lookup arriving while the batch is in flight joins it instead of re-querying", async () => {
  const queries: string[] = [];
  let release: (v: unknown) => void = () => {};
  const post = (query: string) => {
    queries.push(query);
    return new Promise<unknown>((r) => {
      release = r;
    });
  };
  const batcher = new DependencyStateBatcher(post, { windowMs: 1 });
  const first = batcher.lookup({ repo: "o/a", number: 1 });
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(queries.length, 1);
  const second = batcher.lookup({ repo: "o/a", number: 1 });
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(queries.length, 1, "in-flight handle must not schedule a second query");
  release({ data: { r0: { n1: { __typename: "Issue", state: "CLOSED" } } } });
  assertEquals(await Promise.all([first, second]), ["closed", "closed"]);
});

test("#1808 mixed-case handles share one key: a forget() during a sent read never strands a cached pending", async () => {
  let now = 0;
  const releases: Array<(v: unknown) => void> = [];
  const post = () => new Promise<unknown>((r) => releases.push(r));
  const batcher = new DependencyStateBatcher(post, { windowMs: 1, ttlMs: 100, now: () => now });
  const sent = batcher.lookup({ repo: "O/R", number: 1 });
  await new Promise((r) => setTimeout(r, 20));
  const joined = batcher.lookup({ repo: "o/r", number: 1 });
  assertEquals(releases.length, 1, "both casings join one read");
  batcher.forget("o/r", 1);
  const fresh = batcher.lookup({ repo: "o/r", number: 1 });
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(releases.length, 2, "post-forget lookup starts a fresh read");
  releases[0]({ data: { r0: { n1: { __typename: "Issue", state: "OPEN" } } } });
  releases[1]({ data: { r0: { n1: { __typename: "Issue", state: "OPEN" } } } });
  assertEquals(await Promise.all([sent, joined, fresh]), ["pending", "pending", "pending"]);
  now = 1000; // past the TTL: the next lookup must re-read, not reuse a stranded in-flight pending
  const later = batcher.lookup({ repo: "O/R", number: 1 });
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(releases.length, 3);
  releases[2]({ data: { r0: { n1: { __typename: "Issue", state: "CLOSED" } } } });
  assertEquals(await later, "closed");
});

test("#1808 forgetting thousands of other handles during a sent read never strands its in-flight promise", async () => {
  let now = 0;
  const releases: Array<(v: unknown) => void> = [];
  const post = () => new Promise<unknown>((r) => releases.push(r));
  const batcher = new DependencyStateBatcher(post, { windowMs: 1, ttlMs: 100, now: () => now });
  void batcher.lookup({ repo: "o/r", number: 1 });
  await new Promise((r) => setTimeout(r, 20));
  batcher.forget("o/r", 1);
  const fresh = batcher.lookup({ repo: "o/r", number: 1 });
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(releases.length, 2);
  // Churn far past any internal bound while both reads are outstanding.
  for (let i = 0; i < 6000; i++) {
    const p = batcher.lookup({ repo: "o/x", number: i + 2 });
    void p;
  }
  await new Promise((r) => setTimeout(r, 20));
  for (let i = 0; i < 6000; i++) batcher.forget("o/x", i + 2);
  const open = { data: { r0: { n1: { __typename: "Issue", state: "OPEN" } } } };
  releases[1](open); // the stale pre-forget read (releases[0]) stays outstanding
  assertEquals(await fresh, "pending");
  now = 1000;
  const later = batcher.lookup({ repo: "o/r", number: 1 });
  await new Promise((r) => setTimeout(r, 20));
  const last = releases.at(-1);
  last?.({ data: { r0: { n1: { __typename: "Issue", state: "CLOSED" } } } });
  assertEquals(await later, "closed", "after the TTL a new read is issued, not a stale in-flight pending");
});
