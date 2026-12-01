// Issue #1133: opt-in auto-accept of residual "Needs a closer look" findings after N rounds.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { bootTestApp } from "@nanobpm/urban-testkit";
import {
  AUTO_ACCEPT_NOTE_MARKER,
  type AutoAcceptGithub,
  applyAutoAccept,
  autoAcceptComment,
  classifyResidualFindings,
  followUpIssue,
  parseAutoAcceptAfterRounds,
  MAX_FOLLOWUP_DISPATCH_ATTEMPTS,
  pollAutoAcceptFollowUps,
  readAutoAcceptDecision,
  readAutoAcceptPolicy,
  resolveAutoAcceptAfterRounds,
  scopedInTerms,
  setAutoAcceptPolicy,
} from "./autoAccept.ts";
import { isAssessmentAccepted } from "./humanAssessment.ts";
import { parseMergeProtocol } from "./mergeProtocol.ts";
import { isRunOwnComment } from "./operatorFeedback.ts";
import { parseReviewHead } from "./reviewWait.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const HEAD = "68de21c0aaaabbbbccccddddeeeeffff00001111";
const BENIGN = "### 🔵 Needs a closer look\n\nHuman assessment is needed to evaluate naming consistency in the poller.";

async function withData(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "nwf-auto-accept-"));
  const app = await bootTestApp(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await fn(app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function seedPr(data: DataLayer, status = "waiting_merge"): Promise<void> {
  await data.table("pull_requests", "pr_key").insert({
    pr_key: "o/r#7",
    repo: "o/r",
    number: 7,
    url: "https://github.com/o/r/pull/7",
    status,
    merge_requested: 1,
    created_at: "t",
    updated_at: "t",
  });
}

const base = { round: 3, afterRounds: 3, failingChecks: 0, issueTexts: [] as string[] };

test("#1133 parseAutoAcceptAfterRounds: absent is undefined; 0..100 integers ok; anything else is an error", () => {
  assertEquals(parseAutoAcceptAfterRounds(undefined), { value: undefined });
  assertEquals(parseAutoAcceptAfterRounds(0), { value: 0 });
  assertEquals(parseAutoAcceptAfterRounds(3), { value: 3 });
  for (const bad of ["3", 1.5, -1, 101, true]) assert("error" in parseAutoAcceptAfterRounds(bad));
});

test("#1133 resolveAutoAcceptAfterRounds: OFF by default; run wins over repo, 0 = explicit off", () => {
  assertEquals(resolveAutoAcceptAfterRounds(null, undefined), null);
  assertEquals(resolveAutoAcceptAfterRounds(null, 4), 4);
  assertEquals(resolveAutoAcceptAfterRounds(2, 4), 2);
  assertEquals(resolveAutoAcceptAfterRounds(0, 4), null);
});

test("#1133 merge-protocol descriptor carries the repo default key (absent ⇒ off)", () => {
  assertEquals(parseMergeProtocol({ autoAcceptAfterRounds: 4 }).autoAcceptAfterRounds, 4);
  assertEquals(parseMergeProtocol({}).autoAcceptAfterRounds, undefined);
  assertEquals(parseMergeProtocol({ autoAcceptAfterRounds: "4" }).autoAcceptAfterRounds, undefined);
});

test("#1133 classifier: a benign residual verdict at/after N rounds is accepted", () => {
  assertEquals(classifyResidualFindings({ ...base, findings: BENIGN }).decision, "accept");
});

test("#1133 classifier: below the threshold still escalates", () => {
  const c = classifyResidualFindings({ ...base, round: 2, findings: BENIGN });
  assertEquals([c.decision, c.category], ["escalate", "below-threshold"]);
});

test("#1133 classifier: a security finding must still escalate", () => {
  for (const f of ["possible credential leak in logs", "token exposure via the URL", "SQL injection risk", "auth bypass"]) {
    const c = classifyResidualFindings({ ...base, findings: `${BENIGN}\n${f}` });
    assertEquals([c.decision, c.category], ["escalate", "security"], f);
  }
});

test("#1133 classifier: a replica-divergence / determinism finding must still escalate", () => {
  for (const f of ["replicas may diverge on replay", "non-deterministic ordering", "determinism risk in the timer", "race condition"]) {
    const c = classifyResidualFindings({ ...base, findings: `${BENIGN}\n${f}` });
    assertEquals([c.decision, c.category], ["escalate", "divergence"], f);
  }
});

test("#1133 classifier: a failing (or unreadable) required check must still escalate", () => {
  const red = classifyResidualFindings({ ...base, findings: BENIGN, failingChecks: 1, failingCheckNames: ["ci"] });
  assertEquals([red.decision, red.category], ["escalate", "failing-check"]);
  assertStringIncludes(red.reason, "ci");
  for (const unknown of [-1, null]) {
    assertEquals(classifyResidualFindings({ ...base, findings: BENIGN, failingChecks: unknown }).category, "failing-check");
  }
});

test("#1133 classifier: a finding the run's issue explicitly scopes in must still escalate", () => {
  assertEquals(scopedInTerms(["intro\nnano-scope-in: naming consistency\n> nano-scope-in: quoted"]), ["naming consistency"]);
  const c = classifyResidualFindings({ ...base, findings: BENIGN, issueTexts: ["nano-scope-in: Naming Consistency"] });
  assertEquals([c.decision, c.category], ["escalate", "scoped-in"]);
  assertEquals(classifyResidualFindings({ ...base, findings: BENIGN, issueTexts: ["nano-scope-in: retries"] }).decision, "accept");
});

test("#1133 follow-up issue quotes the findings verbatim and the head sha; the PR comment links it", () => {
  const issue = followUpIssue({ prKey: "o/r#7", prUrl: "https://github.com/o/r/pull/7", head: HEAD, round: 3, findings: BENIGN });
  assertStringIncludes(issue.body, HEAD);
  for (const line of BENIGN.split("\n")) assertStringIncludes(issue.body, `> ${line}`);
  const comment = autoAcceptComment({ head: HEAD, followUpUrl: "https://github.com/o/r/issues/9", round: 3, afterRounds: 3 });
  assert(comment.startsWith("nano-assessment: accept 68de21c\n"));
  assertStringIncludes(comment, "https://github.com/o/r/issues/9");
  // The marker line is recognised by the canonical assessment reader, and the note is the run's own.
  assert(isAssessmentAccepted([{ id: 1, body: comment, login: "jwulf", association: "MEMBER", createdAt: "" }], HEAD));
  assert(isRunOwnComment(comment));
  assertStringIncludes(comment, AUTO_ACCEPT_NOTE_MARKER);
});

function fakeGithub() {
  const calls: { issues: { repo: string; title: string; body: string }[]; comments: { repo: string; n: number; body: string }[] } = {
    issues: [],
    comments: [],
  };
  const gh: AutoAcceptGithub = {
    async createIssue(repo, issue) {
      calls.issues.push({ repo, ...issue });
      return { number: 900 + calls.issues.length, url: `https://github.com/${repo}/issues/${900 + calls.issues.length}` };
    },
    async comment(repo, n, body) {
      calls.comments.push({ repo, n, body });
    },
    async findIssueByMarker(_repo, marker) {
      const i = calls.issues.findIndex((x) => x.body.includes(marker));
      return i < 0 ? null : { number: 901 + i, url: `https://github.com/o/r/issues/${901 + i}` };
    },
  };
  return { gh, calls };
}

const ctx = {
  prKey: "o/r#7",
  repo: "o/r",
  prNumber: 7,
  head: HEAD,
  round: 3,
  findings: BENIGN,
  afterRounds: 3,
  failingChecks: 0,
  issueTexts: [] as string[],
  baseBranch: "main",
};

test("#1133 applyAutoAccept: accept files ONE follow-up, posts ONE comment, records the decision + merge-audit row (idempotent)", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh, calls } = fakeGithub();
    const out = await applyAutoAccept(data, gh, ctx);
    assertEquals(out.decision, "accept");
    assertEquals(out.followUpUrl, "https://github.com/o/r/issues/901");
    // Redelivery: no second issue, no second comment.
    await applyAutoAccept(data, gh, ctx);
    assertEquals(calls.issues.length, 1);
    assertEquals(calls.comments.length, 1);
    assertStringIncludes(calls.comments[0].body, "https://github.com/o/r/issues/901");
    const row = readAutoAcceptDecision(data, "o/r#7", HEAD);
    assertEquals([row?.decision, row?.followup_issue, row?.dispatched_at], ["accept", "o/r#901", null]);
    const merges = await data.table("merges", "id").find({ pr_key: "o/r#7" });
    const accepted = merges.filter((m) => m.outcome === "assessment-accepted");
    assertEquals(accepted.length, 1);
    assertEquals(parseReviewHead(String(accepted[0].detail)), HEAD);
  });
});

test("#1133 applyAutoAccept: an escalating category is recorded and has NO side effects", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh, calls } = fakeGithub();
    const out = await applyAutoAccept(data, gh, { ...ctx, findings: `${BENIGN}\nsecret leak` });
    assertEquals([out.decision, out.category], ["escalate", "security"]);
    assertEquals(calls.issues.length + calls.comments.length, 0);
    const row = readAutoAcceptDecision(data, "o/r#7", HEAD);
    assertEquals([row?.decision, row?.category], ["escalate", "security"]);
    assertEquals((await data.table("merges", "id").find({ pr_key: "o/r#7" })).length, 0);
  });
});

test("#1133 policy: a per-run row is read for the PR key, then the closing issue keys", async () => {
  await withData(async (data) => {
    assertEquals(readAutoAcceptPolicy(data, ["o/r#7", "o/r#5"]), null);
    setAutoAcceptPolicy(data, "o/r#5", 2);
    assertEquals(readAutoAcceptPolicy(data, ["o/r#7", "o/r#5"]), 2);
    setAutoAcceptPolicy(data, "o/r#7", 0);
    assertEquals(readAutoAcceptPolicy(data, ["o/r#7", "o/r#5"]), 0);
  });
});

test("#1133 follow-up is dispatched ONLY after the PR has merged, exactly once", async () => {
  await withData(async (data) => {
    const { gh } = fakeGithub();
    await seedPr(data);
    await applyAutoAccept(data, gh, ctx);
    const started: string[] = [];
    const deps = {
      async start(ref: string, baseBranch: string, autoMerge: boolean) {
        started.push(`${ref}@${baseBranch}:${autoMerge}`);
      },
    };
    assertEquals(await pollAutoAcceptFollowUps(data, deps), 0);
    await data.table("pull_requests", "pr_key").update("o/r#7", { status: "merged" });
    assertEquals(await pollAutoAcceptFollowUps(data, deps), 1);
    assertEquals(await pollAutoAcceptFollowUps(data, deps), 0);
    assertEquals(started, ["o/r#901@main:true"]);
  });
});

test("#1133 classifier: unreadable issue texts fail CLOSED (scoped-in), never accept", () => {
  const c = classifyResidualFindings({ ...base, findings: BENIGN, issueTextsUnreadable: true });
  assertEquals([c.decision, c.category], ["escalate", "scoped-in"]);
  assertStringIncludes(c.reason, "fail closed");
});

test("#1133 applyAutoAccept: a crash after createIssue does not file a second follow-up on redelivery", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh, calls } = fakeGithub();
    const crashing: AutoAcceptGithub = {
      ...gh,
      async createIssue(repo, issue) {
        await gh.createIssue(repo, issue);
        throw new Error("crash before DB update");
      },
    };
    await applyAutoAccept(data, crashing, ctx).then(
      () => assert(false, "expected crash"),
      () => undefined,
    );
    const out = await applyAutoAccept(data, gh, ctx);
    assertEquals(calls.issues.length, 1);
    assertEquals(out.followUpUrl, "https://github.com/o/r/issues/901");
    assertEquals(readAutoAcceptDecision(data, "o/r#7", HEAD)?.followup_issue, "o/r#901");
  });
});

test("#1133 follow-up dispatch: failures are logged and parked after a bounded number of attempts", async () => {
  await withData(async (data) => {
    const { gh } = fakeGithub();
    await seedPr(data);
    await applyAutoAccept(data, gh, ctx);
    await data.table("pull_requests", "pr_key").update("o/r#7", { status: "merged" });
    const logs: string[] = [];
    let tries = 0;
    const deps = {
      async start() {
        tries++;
        throw new Error("boom");
      },
      log: (m: string) => logs.push(m),
    };
    for (let i = 0; i < MAX_FOLLOWUP_DISPATCH_ATTEMPTS + 3; i++) assertEquals(await pollAutoAcceptFollowUps(data, deps), 0);
    assertEquals(tries, MAX_FOLLOWUP_DISPATCH_ATTEMPTS);
    assertEquals(logs.length, MAX_FOLLOWUP_DISPATCH_ATTEMPTS);
    assertStringIncludes(logs[0], "boom");
    const row = data.source().db.all<{ dispatch_error: string | null }>("SELECT dispatch_error FROM auto_accept_decisions")[0];
    assertEquals(row.dispatch_error, "boom");
  });
});
