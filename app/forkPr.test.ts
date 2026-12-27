import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { approveForkCiRuns, classifyPrHead, forkCiApprovedKeys, forkRefusal, holdForForkCiApproval, pollForkCiApprovals, resetForkCiCache, workspaceRepoFor } from "./forkPr.ts";
import { repoEnvelopeVars } from "./repoEnvelope.ts";

beforeEach(() => resetForkCiCache());

test("classifyPrHead: same-repo, pushable fork, read-only fork, vanished fork (#1441)", () => {
  assert.deepEqual(classifyPrHead("o/r", null), { kind: "same-repo" });
  assert.deepEqual(classifyPrHead("o/r", { headRef: "x", headRepo: "O/R" }), { kind: "same-repo" });
  assert.deepEqual(classifyPrHead("o/r", { headRef: "x", headRepo: "c/r", headDefaultBranch: "main", maintainerCanModify: true }), { kind: "fork", headRepo: "c/r" });
  assert.deepEqual(classifyPrHead("o/r", { headRef: "x", headRepo: "c/r" }), { kind: "fork-readonly", headRepo: "c/r" });
  assert.deepEqual(classifyPrHead("o/r", { headRef: "x", headRepo: null }), { kind: "fork-unresolvable" });
});

test("classifyPrHead: a fork head named like its base branch is unservable even when pushable (#1441 review)", () => {
  const cls = classifyPrHead("o/r", { headRef: "main", baseRef: "main", headRepo: "c/r", maintainerCanModify: true });
  assert.deepEqual(cls, { kind: "fork-same-branch", headRepo: "c/r" });
  assert.match(String(forkRefusal("o/r", 1, cls, "converged")), /same name as its base branch/);
  // A same-repo PR is unaffected by the rule (head == base can't happen there, but never refuse it).
  assert.deepEqual(classifyPrHead("o/r", { headRef: "main", baseRef: "main", headRepo: "o/r" }), { kind: "same-repo" });
});

test("forkRefusal/workspaceRepoFor: only an unpushable or vanished fork is refused (#1441)", () => {
  const fork = classifyPrHead("o/r", { headRef: "x", headRepo: "c/r", headDefaultBranch: "main", maintainerCanModify: true });
  assert.equal(forkRefusal("o/r", 1, fork, "adopted"), null);
  assert.equal(workspaceRepoFor("o/r", fork), "c/r");
  assert.equal(workspaceRepoFor("o/r", { kind: "same-repo" }), "o/r");
  assert.match(String(forkRefusal("o/r", 1, { kind: "fork-readonly", headRepo: "c/r" }, "adopted")), /can't push to the contributor's fork/);
  assert.match(String(forkRefusal("o/r", 1, { kind: "fork-unresolvable" }, "adopted")), /unresolvable fork/);
});

test("repoEnvelopeVars clones the fork when a cloneRepo is given (#1441)", () => {
  const env = repoEnvelopeVars("o/r", "patch-1", "main", null, "patch-1", "c/r");
  const repo = Reflect.get(Object(Reflect.get(Object(env["io.nanobpm.agentTask"]), "repository")), "url");
  assert.equal(repo, "https://github.com/c/r.git");
  assert.deepEqual(repoEnvelopeVars("o/r", "patch-1", "main", null, "patch-1", "o/r"), repoEnvelopeVars("o/r", "patch-1", "main", null, "patch-1"));
});

test("approveForkCiRuns approves every parked run; one failure doesn't stop the rest (#1441)", async () => {
  const approvedCalls: number[] = [];
  const out = await approveForkCiRuns("o/r", "sha", {
    listActionRequired: async () => [1, 2, 3],
    approve: async (_repo, id) => {
      approvedCalls.push(id);
      if (id === 2) throw new Error("boom");
      return true;
    },
  });
  assert.deepEqual(approvedCalls, [1, 2, 3]);
  assert.deepEqual(out, [1, 3]);
});

test("pollForkCiApprovals approves only fork PRs and caches same-repo heads (#1441)", async () => {
  const reads: string[] = [];
  const listed: string[] = [];
  const deps = {
    readHead: async (repo: string, n: number) => {
      reads.push(`${repo}#${n}`);
      return n === 1
        ? { headRef: "x", headRepo: "o/r", headSha: "s1" }
        : { headRef: "y", headRepo: "c/r", headDefaultBranch: "main", headSha: "s2", maintainerCanModify: true };
    },
    listActionRequired: async (repo: string, sha: string) => {
      listed.push(`${repo}@${sha}`);
      return [42];
    },
    approve: async () => true,
  };
  const refs = [{ repo: "o/r", number: 1 }, { repo: "o/r", number: 2 }];
  assert.deepEqual(await pollForkCiApprovals(refs, deps), [{ prKey: "o/r#2", approved: [42] }]);
  assert.deepEqual(listed, ["o/r@s2"], "runs are listed on the BASE repo, only for the fork PR");
  await pollForkCiApprovals(refs, deps);
  assert.deepEqual(reads, ["o/r#1", "o/r#2", "o/r#2"], "a same-repo head is read once");
});

test("poll pass approves fork CI BEFORE the snapshot prefetch and merge decisions (#1441 review)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./service.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("async function pollOncePass("));
  const forkCi = body.indexOf('withGithubStage("fork-ci"');
  assert.ok(forkCi > 0, "fork-ci stage present");
  // Anchor on the full-pass prefetch: the quota-paced review-only sweep (#1421) has its own earlier
  // `prefetchPrSnapshots(waiters, …)` in the `github: false` branch, which fork-ci never shares.
  const prefetch = body.indexOf("prefetchPrSnapshots(trackedPrRefs(data)");
  assert.ok(prefetch > 0, "full-pass snapshot prefetch present");
  assert.ok(forkCi < prefetch, "fork-ci runs before the snapshot prefetch");
  assert.ok(forkCi < body.indexOf('withGithubStage("merges"'), "fork-ci runs before pollMerges");
});

test("agent prompts never fetch from a bare URL: the git-fetch broker rejects URL destinations (#1441 review)", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const dir = new URL("../resources/prompts/", import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".md"))) {
    const text = readFileSync(new URL(f, dir), "utf8");
    assert.doesNotMatch(text, /git fetch\s+["']?(https?:|git@|ssh:)/, `${f} fetches from a bare URL`);
  }
});

test("a fork head that is the fork's own default branch is unservable (harness default-branch guard)", () => {
  const cls = classifyPrHead("o/r", { headRef: "main", baseRef: "release", headRepo: "c/r", headDefaultBranch: "main", maintainerCanModify: true });
  assert.deepEqual(cls, { kind: "fork-same-branch", headRepo: "c/r" });
  assert.match(String(forkRefusal("o/r", 1, cls, "adopted")), /default branch/);
});

test("a pushable fork with an unknown default branch fails closed", () => {
  for (const headDefaultBranch of [null, undefined, ""]) {
    assert.deepEqual(classifyPrHead("o/r", { headRef: "x", headRepo: "c/r", headDefaultBranch, maintainerCanModify: true }), { kind: "fork-unresolvable" });
  }
});

test("PR-round prompts qualify every gh pr|run|issue command with the base --repo (fork origin is the fork)", async () => {
  const { readFileSync } = await import("node:fs");
  for (const file of ["review-round.md", "rebase.md", "fix-ci.md"]) {
    const text = readFileSync(new URL(`../resources/prompts/${file}`, import.meta.url), "utf8");
    // Each inline-code span or line that contains a gh pr|run|issue command.
    const commands = text.match(/gh (?:pr|run|issue) [^`\n]*/g) ?? [];
    assert.ok(commands.length > 0, `${file} names no gh commands — scan is broken`);
    const bare = commands.filter((c) => !/(?:--repo|-R)\s/.test(c));
    assert.deepEqual(bare, [], `${file} has gh commands without --repo/-R`);
  }
});

test("a fork PR whose runs were approved this pass is not routed to fix-ci on a stale blocked verdict (#1606)", async () => {
  resetForkCiCache();
  const invalidated: string[] = [];
  const deps = {
    readHead: async () => ({ headRef: "y", headRepo: "c/r", headDefaultBranch: "main", headSha: "s2", maintainerCanModify: true }),
    listActionRequired: async () => [7],
    approve: async () => true,
    invalidate: (repo: string, n: number) => invalidated.push(`${repo}#${n}`),
  };
  const results = await pollForkCiApprovals([{ repo: "o/r", number: 5 }], deps);
  assert.deepEqual(invalidated, ["o/r#5"], "the cached pre-approval snapshot is dropped");
  // The post-approval refresh failed: the stale snapshot still reads ACTION_REQUIRED → `blocked`.
  const approved = forkCiApprovedKeys(results);
  assert.equal(holdForForkCiApproval("blocked", "O/R#5", approved), true, "no fix-ci round this pass");
  assert.equal(holdForForkCiApproval("ready", "o/r#5", approved), false);
  assert.equal(holdForForkCiApproval("blocked", "o/r#6", approved), false, "other PRs still route");
  assert.equal(holdForForkCiApproval("blocked", "o/r#5", undefined), false);
});

test("pollMerges holds a fork-CI-approved PR before any fix-ci routing (#1606)", async () => {
  const { readFileSync } = await import("node:fs");
  const stage = readFileSync(new URL("./mergeStage.ts", import.meta.url), "utf8");
  const src = readFileSync(new URL("./service.ts", import.meta.url), "utf8");
  const body = stage.slice(stage.indexOf("export async function pollMerges("));
  const hold = body.indexOf("holdForForkCiApproval(verdict");
  assert.ok(hold > 0 && hold < body.indexOf("Carried for the senior:fix-ci branch"), "hold precedes the merge-ready publish");
  assert.match(src, /pollMerges\(data, engine, token, engineRest, \{ forkCiApproved: forkCiApprovedKeys\(forkApproved\) \}\)/);
});
