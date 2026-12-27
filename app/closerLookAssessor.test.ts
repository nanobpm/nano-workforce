// Issue #1398: the closer-look assessor — accept files the follow-up and posts the acceptance; a
// send-back hands the loop a narrow instruction; security escalates; the send-back cap escalates.
import { rejects } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { readCloserLook } from "./closerLook.ts";
import { loadStewardGrants } from "./closerLookSteward.ts";
import { DEFERRED_LABEL } from "./deferredFollowUp.ts";
import { parseReviewHead } from "./reviewWait.ts";
import {
  type AssessorGithub,
  applyAssessment,
  assessorAcceptComment,
  assessorGateStep,
  CLOSER_LOOK_SEND_BACK_CAP,
  countSendBacks,
  decideOutcome,
  listAssessments,
  normaliseAssessment,
  readAssessment,
  recordAssessment,
} from "./closerLookAssessor.ts";
import { acceptanceFor, assessmentAcceptor, assessmentHeadFromQuestion, auditRowCoversReview, reviewBodyHash, reviewBoundCarriedAuditLine } from "./humanAssessment.ts";
import { closerLookAssessorEnabled, parseMergeProtocol } from "./mergeProtocol.ts";
import { isRunOwnComment } from "./operatorFeedback.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const PR = "o/r#7";
const HEAD = "abcdef0123456789abcdef0123456789abcdef01";
const VERDICT = "### 🔵 Needs a closer look\n\nThe retry loop may double-write on redelivery.";

async function withData(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-closer-look-assessor-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    // The merge audit (`merges`) references the PR row, as in production.
    await app.db.table("pull_requests", "pr_key").insert({ pr_key: PR, repo: "o/r", number: 7, url: "https://github.com/o/r/pull/7", status: "waiting_merge", merge_requested: 1, created_at: "t", updated_at: "t" });
    await fn(app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

function fakeGithub(opts: { unreadable?: boolean } = {}) {
  const issues: Array<{ repo: string; title: string; body: string; labels: string[] }> = [];
  const comments: Array<{ repo: string; number: number; body: string }> = [];
  const labels: string[] = [];
  const labelled: number[] = [];
  const gh: AssessorGithub = {
    ensureLabel: async (_repo, label) => {
      labels.push(label.name);
    },
    labelFollowUp: async (_repo, number) => {
      labelled.push(number);
    },
    createIssue: async (repo, issue) => {
      issues.push({ repo, ...issue });
      return { number: 100 + issues.length, url: `https://github.com/${repo}/issues/${100 + issues.length}` };
    },
    comment: async (repo, number, body) => {
      comments.push({ repo, number, body });
    },
    findIssueByMarker: async (repo, marker) => {
      if (opts.unreadable) throw new Error("unreadable");
      const i = issues.findIndex((x) => x.repo === repo && x.body.includes(marker));
      return i < 0 ? null : { number: 101 + i, url: `https://github.com/${repo}/issues/${101 + i}` };
    },
    hasCommentWithMarker: async (repo, number, marker) => {
      if (opts.unreadable) throw new Error("unreadable");
      return comments.some((c) => c.repo === repo && c.number === number && c.body.includes(marker));
    },
  };
  return { gh, issues, comments, labels, labelled };
}

const ctx = (head: string, raw: Parameters<typeof normaliseAssessment>[0]) => ({ prKey: PR, repo: "o/r", prNumber: 7, head, verdict: VERDICT, raw });

test("accept: files a deferred-from-review follow-up and posts a gate-readable acceptance comment", async () => {
  await withData(async (data) => {
    const { gh, issues, comments } = fakeGithub();
    const out = await applyAssessment(
      data,
      gh,
      ctx(HEAD, { decision: "accept", category: "performance", reason: "Bounded cost; an optimisation.", followUpTitle: "perf: cache lookup", followUpBody: "Cache it later." }),
    );
    assertEquals(out.convergeBlocked, false);
    assertEquals(out.assessorDecision, "accept");
    assertEquals(issues.length, 1);
    assertEquals(issues[0].labels, [DEFERRED_LABEL]);
    assertEquals(issues[0].title, "perf: cache lookup");
    assertEquals(comments.length, 1);
    const body = comments[0].body;
    assert(body.startsWith(`nano-assessment: accept ${HEAD.slice(0, 7)} — Bounded cost; an optimisation. Follow-up: https://github.com/o/r/issues/101`));
    // The converge-gate's acceptance reader matches it (as the operator account), and it is never feedback.
    // Agent-attributed text alone grants nothing; the host-recorded assessment row is the grant.
    const opComment = [{ id: 1, login: "op", association: "OWNER", body, createdAt: "2026-01-01T00:00:00Z" }];
    assertEquals(assessmentAcceptor(opComment, HEAD), null);
    assertEquals(assessmentAcceptor(opComment, HEAD, await loadStewardGrants(data, PR, { head: HEAD, reviewBody: VERDICT })), "op");
    assert(isRunOwnComment(body));
    const rec = listAssessments(data, PR);
    assertEquals(rec.length, 1);
    assertEquals(rec[0].followUpUrl, "https://github.com/o/r/issues/101");
    assertEquals(rec[0].commentPosted, true);
    // A redelivery neither files a second follow-up nor posts a second comment.
    await applyAssessment(data, gh, ctx(HEAD, { decision: "accept", category: "performance", reason: "Bounded cost; an optimisation." }));
    assertEquals(issues.length, 1);
    assertEquals(comments.length, 1);
  });
});

test("accept: records the filed follow-up in the deferred_followups read model (Deferred page/badge)", async () => {
  await withData(async (data) => {
    const { gh, labels } = fakeGithub();
    const raw = { decision: "accept", category: "performance", reason: "Bounded cost.", followUpTitle: "perf: cache lookup" } as const;
    await applyAssessment(data, gh, ctx(HEAD, raw));
    // A redelivery reuses the issue and must not add a second row.
    await applyAssessment(data, gh, ctx(HEAD, raw));
    assertEquals(labels, [DEFERRED_LABEL]);
    const rows = data.source().db.all<Record<string, unknown>>("SELECT repo, issue_number, issue_url, title, source_pr_url, source_sha7 FROM deferred_followups_open", []);
    assertEquals(rows.length, 1);
    assertEquals({ ...rows[0] }, {
      repo: "o/r",
      issue_number: 101,
      issue_url: "https://github.com/o/r/issues/101",
      title: "perf: cache lookup",
      source_pr_url: "https://github.com/o/r/pull/7",
      source_sha7: HEAD.slice(0, 7),
    });
  });
});

test("accept: records an assessor-attributed assessment-accepted merge-audit row, once per head", async () => {
  await withData(async (data) => {
    const { gh } = fakeGithub();
    const raw = { decision: "accept", category: "performance", reason: "Bounded cost." } as const;
    await applyAssessment(data, gh, ctx(HEAD, raw));
    await applyAssessment(data, gh, ctx(HEAD, raw));
    const rows = (await data.table("merges", "id").find({ pr_key: PR })).filter((r) => r.outcome === "assessment-accepted");
    assertEquals(rows.length, 1);
    assertEquals(rows[0].method, "closer-look-assessor");
    assertEquals(parseReviewHead(String(rows[0].detail)), HEAD);
    assert(!String(rows[0].detail).includes("human"));
  });
});

test("send-back: gives the loop a narrow, ack-only instruction and records it", async () => {
  await withData(async (data) => {
    const { gh, issues, comments } = fakeGithub();
    const out = await applyAssessment(data, gh, ctx(HEAD, { decision: "send-back", category: "durability", reason: "double write", instruction: "Make the insert idempotent and add a redelivery test." }));
    assertEquals(out.convergeBlocked, true);
    assertEquals(out.convergeAckOnly, true);
    assertStringIncludes(out.operatorFeedbackBrief, "Fix EXACTLY this");
    assertStringIncludes(out.operatorFeedbackBrief, "Make the insert idempotent and add a redelivery test.");
    assertEquals(issues.length + comments.length, 0);
    assertEquals(countSendBacks(data, PR), 1);
  });
});

test("security: escalates to a human with the analysis, even when the agent tried to accept", async () => {
  await withData(async (data) => {
    const { gh, issues, comments } = fakeGithub();
    const out = await applyAssessment(data, gh, ctx(HEAD, { decision: "accept", category: "security", reason: "Session cookie scope widened to the parent domain." }));
    assertEquals(out.convergeBlocked, true);
    assertEquals(out.convergeAckOnly, false);
    assertStringIncludes(out.convergeBlockReason, "SECURITY");
    assertStringIncludes(out.convergeBlockReason, "Session cookie scope widened");
    // The reason is a canonical assessment question (the steward / marker resume recognise its head).
    assertEquals(assessmentHeadFromQuestion(out.convergeBlockReason), HEAD);
    assertEquals(issues.length + comments.length, 0);
    // One human escalation per head: the closer-look record dedupes a same-head re-entry.
    assertEquals(readCloserLook(data, PR)?.phase, "escalated");
    assertEquals(listAssessments(data, PR)[0].decision, "escalate");
  });
});

test("cap: a send-back beyond the cap escalates to a human", async () => {
  await withData(async (data) => {
    const { gh } = fakeGithub();
    const send = { decision: "send-back", category: "correctness", reason: "r", instruction: "fix it" };
    for (let i = 0; i < CLOSER_LOOK_SEND_BACK_CAP; i++) {
      const out = await applyAssessment(data, gh, ctx(`${i}`.repeat(7) + HEAD.slice(7), send));
      assertEquals(out.assessorDecision, "send-back");
    }
    const third = await applyAssessment(data, gh, ctx(HEAD, send));
    assertEquals(third.assessorDecision, "escalate");
    assertEquals(third.convergeAckOnly, false);
    assertStringIncludes(third.convergeBlockReason, "cap");
    // A redelivery of an earlier send-back's head does not count itself against the cap.
    assertEquals(countSendBacks(data, PR, "0000000" + HEAD.slice(7)), 1);
  });
});

test("budget: a send-back with the ack-retry budget exhausted becomes the canonical assessor escalation", async () => {
  await withData(async (data) => {
    const { gh, issues, comments } = fakeGithub();
    const send = { decision: "send-back", category: "correctness", reason: "r", instruction: "fix it" };
    const out = await applyAssessment(data, gh, { ...ctx(HEAD, send), retryBudgetExhausted: true });
    assertEquals(out.assessorDecision, "escalate");
    assertEquals(out.convergeAckOnly, false);
    assertEquals(out.operatorFeedbackBrief, "");
    // The canonical question: a `nano-assessment: accept <sha>` comment resumes the human task.
    assertEquals(assessmentHeadFromQuestion(out.convergeBlockReason), HEAD);
    assertStringIncludes(out.convergeBlockReason, "retry budget");
    // One escalation per head: a same-head re-entry parks instead of re-raising.
    assertEquals(readCloserLook(data, PR)?.phase, "escalated");
    assertEquals(listAssessments(data, PR)[0].decision, "escalate");
    assertEquals(countSendBacks(data, PR), 0);
    assertEquals(issues.length + comments.length, 0);
  });
});

test("budget: an accept is unaffected by an exhausted ack-retry budget", async () => {
  await withData(async (data) => {
    const { gh } = fakeGithub();
    const out = await applyAssessment(data, gh, { ...ctx(HEAD, { decision: "accept", category: "performance", reason: "Bounded." }), retryBudgetExhausted: true });
    assertEquals(out.assessorDecision, "accept");
  });
});

test("normalise: unknown decision, instruction-less send-back and reason-less accept fail closed", () => {
  assertEquals(normaliseAssessment({ decision: "done" }).decision, "escalate");
  assertEquals(normaliseAssessment({ decision: "send-back", reason: "x" }).decision, "escalate");
  assertEquals(normaliseAssessment({ decision: "accept" }).decision, "escalate");
  assertEquals(normaliseAssessment({ decision: "Send_Back", instruction: "fix" }).decision, "send-back");
  assertEquals(decideOutcome(normaliseAssessment({ decision: "send-back", category: "Injection", instruction: "x" }), 0), { action: "escalate", why: "security" });
});

test("gate step and the per-repo switch: off restores the human path; an assessed head goes to a human", () => {
  assertEquals(assessorGateStep({ enabled: false, assessedThisHead: false }), "off");
  assertEquals(assessorGateStep({ enabled: true, assessedThisHead: true }), "assessed");
  assertEquals(assessorGateStep({ enabled: true, assessedThisHead: false }), "assess");
  assertEquals(closerLookAssessorEnabled(parseMergeProtocol({})), true);
  assertEquals(closerLookAssessorEnabled(parseMergeProtocol({ closerLookAssessor: true })), true);
  assertEquals(closerLookAssessorEnabled(parseMergeProtocol({ closerLookAssessor: false })), false);
});

test("accept: a lost write response is reconciled from the remote markers, never repeated", async () => {
  await withData(async (data) => {
    const { gh, issues, comments, labelled } = fakeGithub();
    const raw = { decision: "accept", category: "performance", reason: "Bounded cost." };
    // Both writes land on GitHub but their responses are lost (the job fails after each).
    const lossy: AssessorGithub = {
      ...gh,
      createIssue: async (repo, issue) => {
        await gh.createIssue(repo, issue);
        throw new Error("response lost");
      },
    };
    await rejects(applyAssessment(data, lossy, ctx(HEAD, raw)));
    assertEquals(issues.length, 1);
    const lossyComment: AssessorGithub = {
      ...gh,
      comment: async (repo, n, body) => {
        await gh.comment(repo, n, body);
        throw new Error("response lost");
      },
    };
    await rejects(applyAssessment(data, lossyComment, ctx(HEAD, raw)));
    assertEquals(comments.length, 1);
    // Redelivery adopts the filed issue and the posted comment; nothing is written twice.
    const out = await applyAssessment(data, gh, ctx(HEAD, raw));
    // The adopted issue is (re)labelled so the release gate's label-filtered list can see it; the
    // pending redelivery re-applies the (idempotent) label on its stored-URL reuse path.
    assertEquals(labelled, [101, 101]);
    assertEquals(out.followUpUrl, "https://github.com/o/r/issues/101");
    assertEquals(issues.length, 1);
    assertEquals(comments.length, 1);
    assertEquals(readAssessment(data, PR, HEAD)?.commentPosted, true);
  });
});

test("accept: an unreadable marker lookup fails closed (no write)", async () => {
  await withData(async (data) => {
    const { gh, issues, comments } = fakeGithub({ unreadable: true });
    await rejects(applyAssessment(data, gh, ctx(HEAD, { decision: "accept", category: "perf", reason: "ok" })));
    assertEquals(issues.length, 0);
    assertEquals(comments.length, 0);
  });
});

test("accept: overlapping deliveries for one (PR, head) file one follow-up and one comment", async () => {
  await withData(async (data) => {
    const { gh, issues, comments } = fakeGithub();
    const raw = { decision: "accept", category: "performance", reason: "Bounded cost." };
    await Promise.all([applyAssessment(data, gh, ctx(HEAD, raw)), applyAssessment(data, gh, ctx(HEAD, raw))]);
    assertEquals(issues.length, 1);
    assertEquals(comments.length, 1);
  });
});

test("security is screened host-side: a mislabelled category cannot carry a security concern past the veto", () => {
  const ok = { decision: "accept", category: "correctness", reason: "a trade-off", followUpTitle: "t", followUpBody: "b" };
  assertEquals(decideOutcome(normaliseAssessment(ok), 0), { action: "accept" });
  // Each assessor-authored field, and the reviewer's verdict, is screened.
  for (const field of ["reason", "followUpTitle", "followUpBody"] as const) {
    const a = normaliseAssessment({ ...ok, [field]: "Unauthenticated users can read other customers' records" });
    assertEquals(decideOutcome(a, 0), { action: "escalate", why: "security" }, field);
  }
  const sendBack = normaliseAssessment({ decision: "send-back", category: "validation", instruction: "stop the token leaking into logs" });
  assertEquals(decideOutcome(sendBack, 0), { action: "escalate", why: "security" });
  assertEquals(decideOutcome(normaliseAssessment(ok), 0, CLOSER_LOOK_SEND_BACK_CAP, "The password is written to the log"), { action: "escalate", why: "security" });
});

test("a missing category fails closed to a human for accept and send-back", () => {
  assertEquals(decideOutcome(normaliseAssessment({ decision: "accept", reason: "a trade-off" }), 0), { action: "escalate", why: "assessor" });
  assertEquals(decideOutcome(normaliseAssessment({ decision: "send-back", instruction: "add a test" }), 0), { action: "escalate", why: "assessor" });
});

test("apply: an accept whose reason names a security surface escalates and files nothing", async () => {
  await withData(async (data) => {
    let writes = 0;
    const gh: AssessorGithub = {
      ensureLabel: async () => {},
      labelFollowUp: async () => {
        writes++;
      },
      createIssue: async () => {
        writes++;
        return { number: 1, url: "https://example.com/i/1" };
      },
      comment: async () => {
        writes++;
      },
      findIssueByMarker: async () => null,
      hasCommentWithMarker: async () => false,
    };
    const r = await applyAssessment(data, gh, {
      prKey: PR,
      repo: "o/r",
      prNumber: 7,
      head: HEAD,
      verdict: VERDICT,
      raw: { decision: "accept", category: "correctness", reason: "Unauthenticated users can read other customers' records" },
    });
    assertEquals(r.assessorDecision, "escalate");
    assertEquals(r.convergeBlocked, true);
    assertEquals(writes, 0);
  });
});

test("decideOutcome: a security-category variant (e.g. `auth`) on an accept escalates via the term screen", () => {
  for (const category of ["auth", "oauth-token", "csrf"]) {
    const a = normaliseAssessment({ decision: "accept", category, reason: "looks fine" });
    assertEquals(decideOutcome(a, 0).action, "escalate", category);
  }
});

test("sandbox escape / host command execution is a security concern for accept and send-back", () => {
  const ok = { decision: "accept", category: "correctness", reason: "a trade-off", followUpTitle: "t", followUpBody: "b" };
  const verdicts = [
    "The child process can escape the sandbox and execute arbitrary commands on the host",
    "container escape via the mounted socket",
    "allows remote code execution",
    "a jailbreak of the worker isolation",
  ];
  for (const v of verdicts) {
    assertEquals(decideOutcome(normaliseAssessment(ok), 0, CLOSER_LOOK_SEND_BACK_CAP, v), { action: "escalate", why: "security" }, v);
    assertEquals(decideOutcome(normaliseAssessment({ ...ok, reason: v }), 0), { action: "escalate", why: "security" }, v);
    const sb = normaliseAssessment({ decision: "send-back", category: "correctness", instruction: `fix: ${v}` });
    assertEquals(decideOutcome(sb, 0), { action: "escalate", why: "security" }, v);
  }
});

test("accept: a pending pre-upgrade acceptance with a stored follow-up URL is labelled and surfaced on redelivery", async () => {
  await withData(async (data) => {
    const { gh, issues, labelled } = fakeGithub();
    recordAssessment(data, { prKey: PR, head: HEAD, decision: "accept", category: "performance", reason: "Bounded cost.", instruction: null, followUpUrl: "https://github.com/o/r/issues/55", commentPosted: false, reviewHash: null });
    await applyAssessment(data, gh, ctx(HEAD, { decision: "accept", category: "performance", reason: "Bounded cost.", followUpTitle: "perf: cache lookup" }));
    assertEquals(issues.length, 0);
    assertEquals(labelled, [55]);
    const rows = data.source().db.all<{ issue_number: number; issue_url: string }>("SELECT issue_number, issue_url FROM deferred_followups_open", []);
    assertEquals(rows.map((r) => [r.issue_number, r.issue_url]), [[55, "https://github.com/o/r/issues/55"]]);
  });
});

test("accept: an unfinished accept row (follow-up or comment not yet done) is never honoured as a grant (#1524)", async () => {
  await withData(async (data) => {
    const raw = { decision: "accept", category: "performance", reason: "Bounded cost." } as const;
    const body = assessorAcceptComment({ prKey: PR, head: HEAD, reason: "ok", followUpUrl: "https://github.com/o/r/issues/1" });
    const opComment = [{ id: 1, login: "op", association: "OWNER", body, createdAt: "2026-01-01T00:00:00Z" }];
    // Filing the follow-up fails: the pending accept row must not grant.
    const failIssue = { ...fakeGithub().gh, createIssue: async () => Promise.reject(new Error("boom")) };
    await rejects(applyAssessment(data, failIssue, ctx(HEAD, raw)));
    assertEquals(readAssessment(data, PR, HEAD)?.decision, "accept");
    assertEquals(assessmentAcceptor(opComment, HEAD, await loadStewardGrants(data, PR, { head: HEAD, reviewBody: VERDICT })), null);
    // Follow-up filed but the acceptance comment fails: still no grant.
    const failComment = { ...fakeGithub().gh, comment: async () => Promise.reject(new Error("boom")) };
    await rejects(applyAssessment(data, failComment, ctx(HEAD, raw)));
    assert(readAssessment(data, PR, HEAD)?.followUpUrl);
    assertEquals(assessmentAcceptor(opComment, HEAD, await loadStewardGrants(data, PR, { head: HEAD, reviewBody: VERDICT })), null);
    // Completed: the grant is issued.
    await applyAssessment(data, fakeGithub().gh, ctx(HEAD, raw));
    assertEquals(assessmentAcceptor(opComment, HEAD, await loadStewardGrants(data, PR, { head: HEAD, reviewBody: VERDICT })), "op");
  });
});

const NEWER = "### 🔵 Needs a closer look\n\nA different concern: the cache is never invalidated.";
const ACCEPT = { decision: "accept", category: "performance", reason: "Bounded cost." } as const;
const asOp = (body: string) => [{ id: 1, login: "op", association: "OWNER", body, createdAt: "2026-01-01T00:00:00Z" }];

test("#1994: an assessor acceptance binds to the assessed review body — a second closer-look review on the same commit is not cleared", async () => {
  await withData(async (data) => {
    const { gh, comments } = fakeGithub();
    await applyAssessment(data, gh, ctx(HEAD, ACCEPT));
    const kind = async (current: { head: string; reviewBody: string } | null, body = comments[0].body) =>
      (await acceptanceFor(asOp(body), HEAD, null, await loadStewardGrants(data, PR, current))).kind;
    assertEquals(await kind({ head: HEAD, reviewBody: VERDICT }), "exact");
    assertEquals(await kind({ head: HEAD, reviewBody: NEWER }), "none");
    assertEquals(await kind(null), "none", "no current review: fail closed");
    // Copying the assessor's marker with the NEWER review's hash grants nothing: the host row is the binding.
    assertEquals(await kind({ head: HEAD, reviewBody: NEWER }, `${comments[0].body}\n[review ${reviewBodyHash(NEWER)}]`), "none");
    // A pre-#1994 row (no hash) fails closed for the current head.
    data.source().db.run("UPDATE closer_look_assessments SET review_hash = NULL");
    assertEquals(await kind({ head: HEAD, reviewBody: VERDICT }), "none");
  });
});

test("#1994: a human acceptance that quotes an older assessor comment still clears the gate", async () => {
  await withData(async (data) => {
    const { gh, comments } = fakeGithub();
    await applyAssessment(data, gh, ctx(HEAD, ACCEPT));
    const quoted = comments[0].body.split("\n").map((l) => `> ${l}`).join("\n");
    const human = asOp(`nano-assessment: accept ${HEAD.slice(0, 7)}\n\n${quoted}`);
    const grants = await loadStewardGrants(data, PR, { head: HEAD, reviewBody: NEWER });
    assertEquals(await acceptanceFor(human, HEAD, null, grants), { kind: "exact", acceptor: "op" });
  });
});

test("#1994: the merge-audit row carries the review binding as its trailing token", async () => {
  await withData(async (data) => {
    // Agent-supplied text ahead of the token cannot spoof a binding.
    await applyAssessment(data, fakeGithub().gh, ctx(HEAD, { ...ACCEPT, category: `perf [review ${reviewBodyHash(NEWER)}]` }));
    const row = (await data.table("merges", "id").find({ pr_key: PR })).find((r) => r.method === "closer-look-assessor");
    assert(row);
    assertEquals(auditRowCoversReview("closer-look-assessor", String(row.detail), VERDICT), true);
    assertEquals(auditRowCoversReview("closer-look-assessor", String(row.detail), NEWER), false);
    assertEquals(auditRowCoversReview("closer-look-assessor", `accepted ${HEAD}`, VERDICT), false);
  });
});

test("#1994: a later delivery for a different review never re-binds a recorded acceptance", async () => {
  await withData(async (data) => {
    const { gh } = fakeGithub();
    await applyAssessment(data, gh, ctx(HEAD, ACCEPT));
    await applyAssessment(data, gh, { ...ctx(HEAD, ACCEPT), verdict: NEWER });
    assertEquals(readAssessment(data, PR, HEAD)?.reviewHash, reviewBodyHash(VERDICT));
    const rows = (await data.table("merges", "id").find({ pr_key: PR })).filter((r) => r.method === "closer-look-assessor");
    assertEquals(rows.map((r) => auditRowCoversReview("closer-look-assessor", String(r.detail), NEWER)), [false]);
  });
});

test("#1994: an assessor carry comment read back is never an (unbound human) acceptance", async () => {
  await withData(async (data) => {
    const { gh, comments } = fakeGithub();
    await applyAssessment(data, gh, ctx(HEAD, ACCEPT));
    const HEAD2 = "1234567890abcdef1234567890abcdef12345678";
    const reader = { prSideDiff: async () => new Map([["a.ts", "@@ -1 +1 @@\n-a\n+b"]]), mergeOnly: async () => true };
    const carried = await acceptanceFor(asOp(comments[0].body), HEAD2, reader, await loadStewardGrants(data, PR, { head: HEAD2, reviewBody: VERDICT }));
    assert(carried.kind === "carried" && carried.method === "closer-look-assessor");
    assertEquals(carried.marker, reviewBoundCarriedAuditLine("closer-look-assessor", HEAD2, HEAD));
    // Read back without the original assessor grant binding, the carry comment grants nothing.
    const grants = await loadStewardGrants(data, PR, { head: HEAD2, reviewBody: NEWER });
    assertEquals((await acceptanceFor(asOp(carried.marker), HEAD2, reader, grants)).kind, "none");
    assertEquals((await acceptanceFor(asOp(carried.marker), HEAD2, null, grants)).kind, "none");
  });
});

test("#1994: a delivery on a head whose accept row is unbound (legacy) or bound to another review goes to a human and never re-binds it", async () => {
  const url = "https://github.com/o/r/issues/55";
  const other = reviewBodyHash("### 🔵 Needs a closer look\n\nAn older concern.");
  const sendBack = { decision: "send-back", category: "correctness", reason: "Stale cache.", instruction: "Invalidate the cache." } as const;
  for (const reviewHash of [null, other]) {
    for (const [followUpUrl, commentPosted] of [[null, false], [url, false], [url, true]] as const) {
      for (const raw of [ACCEPT, sendBack]) {
        await withData(async (data) => {
          const label = JSON.stringify({ reviewHash, followUpUrl, commentPosted, decision: raw.decision });
          const { gh, issues, comments, labelled } = fakeGithub();
          recordAssessment(data, { prKey: PR, head: HEAD, decision: "accept", category: "performance", reason: "Bounded cost.", instruction: null, followUpUrl, commentPosted, reviewHash });
          const before = readAssessment(data, PR, HEAD);
          for (let delivery = 0; delivery < 2; delivery++) {
            const r = await applyAssessment(data, gh, { ...ctx(HEAD, raw), verdict: NEWER });
            assertEquals([r.assessorDecision, r.convergeBlocked, r.convergeAckOnly], ["escalate", true, false], label);
          }
          assertEquals(readAssessment(data, PR, HEAD), before, label);
          assertEquals([issues.length, comments.length], [0, 0], label);
          // A pending row's stored follow-up is still surfaced: the release gate must see it.
          assertEquals([...new Set(labelled)], followUpUrl !== null && !commentPosted ? [55] : [], label);
          assertEquals((await data.table("merges", "id").find({ pr_key: PR })).length, 0, label);
          assertEquals((await loadStewardGrants(data, PR, { head: HEAD, reviewBody: NEWER })).size, 0, label);
        });
      }
    }
  }
});

test("#1994: an unreadable assessment table fails the delivery before any effect (never reads as 'no prior row')", async () => {
  await withData(async (data) => {
    const { gh, issues, comments, labelled } = fakeGithub();
    await applyAssessment(data, gh, ctx(HEAD, ACCEPT));
    const before = readAssessment(data, PR, HEAD);
    const db = data.source().db;
    const all = db.all.bind(db);
    db.all = ((sql: string, params?: unknown[]) => {
      if (sql.includes("FROM closer_look_assessments")) throw new Error("database is locked");
      return all(sql, params as never);
    }) as typeof db.all;
    const issuesBefore = issues.length;
    const commentsBefore = comments.length;
    try {
      await rejects(applyAssessment(data, gh, { ...ctx(HEAD, ACCEPT), verdict: NEWER }), /database is locked/);
      assertEquals(listAssessments(data, PR), []);
    } finally {
      db.all = all as typeof db.all;
    }
    assertEquals(readAssessment(data, PR, HEAD), before);
    assertEquals([issues.length, comments.length, labelled.length], [issuesBefore, commentsBefore, 0]);
  });
});
