// Issue #1133: opt-in auto-accept of residual "Needs a closer look" findings after N rounds.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { openRolledBackTx } from "../test/rollbackTx.ts";
import { serialTx } from "./serialTx.ts";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import {
  AUTO_ACCEPT_NOTE_MARKER,
  type AutoAcceptGithub,
  applyAutoAccept,
  autoAcceptComment,
  classifyResidualFindings,
  followUpIssue,
  parseAutoAcceptAfterRounds,
  clearAutoAcceptPolicy,
  followUpBackoffMs,
  markerScanSince,
  pollAutoAcceptFollowUps,
  readAutoAcceptDecision,
  readAutoAcceptPolicy,
  resolveAutoAcceptAfterRounds,
  scopedInTerms,
  setAutoAcceptPolicy,
  followUpMarker,
  followUpNumber,
  isAdoptableFollowUp,
  reconcileAcceptCommentPosted,
} from "./autoAccept.ts";
import { acceptanceFor, autoAcceptCommentMarker, autoAcceptGrantKey, isAssessmentAccepted } from "./humanAssessment.ts";
import { loadStewardGrants } from "./closerLookSteward.ts";
import { loadMergeProtocolStrict, parseMergeProtocol } from "./mergeProtocol.ts";
import { autoAcceptWithPolicy } from "../workers/converge-gate/worker.ts";
import { isRunOwnComment } from "./operatorFeedback.ts";
import { parseReviewHead } from "./reviewWait.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const HEAD = "68de21c0aaaabbbbccccddddeeeeffff00001111";
const BENIGN = "### 🔵 Needs a closer look\n\nHuman assessment is needed to evaluate naming consistency in the poller.";

async function withData(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-auto-accept-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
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
  for (const f of ["possible credential leak in logs", "token exposure via the URL", "SQL injection risk", "auth bypass", "the child can escape the sandbox", "arbitrary command execution on the host"]) {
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
  const comment = autoAcceptComment({ prKey: "o/r#7", head: HEAD, followUpUrl: "https://github.com/o/r/issues/9", round: 3, afterRounds: 3 });
  assert(comment.startsWith("nano-assessment: accept 68de21c\n"));
  assertStringIncludes(comment, "https://github.com/o/r/issues/9");
  // The canonical assessment reader recognises it only through the host's decision grant (issue #2045),
  // and the note is the run's own.
  const posted = [{ id: 1, body: comment, login: "op", association: "MEMBER", createdAt: "" }];
  assert(isAssessmentAccepted(posted, HEAD, new Map([[autoAcceptGrantKey("o/r#7", HEAD), HEAD]])));
  assert(!isAssessmentAccepted(posted, HEAD));
  assert(isRunOwnComment(comment));
  assertStringIncludes(comment, AUTO_ACCEPT_NOTE_MARKER);
});

function fakeGithub() {
  const calls: {
    issues: { repo: string; title: string; body: string }[];
    comments: { repo: string; n: number; body: string }[];
    updates: { n: number; body: string }[];
    labelled: number[];
  } = {
    issues: [],
    comments: [],
    updates: [],
    labelled: [],
  };
  const gh: AutoAcceptGithub = {
    async createIssue(repo, issue) {
      calls.issues.push({ repo, ...issue });
      return { number: 900 + calls.issues.length, url: `https://github.com/${repo}/issues/${900 + calls.issues.length}` };
    },
    async comment(repo, n, body) {
      calls.comments.push({ repo, n, body });
    },
    async updateIssueBody(_repo, n, body) {
      calls.updates.push({ n, body });
    },
    async labelFollowUp(_repo, n) {
      calls.labelled.push(n);
    },
    async findIssueByMarker(_repo, marker) {
      const i = calls.issues.findIndex((x) => x.body.includes(marker));
      return i < 0 ? null : { number: 901 + i, url: `https://github.com/o/r/issues/${901 + i}` };
    },
    async hasCommentWithMarker(repo, n, marker) {
      return calls.comments.some((c) => c.repo === repo && c.n === n && c.body.includes(marker));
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

test("#2021 an auto-accept dispatch stamp survives another handler's rolled-back transaction", async () => {
  for (const fails of [false, true]) {
    await withData(async (data) => {
      const { gh } = fakeGithub();
      await seedPr(data);
      await applyAutoAccept(data, gh, ctx);
      await data.table("pull_requests", "pr_key").update("o/r#7", { status: "merged" });
      let other: { done: Promise<void> } | undefined;
      const deps = {
        async start() {
          other = await openRolledBackTx(data);
          if (fails) throw new Error("HTTP 502");
        },
        log() {},
      };
      assertEquals(await pollAutoAcceptFollowUps(data, deps), fails ? 0 : 1);
      await other?.done;
      const row = data.source().db.all<{ d: string | null; n: number | null }>("SELECT dispatched_at AS d, dispatch_attempts AS n FROM auto_accept_decisions")[0];
      assertEquals([row?.d != null, Number(row?.n ?? 0)], fails ? [false, 1] : [true, 0]);
    });
  }
});

for (const hook of ["findIssueByMarker", "createIssue"] as const) {
  test(`PR #2022 review: a foreign tx rolled back during ${hook} loses no auto-accept ledger write`, async () => {
    await withData(async (data) => {
      const { gh } = fakeGithub();
      await seedPr(data);
      let other: { done: Promise<void> } | undefined;
      const inner = gh[hook].bind(gh) as (...a: unknown[]) => Promise<unknown>;
      (gh as unknown as Record<string, unknown>)[hook] = async (...a: unknown[]) => {
        other = await openRolledBackTx(data, 50);
        return inner(...a);
      };
      await applyAutoAccept(data, gh, ctx);
      await other?.done;
      const row = readAutoAcceptDecision(data, ctx.prKey, ctx.head);
      assertEquals([row?.decision, Number(row?.comment_posted), row?.followup_issue != null], ["accept", 1, true]);
      const deferred = data.source().db.all<{ n: number }>("SELECT COUNT(*) AS n FROM deferred_followups")[0];
      assertEquals(Number(deferred?.n), 1);
    });
  });
}

test("PR #2022 review: a candidate stamped only by another handler's rolled-back tx is never dispatched", async () => {
  await withData(async (data) => {
    const { gh } = fakeGithub();
    await seedPr(data);
    await applyAutoAccept(data, gh, ctx);
    await data.table("pull_requests", "pr_key").update("o/r#7", { status: "merged" });
    data.source().db.run("UPDATE auto_accept_decisions SET comment_posted = 0");
    const started: string[] = [];
    let done: Promise<void> = Promise.resolve();
    await new Promise<void>((opened) => {
      done = serialTx(data.open(), async () => {
        data.source().db.run("UPDATE auto_accept_decisions SET comment_posted = 1");
        opened();
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
        throw new Error("rolled back");
      }).catch(() => {});
    });
    const dispatched = await pollAutoAcceptFollowUps(data, { async start(ref: string) { started.push(ref); } });
    await done;
    assertEquals([dispatched, started], [0, []]);
  });
});

test("#1259 auto-accept follow-up already dispatched by another PR's run is retired, never restarted", async () => {
  await withData(async (data) => {
    const { gh } = fakeGithub();
    await seedPr(data);
    await applyAutoAccept(data, gh, ctx);
    // PR A (o/r#7) is unmerged; PR B's run harvests and dispatches the same follow-up issue.
    const now = new Date().toISOString();
    data
      .source()
      .db.run(
        "INSERT INTO followups (pr_key, issue_ref, issue_url, source, parent_ref, depth, policy, status, base_branch, converge, auto_merge, created_at, updated_at) VALUES ('o/r#8','o/r#901','u','linked','o/r#8',1,'dispatch','dispatched','main',1,0,?,?)",
        [now, now],
      );
    const started: string[] = [];
    const deps = {
      async start(ref: string) {
        started.push(ref);
      },
    };
    // Then PR A merges: its harvested follow-up must NOT start again, and is durably retired.
    await data.table("pull_requests", "pr_key").update("o/r#7", { status: "merged" });
    assertEquals(await pollAutoAcceptFollowUps(data, deps), 0);
    assertEquals(started, []);
    const row = readAutoAcceptDecision(data, "o/r#7", HEAD);
    assertEquals(row?.dispatched_at != null, true);
    assertEquals(await pollAutoAcceptFollowUps(data, deps), 0);
    assertEquals(started, []);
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
    // #1359: the ADOPTED (marker-matched) follow-up is (re)labelled so the release gate sees it.
    assertEquals(calls.labelled, [901]);
  });
});

test("#1133 follow-up dispatch: failures back off but are NEVER parked — an outage of any length recovers", async () => {
  await withData(async (data) => {
    const { gh } = fakeGithub();
    await seedPr(data);
    await applyAutoAccept(data, gh, ctx);
    await data.table("pull_requests", "pr_key").update("o/r#7", { status: "merged" });
    const logs: string[] = [];
    let tries = 0;
    let down = true;
    const deps = {
      async start() {
        tries++;
        if (down) throw new Error("boom");
      },
      log: (m: string) => logs.push(m),
    };
    let t = Date.parse("2026-01-01T00:00:00Z");
    for (let i = 0; i < 12; i++) {
      assertEquals(await pollAutoAcceptFollowUps(data, deps, new Date(t)), 0);
      // A pass inside the backoff window does not retry.
      assertEquals(await pollAutoAcceptFollowUps(data, deps, new Date(t + 1000)), 0);
      t += followUpBackoffMs(i + 1);
    }
    assertEquals(tries, 12);
    assertStringIncludes(logs[0], "boom");
    const row = data.source().db.all<{ dispatch_error: string | null }>("SELECT dispatch_error FROM auto_accept_decisions")[0];
    assertEquals(row.dispatch_error, "boom");
    down = false;
    assertEquals(await pollAutoAcceptFollowUps(data, deps, new Date(t)), 1);
    assertEquals(await pollAutoAcceptFollowUps(data, deps, new Date(t + 10 * 3_600_000)), 0);
  });
});

test("#1133 followUpBackoffMs: exponential from one minute, capped at an hour", () => {
  assertEquals([0, 1, 2, 3].map(followUpBackoffMs), [0, 60_000, 120_000, 240_000]);
  assertEquals(followUpBackoffMs(50), 3_600_000);
});

test("#1133 classifier: security PARAPHRASES that name no attack still escalate (sensitive-surface net)", () => {
  for (const f of [
    "The password is written to the public log",
    "Unauthenticated users can read other customers' records",
    "The API key is printed in plaintext",
    "Any user can delete another user's project (missing permission check)",
    "Session cookies are not invalidated on logout",
    "PII is stored unencrypted",
    "Tenant A can see tenant B's jobs (cross-tenant)",
  ]) {
    const c = classifyResidualFindings({ ...base, findings: `${BENIGN}\n${f}` });
    assertEquals([c.decision, c.category], ["escalate", "security"], f);
  }
});

test("#1133 applyAutoAccept: a PENDING accept (comment not posted) is re-classified on redelivery and downgraded when unsafe", async () => {
  for (const change of [
    { failingChecks: 1 },
    { issueTexts: ["nano-scope-in: docs wording"], findings: `${BENIGN}\ndocs wording` },
    { findings: `${BENIGN}\nthe password is logged` },
    { issueTextsUnreadable: true },
  ]) {
    await withData(async (data) => {
      await seedPr(data);
      const { gh, calls } = fakeGithub();
      const failingComment: AutoAcceptGithub = {
        ...gh,
        async comment() {
          throw new Error("comment failed");
        },
      };
      await applyAutoAccept(data, failingComment, ctx).then(
        () => assert(false, "expected failure"),
        () => undefined,
      );
      assertEquals(readAutoAcceptDecision(data, "o/r#7", HEAD)?.decision, "accept");
      const out = await applyAutoAccept(data, gh, { ...ctx, ...change });
      assertEquals(out.decision, "escalate", JSON.stringify(change));
      assertEquals(calls.comments.length, 0);
      const row = readAutoAcceptDecision(data, "o/r#7", HEAD);
      assertEquals([row?.decision, row?.followup_issue], ["escalate", "o/r#901"]);
      assertEquals((await data.table("merges", "id").find({ pr_key: "o/r#7", outcome: "assessment-accepted" })).length, 0);
      // A later safe re-accept reuses the recorded follow-up — no second issue.
      const again = await applyAutoAccept(data, gh, ctx);
      assertEquals([again.decision, again.followUpUrl, calls.issues.length], ["accept", "https://github.com/o/r/issues/901", 1]);
    });
  }
});

test("#1133 applyAutoAccept: a FULLY APPLIED accept is final (redelivery does not re-classify)", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh } = fakeGithub();
    await applyAutoAccept(data, gh, ctx);
    const out = await applyAutoAccept(data, gh, { ...ctx, failingChecks: 1 });
    assertEquals(out.decision, "accept");
  });
});

test("#1133 applyAutoAccept: the follow-up marker scan is bounded by the decision time and a failed scan fails closed", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh, calls } = fakeGithub();
    const seen: string[] = [];
    const failing: AutoAcceptGithub = {
      ...gh,
      async findIssueByMarker(_repo, _marker, since) {
        seen.push(since);
        throw new Error("cannot establish absence");
      },
    };
    await applyAutoAccept(data, failing, ctx).then(
      () => assert(false, "expected failure"),
      () => undefined,
    );
    assertEquals(calls.issues.length, 0);
    const created = readAutoAcceptDecision(data, "o/r#7", HEAD)?.created_at;
    assertEquals(seen, [markerScanSince(created)]);
    assert(Date.parse(seen[0]) < Date.parse(String(created)));
  });
  assertEquals(markerScanSince(null), "1970-01-01T00:00:00.000Z");
});

test("#1133 clearAutoAcceptPolicy: a cleared subject falls back to no per-run override", async () => {
  await withData(async (data) => {
    setAutoAcceptPolicy(data, "o/r#5", 3);
    await clearAutoAcceptPolicy(data, "o/r#5");
    assertEquals(readAutoAcceptPolicy(data, ["o/r#5"]), null);
  });
});

test("#1135 auto-accept policy keys are case-insensitive: upsert, clear and read agree across case variants", async () => {
  await withData(async (data) => {
    setAutoAcceptPolicy(data, "Org/Repo#12", 3);
    await clearAutoAcceptPolicy(data, "org/repo#12");
    assertEquals(readAutoAcceptPolicy(data, ["org/repo#12"]), null);
    setAutoAcceptPolicy(data, "Org/Repo#12", 3);
    setAutoAcceptPolicy(data, "org/repo#12", 0);
    assertEquals(readAutoAcceptPolicy(data, ["ORG/REPO#12"]), 0);
    const rows = data.source().db.all<{ n: number }>("SELECT COUNT(*) AS n FROM auto_accept_policies", []);
    assertEquals(Number(rows[0]?.n), 1);
  });
});

test("#1135 isAdoptableFollowUp: marker possession alone never adopts an issue (provenance + title required)", () => {
  const marker = followUpMarker("o/r#7", HEAD);
  const good = { body: `${marker}\nx`, title: "Follow-up: residual review findings from o/r#7 (abc)", author: "op", authorAssociation: "OWNER" };
  assert(isAdoptableFollowUp(good, marker));
  assert(!isAdoptableFollowUp({ ...good, authorAssociation: "NONE" }, marker), "outsider");
  assert(!isAdoptableFollowUp({ ...good, authorAssociation: "CONTRIBUTOR" }, marker), "contributor");
  assert(!isAdoptableFollowUp({ ...good, author: "evil[bot]" }, marker), "bot");
  assert(!isAdoptableFollowUp({ ...good, author: undefined }, marker), "no author");
  assert(!isAdoptableFollowUp({ ...good, title: "do something else" }, marker), "foreign title");
  assert(!isAdoptableFollowUp({ ...good, body: "no marker" }, marker), "no marker");
});

test("#1135 applyAutoAccept: a pending accept re-classified on a new review body updates the reused follow-up's findings", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh, calls } = fakeGithub();
    const failingComment: AutoAcceptGithub = {
      ...gh,
      async comment() {
        throw new Error("comment lost");
      },
    };
    await applyAutoAccept(data, failingComment, ctx).catch(() => undefined);
    assertEquals(calls.issues.length, 1);
    const newer = `${BENIGN}\nAnother benign wording nit.`;
    await applyAutoAccept(data, gh, { ...ctx, findings: newer });
    assertEquals(calls.issues.length, 1, "no second issue");
    assertEquals(calls.updates.length, 1);
    assertEquals(calls.updates[0]?.n, 901);
    assertStringIncludes(calls.updates[0]?.body ?? "", "Another benign wording nit.");
    // #1359: the REUSED follow-up is (re)labelled too — a pre-upgrade unlabelled one must not bypass the gate.
    assertEquals(calls.labelled, [901]);
    // Once the comment is posted the acceptance is final: no further rewrite.
    await applyAutoAccept(data, gh, { ...ctx, findings: newer });
    assertEquals(calls.updates.length, 1);
  });
});

test("#1359 applyAutoAccept: a REUSED pre-upgrade follow-up (no read-model row) is upserted into deferred_followups", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh } = fakeGithub();
    const failingComment: AutoAcceptGithub = {
      ...gh,
      async comment() {
        throw new Error("comment lost");
      },
    };
    await applyAutoAccept(data, failingComment, ctx).catch(() => undefined);
    // Simulate a pre-upgrade acceptance: the follow-up exists but the read model never saw it.
    data.source().db.run("DELETE FROM deferred_followups", []);
    await applyAutoAccept(data, gh, { ...ctx, findings: `${BENIGN}\nreworded` });
    const rows = await data.table("deferred_followups", "issue_key").find({});
    assertEquals(rows.map((r) => [r.issue_key, r.state]), [["o/r#901", "open"]]);
  });
});

test("#1135 reconcileAcceptCommentPosted: an acceptance comment already on the PR stamps the pending row", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh } = fakeGithub();
    const failingComment: AutoAcceptGithub = {
      ...gh,
      async comment() {
        throw new Error("response lost");
      },
    };
    await applyAutoAccept(data, failingComment, ctx).catch(() => undefined);
    assertEquals(Number(readAutoAcceptDecision(data, "o/r#7", HEAD)?.comment_posted), 0);
    reconcileAcceptCommentPosted(data, "o/r#7", HEAD);
    assertEquals(Number(readAutoAcceptDecision(data, "o/r#7", HEAD)?.comment_posted), 1);
  });
  assertEquals(followUpNumber("o/r#12"), 12);
  assertEquals(followUpNumber(null), null);
});

test("#1135 applyAutoAccept: OVERLAPPING deliveries for one (PR, head) file ONE follow-up and post ONE comment", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh, calls } = fakeGithub();
    // Make the marker lookup yield, so both deliveries would pass it before either issue exists.
    const slow: AutoAcceptGithub = {
      ...gh,
      async findIssueByMarker(repo, marker, since) {
        await new Promise((r) => setTimeout(r, 10));
        return gh.findIssueByMarker(repo, marker, since);
      },
    };
    const [a, b] = await Promise.all([applyAutoAccept(data, slow, ctx), applyAutoAccept(data, slow, ctx)]);
    assertEquals([a.decision, b.decision], ["accept", "accept"]);
    assertEquals(calls.issues.length, 1);
    assertEquals(calls.comments.length, 1);
    assertEquals(a.followUpUrl, b.followUpUrl);
  });
});

test("#1135 withKeyLock: same-key callers are serialized; a rejection releases the lock", async () => {
  const { withKeyLock } = await import("./autoAccept.ts");
  const order: string[] = [];
  const first = withKeyLock("k", async () => {
    order.push("a-start");
    await new Promise((r) => setTimeout(r, 10));
    order.push("a-end");
    throw new Error("boom");
  }).catch(() => "failed");
  const second = withKeyLock("k", async () => {
    order.push("b");
    return "ok";
  });
  assertEquals(await Promise.all([first, second]), ["failed", "ok"]);
  assertEquals(order, ["a-start", "a-end", "b"]);
});

test("#1135 loadMergeProtocolStrict: a missing descriptor or a read failure is null (fail closed), never the default", async () => {
  assertEquals(await loadMergeProtocolStrict("o/r", "", async () => null), null, "missing files");
  assertEquals(
    await loadMergeProtocolStrict("o/r", "", async () => {
      throw new Error("HTTP 401: Bad credentials");
    }),
    null,
    "permanent API error",
  );
  // A TRANSIENT failure propagates so the converge-gate retries it instead of escalating (#1183).
  await assertRejects(() =>
    loadMergeProtocolStrict("o/r", "", async () => {
      throw new Error("HTTP 502");
    }),
  );
  const json = JSON.stringify({ requiredChecks: [{ name: "build" }] });
  const got = await loadMergeProtocolStrict("o/r", "", async (_r, path) => (path.endsWith("merge-protocol.json") ? json : null));
  assertEquals(got?.requiredChecks.map((c) => c.name), ["build"]);
});

test("#1135 autoAcceptWithPolicy: an unreadable merge policy escalates even with a per-run opt-in (never reads checks or accepts)", async () => {
  await withData(async (data) => {
    await seedPr(data);
    let stateReads = 0;
    const out = await autoAcceptWithPolicy(
      // biome-ignore lint/plugin: minimal job-context stub — only `data` is read on this path
      { data } as unknown as Parameters<typeof autoAcceptWithPolicy>[0],
      { prKey: "o/r#7", repo: "o/r", prNumber: 7, head: HEAD, round: 9, reviewBody: BENIGN },
      { token: "", meta: null, issueKeys: [], runPolicy: 1, protocol: null },
      async () => {
        stateReads++;
        return null;
      },
    );
    assertEquals([out?.decision, out?.category], ["escalate", "failing-check"]);
    assertStringIncludes(out?.reason ?? "", "merge policy");
    assertEquals(stateReads, 0);
    const row = readAutoAcceptDecision(data, "o/r#7", HEAD);
    assertEquals([row?.decision, row?.category], ["escalate", "failing-check"], "fail-closed decision is durably recorded");
    assertStringIncludes(row?.reason ?? "", "merge policy");
  });
});

test("#1135 autoAcceptWithPolicy: an explicitly disabled run with an unreadable merge policy records no decision", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const out = await autoAcceptWithPolicy(
      // biome-ignore lint/plugin: minimal job-context stub — only `data` is read on this path
      { data } as unknown as Parameters<typeof autoAcceptWithPolicy>[0],
      { prKey: "o/r#7", repo: "o/r", prNumber: 7, head: HEAD, round: 9, reviewBody: BENIGN },
      { token: "", meta: null, issueKeys: [], runPolicy: 0, protocol: null },
      async () => null,
    );
    assertEquals(out, null);
    assertEquals(readAutoAcceptDecision(data, "o/r#7", HEAD), null);
  });
});

test("#1135 autoAcceptWithPolicy: no per-run opt-in and no readable descriptor means auto-accept is not configured (null, no escalation note)", async () => {
  await withData(async (data) => {
    await seedPr(data);
    let stateReads = 0;
    const out = await autoAcceptWithPolicy(
      // biome-ignore lint/plugin: minimal job-context stub — only `data` is read on this path
      { data } as unknown as Parameters<typeof autoAcceptWithPolicy>[0],
      { prKey: "o/r#7", repo: "o/r", prNumber: 7, head: HEAD, round: 9, reviewBody: BENIGN },
      { token: "", meta: null, issueKeys: [], runPolicy: null, protocol: null },
      async () => {
        stateReads++;
        return null;
      },
    );
    assertEquals(out, null);
    assertEquals(stateReads, 0);
    assertEquals(readAutoAcceptDecision(data, "o/r#7", HEAD), null);
  });
});

test("#1135 applyAutoAccept: a comment that LANDED but whose response was lost is never posted twice (marker dedupe)", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh, calls } = fakeGithub();
    const lostResponse: AutoAcceptGithub = {
      ...gh,
      async comment(repo, n, body) {
        await gh.comment(repo, n, body);
        throw new Error("socket hang up");
      },
    };
    await applyAutoAccept(data, lostResponse, ctx).then(
      () => assert(false, "expected failure"),
      () => undefined,
    );
    assertEquals(calls.comments.length, 1);
    assertStringIncludes(calls.comments[0]?.body ?? "", autoAcceptCommentMarker("o/r#7", HEAD));
    const out = await applyAutoAccept(data, gh, ctx);
    assertEquals(out.decision, "accept");
    assertEquals(calls.comments.length, 1, "no duplicate acceptance comment");
    assertEquals(Number(readAutoAcceptDecision(data, "o/r#7", HEAD)?.comment_posted), 1);
  });
});

test("#1135 applyAutoAccept: an unreadable comment list fails closed (no blind re-post)", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh, calls } = fakeGithub();
    const unreadable: AutoAcceptGithub = {
      ...gh,
      async hasCommentWithMarker() {
        throw new Error("cannot read comments");
      },
    };
    await applyAutoAccept(data, unreadable, ctx).then(
      () => assert(false, "expected failure"),
      () => undefined,
    );
    assertEquals(calls.comments.length, 0);
    assertEquals(Number(readAutoAcceptDecision(data, "o/r#7", HEAD)?.comment_posted), 0);
  });
});

test("#1135 a lost comment stamp does not MISS the follow-up: redelivery stamps it and the merged PR dispatches it exactly once", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh, calls } = fakeGithub();
    const lostResponse: AutoAcceptGithub = {
      ...gh,
      async comment(repo, n, body) {
        await gh.comment(repo, n, body);
        throw new Error("socket hang up");
      },
    };
    await applyAutoAccept(data, lostResponse, ctx).catch(() => undefined);
    const started: string[] = [];
    const deps = {
      async start(ref: string) {
        started.push(ref);
      },
    };
    await data.table("pull_requests", "pr_key").update("o/r#7", { status: "merged" });
    assertEquals(await pollAutoAcceptFollowUps(data, deps), 0, "pending row is not dispatched");
    await applyAutoAccept(data, gh, ctx);
    assertEquals(await pollAutoAcceptFollowUps(data, deps), 1);
    assertEquals(await pollAutoAcceptFollowUps(data, deps), 0);
    await applyAutoAccept(data, gh, ctx);
    assertEquals(await pollAutoAcceptFollowUps(data, deps), 0);
    assertEquals([started, calls.issues.length, calls.comments.length], [["o/r#901"], 1, 1]);
  });
});

test("#1133 loadMergeProtocolStrict: a malformed or unparseable descriptor is null (fail closed), never a vacuous empty-requiredChecks policy", async () => {
  const at = (body: string, path = ".github/merge-protocol.json") =>
    loadMergeProtocolStrict("o/r", "", async (_r, p) => (p === path ? body : null));
  const md = (block: string) => `# Repo\n\n\`\`\`merge-protocol\n${block}\n\`\`\`\n`;
  const malformed: Array<[string, string]> = [
    ["unparseable JSON", "{ not json"],
    ["non-object", "[1,2]"],
    ["requiredChecks missing", JSON.stringify({ land: { method: "gh-merge" } })],
    ["requiredChecks not an array", JSON.stringify({ requiredChecks: "build" })],
    ["requiredChecks empty", JSON.stringify({ requiredChecks: [] })],
    ["entry without a name", JSON.stringify({ requiredChecks: [{ name: "build" }, { acceptedConclusions: ["success"] }] })],
    ["blank entry", JSON.stringify({ requiredChecks: ["build", "  "] })],
    ["non-string acceptedConclusions", JSON.stringify({ requiredChecks: [{ name: "build", acceptedConclusions: [1] }] })],
    ["invalid land.method", JSON.stringify({ requiredChecks: ["build"], land: { method: "yolo" } })],
  ];
  for (const [label, body] of malformed) {
    assertEquals(await at(body), null, `json: ${label}`);
    assertEquals(await at(md(body), "AGENTS.md"), null, `AGENTS.md block: ${label}`);
  }
  // A malformed AGENTS.md block must NOT fall through to a permissive .github descriptor either.
  assertEquals(
    await loadMergeProtocolStrict("o/r", "", async (_r, p) =>
      p === "AGENTS.md" ? md("{ broken") : JSON.stringify({ requiredChecks: ["build"] }),
    ),
    null,
    "malformed AGENTS.md block shadows the json file",
  );
  // The lenient merge-stage parser is unchanged.
  assertEquals(parseMergeProtocol(undefined).requiredChecks, []);
  const ok = await at(md(JSON.stringify({ requiredChecks: ["build", { name: "lint", acceptedConclusions: ["success", "skipped"] }] })), "AGENTS.md");
  assertEquals(ok?.requiredChecks.map((c) => c.name), ["build", "lint"]);
});

test("#1135 readAutoAcceptPolicy: a subject key matches regardless of owner/repo case", async () => {
  await withData(async (data) => {
    setAutoAcceptPolicy(data, "Org/Repo#12", 0);
    assertEquals(readAutoAcceptPolicy(data, ["org/repo#12"]), 0);
  });
});

test("#1135 loadMergeProtocolStrict: a FAILED AGENTS.md read never falls back to the weaker merge-protocol.json", async () => {
  const json = JSON.stringify({ requiredChecks: ["lint"] });
  const got = await loadMergeProtocolStrict("o/r", "", async (_r, p) => {
    if (p === "AGENTS.md") throw new Error("HTTP 401: Bad credentials");
    return json;
  });
  assertEquals(got, null);
  // A transient AGENTS.md failure also never falls back: it rejects (retried by the gate).
  await assertRejects(() =>
    loadMergeProtocolStrict("o/r", "", async (_r, p) => {
      if (p === "AGENTS.md") throw new Error("HTTP 502");
      return json;
    }),
  );
  // A CONFIRMED-absent AGENTS.md (null) still falls back to the json descriptor.
  const ok = await loadMergeProtocolStrict("o/r", "", async (_r, p) => (p === "AGENTS.md" ? null : json));
  assertEquals(ok?.requiredChecks.map((c) => c.name), ["lint"]);
});

test("#1135 isNotFoundMessage: only a gh 404 counts as confirmed absence", async () => {
  const { isNotFoundMessage } = await import("./github.ts");
  assertEquals(isNotFoundMessage("gh: Not Found (HTTP 404)"), true);
  assertEquals(isNotFoundMessage("gh: Server Error (HTTP 502)"), false);
  assertEquals(isNotFoundMessage("error connecting to api.github.com"), false);
});

test("#1135 unreadable-policy escalate cannot overwrite an in-flight acceptance (same per-head lock)", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh } = fakeGithub();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow: AutoAcceptGithub = {
      ...gh,
      async comment(repo, n, body) {
        await gate;
        await gh.comment(repo, n, body);
      },
    };
    const first = applyAutoAccept(data, slow, ctx);
    await new Promise((r) => setTimeout(r, 20));
    const second = autoAcceptWithPolicy(
      // biome-ignore lint/plugin: minimal job-context stub — only `data` is read on this path
      { data } as unknown as Parameters<typeof autoAcceptWithPolicy>[0],
      { prKey: "o/r#7", repo: "o/r", prNumber: 7, head: HEAD, round: 9, reviewBody: BENIGN },
      { token: "", meta: null, issueKeys: [], runPolicy: 1, protocol: null },
    );
    release();
    await first;
    await second;
    const row = readAutoAcceptDecision(data, "o/r#7", HEAD);
    assertEquals([row?.decision, Number(row?.comment_posted)], ["accept", 1]);
  });
});

test("#1135 follow-up dispatch is replay-safe: a lost dispatched_at stamp never relaunches a launched run", async () => {
  await withData(async (data) => {
    const { gh } = fakeGithub();
    await seedPr(data);
    await applyAutoAccept(data, gh, ctx);
    await data.table("pull_requests", "pr_key").update("o/r#7", { status: "merged" });
    let starts = 0;
    let launched = false;
    const deps = {
      async start() {
        starts++;
        launched = true;
        throw new Error("host died before the stamp");
      },
      async launchedSince() {
        return launched;
      },
      log: () => undefined,
    };
    const t = Date.parse("2026-01-01T00:00:00Z");
    assertEquals(await pollAutoAcceptFollowUps(data, deps, new Date(t)), 0);
    assertEquals(await pollAutoAcceptFollowUps(data, deps, new Date(t + 3_600_000)), 1);
    assertEquals(starts, 1);
    assertEquals(await pollAutoAcceptFollowUps(data, deps, new Date(t + 7_200_000)), 0);
  });
});

test("#1135 follow-up dispatch: a review-only PR left at converged dispatches once GitHub reports it merged", async () => {
  await withData(async (data) => {
    const { gh } = fakeGithub();
    await seedPr(data, "converged");
    await applyAutoAccept(data, gh, ctx);
    let merged = false;
    const started: string[] = [];
    const deps = {
      async start(ref: string) {
        started.push(ref);
      },
      async isMerged() {
        return merged;
      },
    };
    assertEquals(await pollAutoAcceptFollowUps(data, deps), 0);
    merged = true;
    assertEquals(await pollAutoAcceptFollowUps(data, deps), 1);
    assertEquals(started, ["o/r#901"]);
  });
});

test("autoAcceptPolicyLockKey: case-variant subjects share one lock (matches NOCASE key column)", async () => {
  const { autoAcceptPolicyLockKey, withKeyLock } = await import("./autoAccept.ts");
  assertEquals(autoAcceptPolicyLockKey("Owner/Repo#1"), autoAcceptPolicyLockKey("owner/repo#1"));
  const order: string[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const a = withKeyLock(autoAcceptPolicyLockKey("Owner/Repo#1"), async () => {
    order.push("a-start");
    await gate;
    order.push("a-end");
  });
  const b = withKeyLock(autoAcceptPolicyLockKey("owner/repo#1"), async () => {
    order.push("b");
  });
  await Promise.resolve();
  release();
  await Promise.all([a, b]);
  assertEquals(order, ["a-start", "a-end", "b"]);
});

// ── Issue #2045: an auto-accept covers only the review body it was decided on ─────────────────────
const SECOND = "### 🔵 Needs a closer look\n\nHuman assessment is needed: the retry loop may double-write on redelivery.";

/** The posted acceptance comments as the gates read them (posted under the operator's own account). */
const asOperator = (comments: { body: string }[]) =>
  comments.map((c, i) => ({ id: i + 1, login: "op", association: "OWNER", body: c.body, createdAt: "2026-01-01T00:00:00Z" }));

/** Drive the REAL converge-gate and merge handlers on `reviewBody`, with only GitHub stubbed. */
async function gateAndMerge(data: DataLayer, comments: { body: string }[], reviewBody: string): Promise<{ blocked: unknown; mergeStatus: unknown; landed: boolean }> {
  const deps = {
    readReview: async () => ({ body: reviewBody, commitId: HEAD }),
    readHeadSha: async () => HEAD,
    readThreads: async () => [],
    readComments: async () => asOperator(comments),
  };
  const job = { variables: { prKey: "o/r#7", repo: "o/r", prNumber: 7 } };
  const saved = { fetch: globalThis.fetch, transport: process.env["NANO_PR_GITHUB_TRANSPORT"], token: process.env["GITHUB_TOKEN"] };
  let landed = false;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "test-token";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (/\/pulls\/7\/merge$/.test(url) && init?.method === "PUT") {
      landed = true;
      return Response.json({ merged: true });
    }
    if (/\/pulls\/7$/.test(url)) return Response.json({ number: 7, state: "open", merged: false, draft: false, mergeable: true, mergeable_state: "clean", head: { sha: HEAD, ref: "f" }, base: { ref: "main" } });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    const { makeHandler: makeGate } = await import("../workers/converge-gate/worker.ts");
    const { makeHandler: makeMerge } = await import("../workers/merge/worker.ts");
    // biome-ignore lint/plugin: minimal job/app stubs over the real data layer
    const gate = await makeGate(deps)(job as never, { data } as never);
    // biome-ignore lint/plugin: minimal job/app stubs over the real data layer
    const merge = (await makeMerge(deps)(job as never, { data } as never)) as Record<string, unknown>;
    return { blocked: gate.convergeBlocked, mergeStatus: merge.mergeStatus, landed };
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.transport === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = saved.transport;
    if (saved.token === undefined) delete process.env["GITHUB_TOKEN"];
    else process.env["GITHUB_TOKEN"] = saved.token;
  }
}

test("#2045: two different closer-look reviews on one commit — the auto-accept of the first clears neither the gate nor the merge for the second", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh, calls } = fakeGithub();
    assertEquals((await applyAutoAccept(data, gh, ctx)).decision, "accept");
    const second = await gateAndMerge(data, calls.comments, SECOND);
    assertEquals(second, { blocked: true, mergeStatus: "blocked", landed: false });
    // The review it covers still converges and lands.
    assertEquals(await gateAndMerge(data, calls.comments, BENIGN), { blocked: false, mergeStatus: "merged", landed: true });
  });
});

test("#2045: the comment alone (no audit row) stays bound to its review, and a legacy unattributed comment is never a human acceptance", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh, calls } = fakeGithub();
    await applyAutoAccept(data, gh, ctx);
    const kind = async (reviewBody: string, bodies = calls.comments) =>
      (await acceptanceFor(asOperator(bodies), HEAD, null, await loadStewardGrants(data, "o/r#7", { reviewBody }))).kind;
    assertEquals([await kind(BENIGN), await kind(SECOND)], ["exact", "none"]);
    // As posted before the fix: no agent attribution.
    const legacy = calls.comments.map((c) => ({ body: c.body.replace("\n<!-- nano-agent -->", "") }));
    assert(legacy[0]?.body !== calls.comments[0]?.body);
    assertEquals([await kind(BENIGN, legacy), await kind(SECOND, legacy)], ["exact", "none"]);
    // A row recorded before the hash existed proves nothing about the current review.
    data.source().db.run("UPDATE auto_accept_decisions SET review_hash = NULL", []);
    assertEquals([await kind(BENIGN), await kind(BENIGN, legacy)], ["none", "none"]);
  });
});

test("#2045 applyAutoAccept: a completed acceptance is not replayed for, or re-bound to, a different review", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh, calls } = fakeGithub();
    await applyAutoAccept(data, gh, ctx);
    const before = readAutoAcceptDecision(data, "o/r#7", HEAD);
    const out = await applyAutoAccept(data, gh, { ...ctx, findings: SECOND });
    assertEquals([out.decision, out.category], ["escalate", "other-review"]);
    assertEquals(readAutoAcceptDecision(data, "o/r#7", HEAD), before);
    assertEquals([calls.issues.length, calls.comments.length], [1, 1]);
    const rows = (await data.table("merges", "id").find({ pr_key: "o/r#7" })).filter((r) => r.outcome === "assessment-accepted");
    assertEquals(rows.length, 1);
  });
});

test("#2045: an identical-diff carry never clears a different review, nor carries a record without a hash", async () => {
  await withData(async (data) => {
    await seedPr(data);
    const { gh, calls } = fakeGithub();
    await applyAutoAccept(data, gh, ctx);
    const next = "1234567890abcdef1234567890abcdef12345678";
    const sameDiff = { prSideDiff: async () => new Map([["a.ts", "@@ -1 +1 @@\n-a\n+b"]]), mergeOnly: async () => true };
    const kind = async (reviewBody: string) =>
      (await acceptanceFor(asOperator(calls.comments), next, sameDiff, await loadStewardGrants(data, "o/r#7", { reviewBody }))).kind;
    assertEquals([await kind(BENIGN), await kind(SECOND)], ["carried", "none"]);
    data.source().db.run("UPDATE auto_accept_decisions SET review_hash = NULL", []);
    assertEquals(await kind(BENIGN), "none");
  });
});

/** Accept BENIGN, but lose the response of the comment post; `landed` says whether the comment reached the PR. */
async function pendingAccept(data: DataLayer, landed: boolean) {
  await seedPr(data);
  const { gh, calls } = fakeGithub();
  const lost: AutoAcceptGithub = {
    ...gh,
    async comment(repo, n, body) {
      if (landed) await gh.comment(repo, n, body);
      throw new Error("socket hang up");
    },
  };
  await assertRejects(() => applyAutoAccept(data, lost, ctx));
  const row = readAutoAcceptDecision(data, "o/r#7", HEAD);
  assertEquals([row?.decision, Number(row?.comment_posted)], ["accept", 0]);
  return { gh, calls, hash: row?.review_hash };
}

/** The unreadable-policy delivery: the other writer of the decision row. */
const unreadablePolicy = (data: DataLayer, gh: AutoAcceptGithub, reviewBody: string) =>
  autoAcceptWithPolicy(
    // biome-ignore lint/plugin: minimal job-context stub — only `data` is read on this path
    { data } as unknown as Parameters<typeof autoAcceptWithPolicy>[0],
    { prKey: "o/r#7", repo: "o/r", prNumber: 7, head: HEAD, round: 9, reviewBody },
    { token: "", meta: null, issueKeys: [], runPolicy: 1, protocol: null },
    async () => null,
    gh,
  );

for (const failClosedFirst of [false, true]) {
  test(`#2045: a landed acceptance comment whose response was lost is never re-bound to a different review${failClosedFirst ? " (after an unreadable-policy delivery)" : ""}`, async () => {
    await withData(async (data) => {
      const { gh, calls, hash } = await pendingAccept(data, true);
      if (failClosedFirst) assertEquals((await unreadablePolicy(data, gh, SECOND))?.decision, "escalate");
      const out = await applyAutoAccept(data, gh, { ...ctx, findings: SECOND });
      assertEquals([out.decision, out.category], ["escalate", "other-review"]);
      const row = readAutoAcceptDecision(data, "o/r#7", HEAD);
      assertEquals([row?.decision, Number(row?.comment_posted), row?.review_hash], ["accept", 1, hash]);
      assertEquals([calls.issues.length, calls.comments.length, calls.updates.length], [1, 1, 0]);
      assertEquals((await gateAndMerge(data, calls.comments, SECOND)).landed, false);
    });
  });
}

test("#2045: a pending acceptance whose comment never landed is re-classified for the current review", async () => {
  await withData(async (data) => {
    const { gh, calls, hash } = await pendingAccept(data, false);
    assertEquals((await applyAutoAccept(data, gh, { ...ctx, findings: SECOND })).decision, "accept");
    assert(readAutoAcceptDecision(data, "o/r#7", HEAD)?.review_hash !== hash);
    assertEquals([calls.issues.length, calls.comments.length, calls.updates.length], [1, 1, 1]);
  });
});

test("#2045: unreadable comments leave a pending acceptance untouched in both writers", async () => {
  await withData(async (data) => {
    const { gh } = await pendingAccept(data, true);
    const before = readAutoAcceptDecision(data, "o/r#7", HEAD);
    const unreadable: AutoAcceptGithub = { ...gh, hasCommentWithMarker: () => Promise.reject(new Error("cannot read comments")) };
    await assertRejects(() => applyAutoAccept(data, unreadable, { ...ctx, findings: SECOND }));
    assertEquals((await unreadablePolicy(data, unreadable, SECOND))?.decision, "escalate");
    assertEquals(readAutoAcceptDecision(data, "o/r#7", HEAD), before);
  });
});
