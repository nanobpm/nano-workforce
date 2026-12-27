// Issue #1699: the ONE idempotent assessment-acceptance action across the convergence and merge parks.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type AcceptAssessmentIo, type AssessmentTask, acceptAssessment, sameFullSha } from "./assessmentAcceptance.ts";
import { assessmentQuestion } from "./humanAssessment.ts";
import type { IssueComment } from "./issuePrLink.ts";

const HEAD = "abcdef1234567890abcdef1234567890abcdef12";
const OTHER = "1234567abcdef1234567abcdef1234567abcdef1";
const PR = "o/r#7";
const VERDICT = "🔵 Needs a closer look";

interface World {
  task: AssessmentTask | null;
  head: string;
  /** A head to switch to right after a marker write (a concurrent push). */
  headAfterPost?: string;
  review: { body: string; commitId: string | null };
  threads: { isResolved: boolean }[];
  comments: IssueComment[];
  posterAssociation: string;
  completions: { completionId: number; acceptor: string; elementId: string | null; variables: Record<string, unknown> }[];
  posts: string[];
  /** Fail the next completion (e.g. a transient engine error). */
  completeFails?: boolean;
  /** Throw from the next completion, after a racing poller resume recorded its own acceptance. */
  completeThrowsAfterRace?: boolean;
}

function world(elementId: string, over: Partial<World> = {}): World {
  return {
    task: {
      elementId,
      question: assessmentQuestion({ repo: "o/r", prNumber: 7, head: HEAD, verdict: "Needs a closer look" }),
      subjectKey: PR,
      processInstanceKey: "42",
    },
    head: HEAD,
    review: { body: VERDICT, commitId: HEAD },
    threads: [{ isResolved: true }],
    comments: [],
    posterAssociation: "OWNER",
    completions: [],
    posts: [],
    ...over,
  };
}

function io(w: World): AcceptAssessmentIo {
  return {
    openTask: async () => w.task,
    priorAcceptance: async () => w.completions[0] ?? null,
    prHead: async () => w.head,
    latestReview: async () => w.review,
    threads: async () => w.threads,
    comments: async () => [...w.comments],
    postComment: async (_r, _n, body) => {
      w.posts.push(body);
      w.comments.push({ id: 100 + w.posts.length, body, login: "jwulf", association: w.posterAssociation, createdAt: new Date().toISOString() });
      if (w.headAfterPost) w.head = w.headAfterPost;
      return true;
    },
    complete: async (_k, t, variables, acceptor) => {
      if (w.completeThrowsAfterRace) {
        w.completeThrowsAfterRace = false;
        w.completions.push({ completionId: 77, acceptor, elementId: t.elementId, variables: { answer: "accept", assessmentHead: w.head, assessmentPrKey: PR } });
        w.task = null;
        throw new Error("user task already completed");
      }
      if (w.completeFails) {
        w.completeFails = false;
        return { ok: false, reason: "engine unavailable" };
      }
      const c = { completionId: w.completions.length + 1, acceptor, elementId: t.elementId, variables };
      w.completions.push(c);
      w.task = null;
      return { ok: true, completionId: c.completionId };
    },
  };
}

const input = { userTaskKey: "9", prKey: PR, expectedHead: HEAD, rationale: "reviewed the parser change; safe", actor: "jwulf" };

describe("acceptAssessment (issue #1699)", () => {
  it("convergence park: posts ONLY the sha marker, keeps the rationale on the completion, resumes to the gate (no fix round)", async () => {
    const w = world("wait-answer");
    const r = await acceptAssessment(io(w), input);
    assert.ok(r.ok);
    assert.equal(r.outcome, "accepted");
    assert.equal(r.workflow, "convergence");
    assert.equal(r.gateAdvanced, true);
    assert.deepEqual(w.posts, [`nano-assessment: accept ${HEAD}`]);
    assert.equal(w.completions.length, 1);
    assert.equal(w.completions[0].acceptor, "jwulf");
    assert.equal(w.completions[0].variables.answer, "accept");
    assert.equal(w.completions[0].variables.assessmentResume, true, "routes back to the converge-gate, never a fix round");
    assert.equal(w.completions[0].variables.assessmentRationale, input.rationale);
    assert.ok(!w.posts[0].includes("parser"), "the rationale is not in the marker comment");
  });

  it("merge park: resumes with the plain accept answer", async () => {
    const w = world("wait-merge-answer");
    const r = await acceptAssessment(io(w), input);
    assert.ok(r.ok);
    assert.equal(r.workflow, "merge");
    assert.equal(w.completions[0].variables.answer, "accept");
    assert.equal(w.completions[0].variables.assessmentResume, undefined);
  });

  it("issue #1189: an unauthorized (or unverifiable) caller is refused before the marker is posted", async () => {
    for (const refusal of [
      { status: 403 as const, error: "forbidden" },
      { status: 409 as const, error: "cannot verify task ownership: no open completable task" },
    ]) {
      const w = world("wait-answer");
      const r = await acceptAssessment({ ...io(w), authorize: async () => refusal }, input);
      assert.ok(!r.ok);
      assert.equal(r.status, refusal.status);
      assert.deepEqual(w.posts, [], "no GitHub marker before authorization");
      assert.equal(w.completions.length, 0);
    }
  });

  it("issue #1189: a completed-acceptance replay stays read-only and needs no task authorization", async () => {
    const w = world("wait-answer");
    assert.ok((await acceptAssessment(io(w), input)).ok);
    w.task = world("wait-answer").task; // stale projection; the engine task is gone
    const again = await acceptAssessment({ ...io(w), authorize: async () => ({ status: 409, error: "unverifiable" }) }, input);
    assert.ok(again.ok);
    assert.equal(again.outcome, "already-accepted");
    assert.equal(w.posts.length, 1);
  });

  it("concurrent head change before the write: refuses without a marker or a completion", async () => {
    const w = world("wait-answer", { head: OTHER });
    const r = await acceptAssessment(io(w), input);
    assert.ok(!r.ok);
    assert.equal(r.status, 409);
    assert.deepEqual(w.posts, []);
    assert.equal(w.completions.length, 0);
  });

  it("concurrent head change after the marker write: does not resume (the marker names the old head only)", async () => {
    const w = world("wait-answer", { headAfterPost: OTHER });
    const r = await acceptAssessment(io(w), input);
    assert.ok(!r.ok);
    assert.equal(r.status, 409);
    assert.equal(r.markerPosted, true);
    assert.equal(w.completions.length, 0);
  });

  it("redelivery after the marker write: reuses the marker, completes once", async () => {
    const w = world("wait-answer", { completeFails: true });
    const first = await acceptAssessment(io(w), input);
    assert.ok(!first.ok);
    assert.equal(w.posts.length, 1);
    const second = await acceptAssessment(io(w), input);
    assert.ok(second.ok);
    assert.equal(second.outcome, "accepted");
    assert.equal(second.markerPosted, false);
    assert.equal(w.posts.length, 1, "no duplicate marker");
    assert.equal(w.completions.length, 1);
  });

  it("same-head repeat: reports already-accepted without a second marker or completion", async () => {
    const w = world("wait-answer");
    const first = await acceptAssessment(io(w), input);
    assert.ok(first.ok);
    const again = await acceptAssessment(io(w), input);
    assert.ok(again.ok);
    assert.equal(again.outcome, "already-accepted");
    assert.equal(again.gateAdvanced, true);
    assert.equal(w.posts.length, 1);
    assert.equal(w.completions.length, 1);
  });

  it("stale projection after a completed acceptance: replays the ledger record without re-validating GitHub", async () => {
    const w = world("wait-answer");
    const first = await acceptAssessment(io(w), input);
    assert.ok(first.ok);
    // The projection's best-effort delete failed: the task still looks open, and GitHub is down / moved on.
    w.task = world("wait-answer").task;
    w.head = OTHER;
    const again = await acceptAssessment({ ...io(w), prHead: async () => null, latestReview: async () => null }, input);
    assert.ok(again.ok);
    assert.equal(again.outcome, "already-accepted");
    assert.equal(again.completionId, first.completionId);
    assert.equal(w.posts.length, 1);
    assert.equal(w.completions.length, 1);
  });

  it("the poller completing the task between the ledger read and openTask replays, not 404", async () => {
    const w = world("wait-answer");
    const r = await acceptAssessment(
      {
        ...io(w),
        openTask: async () => {
          w.completions.push({ completionId: 8, acceptor: "jwulf", elementId: "wait-answer", variables: { answer: "accept", assessmentHead: HEAD, assessmentPrKey: PR } });
          w.task = null;
          return null;
        },
      },
      input,
    );
    assert.ok(r.ok);
    assert.equal(r.outcome, "already-accepted");
    assert.equal(r.completionId, 8);
    assert.equal(w.posts.length, 0);
  });

  it("no task and no recorded acceptance is a 404", async () => {
    const r = await acceptAssessment(io(world("wait-answer", { task: null })), input);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.status, 404);
  });

  it("the poller's marker resume winning the race is reported, not duplicated", async () => {
    const w = world("wait-merge-answer");
    const r = await acceptAssessment(
      {
        ...io(w),
        complete: async () => {
          w.completions.push({ completionId: 5, acceptor: "jwulf", elementId: "wait-merge-answer", variables: { answer: "accept", assessmentHead: HEAD, assessmentPrKey: PR } });
          w.task = null;
          return { ok: false, reason: "no open completable task" };
        },
      },
      input,
    );
    assert.ok(r.ok);
    assert.equal(r.outcome, "already-accepted");
    assert.equal(r.completionId, 5);
  });

  it("refuses a verdict that is not assessment-only (open thread)", async () => {
    const w = world("wait-answer", { threads: [{ isResolved: false }] });
    const r = await acceptAssessment(io(w), input);
    assert.ok(!r.ok);
    assert.equal(r.status, 409);
    assert.deepEqual(w.posts, []);
  });

  it("refuses a stale (not head-current) review", async () => {
    const r = await acceptAssessment(io(world("wait-answer", { review: { body: VERDICT, commitId: OTHER } })), input);
    assert.ok(!r.ok);
    assert.equal(r.status, 409);
  });

  it("refuses a task parked on a different head", async () => {
    const r = await acceptAssessment(io(world("wait-answer")), { ...input, expectedHead: OTHER });
    assert.ok(!r.ok);
    assert.equal(r.status, 409);
  });

  it("refuses an untrusted posting account (its marker does not count)", async () => {
    const w = world("wait-answer", { posterAssociation: "CONTRIBUTOR" });
    const r = await acceptAssessment(io(w), input);
    assert.ok(!r.ok);
    assert.equal(r.status, 403);
    assert.equal(w.completions.length, 0);
  });

  it("refuses a bot or steward actor and a missing rationale", async () => {
    const w = world("wait-answer");
    for (const actor of ["dependabot[bot]", "escalation-steward", "escalation-steward:5460103"]) {
      const r = await acceptAssessment(io(w), { ...input, actor });
      assert.ok(!r.ok);
      assert.equal(r.status, 403);
    }
    const r = await acceptAssessment(io(w), { ...input, rationale: " " });
    assert.ok(!r.ok);
    assert.equal(r.status, 400);
  });

  it("refuses a non-assessment task and a foreign PR", async () => {
    const r1 = await acceptAssessment(io(world("feature-escalation")), input);
    assert.ok(!r1.ok);
    assert.equal(r1.status, 409);
    const r2 = await acceptAssessment(io(world("wait-answer")), { ...input, prKey: "o/r#8" });
    assert.ok(!r2.ok);
    assert.equal(r2.status, 409);
  });

  it("a thrown completion that lost the race to the poller is reconciled, not a failure", async () => {
    const w = world("wait-answer", { completeThrowsAfterRace: true });
    const r = await acceptAssessment(io(w), input);
    assert.ok(r.ok);
    assert.equal(r.outcome, "already-accepted");
    assert.equal(r.completionId, 77);
  });

  it("a thrown completion with no recorded acceptance is rethrown", async () => {
    const w = world("wait-answer");
    await assert.rejects(acceptAssessment({ ...io(w), complete: async () => { throw new Error("engine down"); } }, input), /engine down/);
  });

  it("replay validates the recorded PR, head and workflow, and returns the RECORDED head", async () => {
    const bound = { answer: "accept", assessmentHead: HEAD, assessmentPrKey: PR };
    const prior = (elementId: string | null, variables: Record<string, unknown>) => world("wait-answer", { task: null, completions: [{ completionId: 3, acceptor: "jwulf", elementId, variables }] });
    const ok = await acceptAssessment(io(prior("wait-answer", bound)), input);
    assert.ok(ok.ok);
    assert.equal(ok.head, HEAD, "the recorded full head, not the caller's prefix");
    assert.equal(ok.workflow, "convergence");
    for (const [label, w] of [
      ["other head", prior("wait-answer", { ...bound, assessmentHead: OTHER })],
      ["other PR", prior("wait-answer", { ...bound, assessmentPrKey: "o/r#8" })],
      ["unbound accept", prior("wait-answer", { answer: "accept" })],
      ["not an assessment park", prior("some-other-task", bound)],
    ] as const) {
      const r = await acceptAssessment(io(w), input);
      assert.ok(!r.ok, label);
      assert.equal(r.status, 409, label);
    }
  });

  // Issue #1725: an abbreviated expectedHead is refused — heads compare exactly, never by prefix.
  it("refuses an abbreviated expectedHead (full 40/64-char sha required), writes nothing", async () => {
    for (const short of [HEAD.slice(0, 7), HEAD.slice(0, 12), HEAD.slice(0, 39)]) {
      const w = world("wait-answer");
      const r = await acceptAssessment(io(w), { ...input, expectedHead: short });
      assert.ok(!r.ok, short);
      assert.equal(r.status, 400, short);
      assert.deepEqual(w.posts, [], "no marker for an abbreviated head");
      assert.equal(w.completions.length, 0);
    }
  });

  it("accepts an uppercase full expectedHead (case-insensitive exact match)", async () => {
    const r = await acceptAssessment(io(world("wait-answer")), { ...input, expectedHead: HEAD.toUpperCase() });
    assert.ok(r.ok);
  });

  it("re-reads the live head after the marker write and refuses on a push in between", async () => {
    const w = world("wait-answer");
    let reads = 0;
    const r = await acceptAssessment({ ...io(w), prHead: async () => (++reads === 1 ? HEAD : OTHER) }, input);
    assert.equal(reads, 2, "the head is read again (uncached) after the marker write");
    assert.ok(!r.ok);
    assert.equal(r.status, 409);
    assert.equal(w.completions.length, 0, "the park is not resumed");
  });

  it("sameFullSha: exact full-sha equality only", () => {
    assert.ok(sameFullSha(HEAD, HEAD.toUpperCase()));
    assert.ok(!sameFullSha(HEAD, HEAD.slice(0, 7)));
    assert.ok(!sameFullSha(HEAD.slice(0, 7), HEAD.slice(0, 7)));
    assert.ok(!sameFullSha(HEAD, OTHER));
    assert.ok(sameFullSha("a".repeat(64), "A".repeat(64)));
  });
});
