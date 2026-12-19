// Issue #1349: the cross-instance claim — the pure rule, the durable ledger, release of only our own
// assignments, and the orphan-sweep "held by others" guard.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { freshData } from "../test/reconcileDb.ts";
import { acquireClaim, type ClaimGithub, type ClaimSnapshot, decideClaim, heldByOthers, parseClaimPayload, releaseClaim, releaseClaimsForProcess } from "./claim.ts";
import { closingIssueNumber } from "./deliveryGraph.ts";

const snap = (...subjects: [number, string[]][]): ClaimSnapshot => ({
  viewer: "nwf-bot",
  subjects: subjects.map(([number, assignees], i) => ({ kind: i === 0 ? "pr" : "issue", number, assignees })),
});

test("decideClaim: unassigned → assign us; includes us → ours; only others → locked", () => {
  assertEquals(decideClaim(snap([1, []])), { outcome: "claimed", toAssign: [1], holders: [], lockedSubjects: [] });
  assertEquals(decideClaim(snap([1, ["NWF-Bot", "alice"]])).outcome, "ours");
  const locked = decideClaim(snap([1, ["alice"]]));
  assertEquals(locked, { outcome: "locked", toAssign: [], holders: ["alice"], lockedSubjects: ["#1"] });
});

test("decideClaim: a PR assigned to another login locks even when its closing issue is unassigned", () => {
  const d = decideClaim(snap([10, ["other-instance"]], [5, []]));
  assertEquals(d.outcome, "locked");
  assertEquals(d.toAssign, []);
});

test("decideClaim: take-over adds us alongside the other holder (never removes them)", () => {
  const d = decideClaim(snap([10, ["other-instance"]], [5, []]), true);
  assertEquals(d.outcome, "claimed");
  assertEquals(d.toAssign, [10, 5]);
});

test("heldByOthers: unassigned or ours is not held; others-only (or unknown us) is", () => {
  assertEquals(heldByOthers([], "me"), false);
  assertEquals(heldByOthers(["me", "x"], "ME"), false);
  assertEquals(heldByOthers(["x"], "me"), true);
  assertEquals(heldByOthers(["x"], null), true);
});

test("parseClaimPayload: reads viewer, the PR's assignees and its closing issues", () => {
  const s = parseClaimPayload(
    {
      data: {
        viewer: { login: "nwf-bot" },
        repository: {
          pullRequest: { number: 7, assignees: { nodes: [{ login: "a" }] }, closingIssuesReferences: { nodes: [{ number: 3, assignees: { nodes: [] } }] } },
        },
      },
    },
    "pr",
  );
  assertEquals(s, { viewer: "nwf-bot", subjects: [{ kind: "pr", number: 7, assignees: ["a"] }, { kind: "issue", number: 3, assignees: [] }] });
});

function stubGithub(state: Map<number, string[]>, viewer = "nwf-bot"): ClaimGithub & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async read(_repo, t) {
      const n = Number(t.prNumber ?? t.issueNumber);
      return { viewer, subjects: [{ kind: t.prNumber ? "pr" : "issue", number: n, assignees: [...(state.get(n) ?? [])] }] };
    },
    async assign(_repo, n, login) {
      calls.push(`+${n}:${login}`);
      state.set(n, [...(state.get(n) ?? []), login]);
    },
    async unassign(_repo, n, login) {
      calls.push(`-${n}:${login}`);
      state.set(
        n,
        (state.get(n) ?? []).filter((a) => a !== login),
      );
    },
    async viewer() {
      return viewer;
    },
  };
}

test("acquireClaim + releaseClaim: records only what we added; release removes only our login", async () => {
  const { data } = freshData();
  const state = new Map<number, string[]>([[4, []]]);
  const gh = stubGithub(state);
  const r = await acquireClaim(data, { ownerKey: "o/r#4", repo: "o/r", issueNumber: 4 }, gh);
  assertEquals(r.outcome, "claimed");
  assertEquals(state.get(4), ["nwf-bot"]);
  // A retry is idempotent: our own assignment → `ours`, nothing new written.
  assertEquals((await acquireClaim(data, { ownerKey: "o/r#4", repo: "o/r", issueNumber: 4 }, gh)).outcome, "ours");
  // A person also assigns themselves; release must keep them.
  state.set(4, ["nwf-bot", "alice"]);
  assertEquals(await releaseClaim(data, "o/r#4", gh), [4]);
  assertEquals(state.get(4), ["alice"]);
  // Idempotent: a second release does nothing.
  assertEquals(await releaseClaim(data, "o/r#4", gh), []);
  assertEquals(gh.calls, ["+4:nwf-bot", "-4:nwf-bot"]);
});

test("acquireClaim: locked writes nothing and release is a no-op (never removes another's assignment)", async () => {
  const { data } = freshData();
  const state = new Map<number, string[]>([[9, ["other-instance"]]]);
  const gh = stubGithub(state);
  const r = await acquireClaim(data, { ownerKey: "o/r#9", repo: "o/r", prNumber: 9 }, gh);
  assertEquals(r, { outcome: "locked", holders: "other-instance", lockedSubjects: "#9", assigned: [] });
  assertEquals(await releaseClaim(data, "o/r#9", gh), []);
  assertEquals(state.get(9), ["other-instance"]);
});

test("acquireClaim: no transport → unverified, nothing written", async () => {
  const { data } = freshData();
  const gh: ClaimGithub = { ...stubGithub(new Map()), read: async () => null };
  assertEquals((await acquireClaim(data, { ownerKey: "k", repo: "o/r", issueNumber: 1 }, gh)).outcome, "unverified");
});

test("releaseClaimsForProcess: the cancel door releases the claims of the run a process key tracks", async () => {
  const { data, raw } = freshData();
  raw.prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, process_key, status, created_at, updated_at) VALUES (?, ?, 12, ?, ?, ?, ?, ?, ?)`).run("o/r#12", "o/r", "https://github.com/o/r/issues/12", "main", "777", "running", "t", "t");
  const state = new Map<number, string[]>([[12, []]]);
  const gh = stubGithub(state);
  await acquireClaim(data, { ownerKey: "o/r#12", repo: "o/r", issueNumber: 12 }, gh);
  assertEquals(await releaseClaimsForProcess(data, "777", gh), [12]);
  assertEquals(state.get(12), []);
  assertEquals(await releaseClaimsForProcess(data, "unknown", gh), []);
});

test("closingIssueNumber: the issue an agent prompt closes in its repo", () => {
  assertEquals(closingIssueNumber("Implement it and open a PR that closes #12 (full stated scope).", "o/r"), 12);
  assertEquals(closingIssueNumber("Fixes o/r#7.", "O/R"), 7);
  assertEquals(closingIssueNumber("Fixes other/x#7.", "o/r"), null);
  assertEquals(closingIssueNumber("Do not close #12; use Part of #12.", "o/r"), null);
  assert(closingIssueNumber("no issue here", "o/r") === null);
});
