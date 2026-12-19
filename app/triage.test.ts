// Issue #1157: the issue-triage process (resources/processes/issue-triage.bpmn) and its domain core
// (app/triage.ts). Unit tests for the pure helpers, then testkit flow tests driving the REAL app
// workers (GitHub stubbed through the `setTriageGithubFactory` seam; the decision worker stubbed with
// `decision` answers) through every branch of the decision gateway and the rest of the process:
// confident complete → video → approve (posted), confidently missing → deterministic request →
// author reply → re-triage, low confidence → draft agent → reply timeout (stale), refused answer →
// draft agent → review reject → re-record with feedback, and each SLA boundary (failed).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { assert, assertEquals, assertRejects } from "#test-assert";
import type { JobHandler } from "@nanobpm/urban";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated } from "#test-boot";
import type { IssueComment } from "./issuePrLink.ts";
import { isoDurationToMs } from "./reviewWait.ts";
import {
  DEFAULT_TRIAGE_REPLY_TIMEOUT,
  fetchTriageState,
  TriageAlreadyRunningError,
  triageJobOwner,
  fencedTriageUpdate,
  videoAssetName,
  videoBrief,
  findAuthorReply,
  missingFromDecision,
  isComplete,
  pollTriageReplies,
  postVideo,
  postVideoComment,
  recordVerdict,
  recordVideo,
  setTriageStatus,
  type TriageTrackedRow,
  toEffectiveTriageView,
  requestInfo,
  requestInfoComment,
  setTriageGithubFactory,
  startTriage,
  TRIAGE_COMMENT_MARKER,
  TRIAGE_CONFIDENCE,
  TRIAGE_QUESTIONS,
  TRIAGE_REVIEW_ELEMENT,
  type TriageGithub,
  parseTriageIssue,
  triageDecisionState,
  triageReplyTimeout,
  triageReviewQuestion,
  triageRuns,
  triageTracking,
} from "./triage.ts";
import { commitRunCancellation, recordRunCancellation } from "./runTerminal.ts";
import { userTaskKindLabel } from "./userTasks.ts";
import { prefilledKeys } from "../test/inboxContext.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const ISSUE = "acme/widgets#42";

// ── Pure helpers ─────────────────────────────────────────────────────────────────────────────────

test("isComplete: only a true verdict is complete — an unreadable one asks the author", () => {
  assertEquals(isComplete(true), true);
  assertEquals(isComplete("true"), true);
  assertEquals(isComplete(false), false);
  assertEquals(isComplete(undefined), false);
  assertEquals(isComplete("yes"), false);
});

test("triageReplyTimeout: validated ISO duration, defaulting to P7D", () => {
  assertEquals(triageReplyTimeout(undefined), DEFAULT_TRIAGE_REPLY_TIMEOUT);
  assertEquals(triageReplyTimeout("PT1H"), "PT1H");
  assertEquals(triageReplyTimeout("soon"), DEFAULT_TRIAGE_REPLY_TIMEOUT);
});

const c = (login: string, createdAt: string, body = "here you go", id = 1): IssueComment => ({ id, login, createdAt, body, association: "NONE" });

test("findAuthorReply: the author's first comment at/after the request, never a bot or the app's own", () => {
  const since = "2026-12-01T10:00:00Z";
  const comments = [
    c("alice", "2026-12-01T09:00:00Z", "old", 1),
    c("alice", "2026-12-01T10:05:00Z", `${TRIAGE_COMMENT_MARKER}\nour request`, 2),
    c("github-actions[bot]", "2026-12-01T10:06:00Z", "bot", 3),
    c("mallory", "2026-12-01T10:07:00Z", "not the author", 4),
    c("Alice", "2026-12-01T10:08:00Z", "v1.2 on macOS", 5),
  ];
  assertEquals(findAuthorReply(comments, "alice", since)?.id, 5);
  assertEquals(findAuthorReply(comments.slice(0, 4), "alice", since), null);
  // Unknown author: any non-bot human counts.
  assertEquals(findAuthorReply(comments, null, since)?.id, 4);
});

test("comment bodies carry the marker, the questions and the video", () => {
  const ask = requestInfoComment("alice", "- Which version?");
  assert(ask.startsWith(TRIAGE_COMMENT_MARKER) && ask.includes("@alice") && ask.includes("- Which version?"));
  assert(requestInfoComment(null, null).includes("Steps to reproduce"), "a generic fallback when the agent gave none");
  const post = postVideoComment("https://x/v.mp4", "Reproduced.");
  assert(post.startsWith(TRIAGE_COMMENT_MARKER) && post.includes("https://x/v.mp4") && post.includes("Reproduced."));
});

test("the review task is a surfaced Tasks-inbox kind with a decision context", () => {
  assertEquals(userTaskKindLabel(TRIAGE_REVIEW_ELEMENT), "Triage video review");
  const q = triageReviewQuestion({ triage_key: ISSUE, video_url: "https://x/v.mp4", video_summary: "s", video_attempts: 2, review_feedback: "louder" });
  assert(q.includes("attempt 2") && q.includes("https://x/v.mp4") && q.includes("louder"));
});

test("the BPMN races the author reply against a timer on an event-based gateway", () => {
  const xml = readFileSync(resolve(APP_ROOT, "resources/processes/issue-triage.bpmn"), "utf8");
  assert(xml.includes('<bpmn:eventBasedGateway id="gw-reply"'));
  assert(xml.includes('sourceRef="gw-reply" targetRef="wait-reply"') && xml.includes('sourceRef="gw-reply" targetRef="wait-reply-timeout"'));
  assert(xml.includes("=replyTimeout"));
  assert(xml.includes('sourceRef="wait-reply" targetRef="fetch"'), "a reply re-triages (re-reads the issue)");
  assert(xml.includes('sourceRef="gw-review" targetRef="mark-recording"'), "a rejection re-records");
});

test("the completeness check is a decision task whose questions match the app's request lines", () => {
  const xml = readFileSync(resolve(APP_ROOT, "resources/processes/issue-triage.bpmn"), "utf8");
  const assess = xml.slice(xml.indexOf('<bpmn:serviceTask id="assess"'), xml.indexOf("</bpmn:serviceTask>", xml.indexOf('<bpmn:serviceTask id="assess"')));
  assert(assess.includes('<zeebe:property name="io.nanobpm.agentTask.protocol" value="decide" />'), "--auto coding workers skip it");
  assert(assess.includes('resourceId="prompts/triage-assess.json"'));
  const prompt: unknown = JSON.parse(readFileSync(resolve(APP_ROOT, "resources/prompts/triage-assess.json"), "utf8"));
  assert(prompt !== null && typeof prompt === "object" && "questions" in prompt && prompt.questions !== null && typeof prompt.questions === "object");
  assertEquals(Object.keys(prompt.questions).sort(), Object.keys(TRIAGE_QUESTIONS).sort(), "no drift between the decision prompt and the request lines");
  // The gateway thresholds are the app's TRIAGE_CONFIDENCE, for every question.
  for (const q of Object.keys(TRIAGE_QUESTIONS)) assert(xml.includes(`decision.answers.${q}.confidence &gt;= ${TRIAGE_CONFIDENCE}`), q);
});

const answer = (choice: string | null, confidence: number | null) => ({ type: "choice", choice, confidence });
function decisionOf(r: [string | null, number | null], e: [string | null, number | null], v: [string | null, number | null]) {
  return {
    model: "github-copilot/gpt-6-luna-decisions",
    attempts: 1,
    answers: { has_repro_steps: answer(...r), has_expected_vs_actual: answer(...e), has_version_env: answer(...v) },
  };
}

test("missingFromDecision: deterministic lines only when every answer is a confident yes/no", () => {
  const yes: [string, number] = ["yes", 0.95];
  const no: [string, number] = ["no", 0.9];
  assertEquals(missingFromDecision(decisionOf(yes, yes, yes)), null, "complete");
  assertEquals(missingFromDecision(decisionOf(yes, no, no)), `${TRIAGE_QUESTIONS.has_expected_vs_actual}\n${TRIAGE_QUESTIONS.has_version_env}`);
  assertEquals(missingFromDecision(decisionOf(yes, no, no)), missingFromDecision(decisionOf(yes, no, no)), "same every time");
  assertEquals(missingFromDecision(decisionOf(yes, ["no", 0.5], no)), null, "a hesitant answer → the draft agent");
  assertEquals(missingFromDecision(decisionOf(yes, [null, null], no)), null, "a refused answer → the draft agent");
  assertEquals(missingFromDecision(null), null);
  assertEquals(missingFromDecision({ answers: {} }), null);
});

test("triageDecisionState: title, body and human comments; never bots or the app's own comments", () => {
  const state = triageDecisionState({ author: "alice", title: "Save 500s", body: "Click save." }, [
    c("alice", "2026-12-01T10:00:00Z", "v1.2", 1),
    c("ci[bot]", "2026-12-01T10:01:00Z", "bot noise", 2),
    c("jwulf", "2026-12-01T10:02:00Z", `${TRIAGE_COMMENT_MARKER}\nplease add`, 3),
  ]);
  assert(state.includes("# Save 500s") && state.includes("Click save.") && state.includes("v1.2"));
  assert(!state.includes("bot noise") && !state.includes("please add"));
});

// ── Flow tests (testkit) ─────────────────────────────────────────────────────────────────────────

interface Stub {
  github: TriageGithub;
  comments: IssueComment[];
  posted: string[];
}

function stubGithub(): Stub {
  const s: Stub = {
    comments: [],
    posted: [],
    github: {
      issue: async () => ({ author: "alice", title: "Save button 500s", body: "Clicking Save returns a 500." }),
      comment: async (_repo, _n, body) => {
        s.posted.push(body);
        // Posted comments are visible to later reads (as GitHub would), so marker-based retries work.
        s.comments.push({ id: s.posted.length, login: "alice", body, association: "OWNER", createdAt: new Date().toISOString() });
        return `https://github.com/acme/widgets/issues/42#issuecomment-${s.posted.length}`;
      },
      listComments: async () => s.comments,
      defaultBranch: async () => "main",
    },
  };
  return s;
}

const apps: TestApp[] = [];
const dirs: string[] = [];
const restores: (() => void)[] = [];
after(async () => {
  for (const r of restores) r();
  for (const a of apps) await a.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function boot(): Promise<{ app: TestApp; stub: Stub }> {
  const dir = mkdtempSync(join(tmpdir(), "nwf-triage-"));
  dirs.push(dir);
  const app = await bootPreMigrated(APP_ROOT, {
    env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}`, NANO_PR_GITHUB_TRANSPORT: "token", GITHUB_TOKEN: "" },
  });
  apps.push(app);
  const stub = stubGithub();
  restores.push(setTriageGithubFactory(() => stub.github));
  return { app, stub };
}

/** Register an agent whose N-th call returns `results[N]` (the last one repeats); records each job's
 *  `appendPrompt` so a test can assert what context the agent was handed. */
async function agent(app: TestApp, jobType: string, results: Record<string, unknown>[], prompts: string[]): Promise<void> {
  let i = 0;
  const handler: JobHandler = async (job) => {
    prompts.push(String(job.variables.appendPrompt ?? ""));
    const r = results[Math.min(i, results.length - 1)] ?? {};
    i += 1;
    return r;
  };
  await app.engine.registerWorker(jobType, handler);
}

async function start(app: TestApp, extra: Record<string, unknown> = {}): Promise<string> {
  assert(app.api, "the app exposes its OpenAPI operations");
  const res = await app.api.call<{ processInstanceKey: string; triageKey: string }>("startTriage", { body: { issue: ISSUE, ...extra } });
  assertEquals(res.status, 200, res.text);
  assertEquals(res.body.triageKey, ISSUE);
  return res.body.processInstanceKey;
}

async function reviewTask(app: TestApp): Promise<string | undefined> {
  const tasks = await app.engine.searchUserTasks({ state: "CREATED" });
  return tasks.find((t) => t.elementId === TRIAGE_REVIEW_ELEMENT)?.userTaskKey;
}

async function state(app: TestApp, key: string): Promise<string | undefined> {
  const [pi] = await app.engine.searchProcessInstances({ processInstanceKeys: [key] });
  return pi?.state;
}

const VIDEO = { videoUrl: "https://github.com/acme/widgets/releases/download/triage-videos/issue-42-before.mp4", videoSummary: "Reproduced the 500." };
const YES: [string, number] = ["yes", 0.93];
const NO: [string, number] = ["no", 0.91];
const COMPLETE = { decision: decisionOf(YES, YES, YES) };

/** Register the stubbed decision worker (the `--protocol decide` worker's contract: it reads the
 *  `decisionState` and writes the answers to `decision`), recording each state it was asked about. */
async function decide(app: TestApp, results: Record<string, unknown>[], states: string[]): Promise<void> {
  let i = 0;
  const handler: JobHandler = async (job) => {
    states.push(String(job.variables.decisionState ?? ""));
    const r = results[Math.min(i, results.length - 1)] ?? {};
    i += 1;
    return r;
  };
  await app.engine.registerWorker("senior:triage-assess", handler);
}

test("flow: confident complete → narrated video → reviewer approves → posted (no draft agent)", async () => {
  const { app, stub } = await boot();
  const states: string[] = [];
  const draftPrompts: string[] = [];
  const videoPrompts: string[] = [];
  await decide(app, [COMPLETE], states);
  await agent(app, "senior:triage", [{ complete: false }], draftPrompts);
  await agent(app, "senior:triage-video", [VIDEO], videoPrompts);
  const key = await start(app);
  await app.settle();

  assert(states[0]?.includes("Clicking Save returns a 500."), "the decision is made on the issue text");
  assertEquals(draftPrompts.length, 0, "a confident decision needs no coding agent");
  assert(videoPrompts[0]?.match(/issue-42-before-\d{17}\.mp4/), "the video agent is told where to publish");
  const row = await triageRuns(app.db).get(ISSUE);
  assertEquals(row?.status, "awaiting_review");
  assertEquals(row?.video_url, VIDEO.videoUrl);
  assertEquals(stub.posted.length, 0, "nothing is posted before a human approves");

  const task = await reviewTask(app);
  assert(task, "the review task is open");
  await app.engine.completeUserTask(task, { reviewDecision: "approve" });
  await app.settle();

  assertEquals(stub.posted.length, 1);
  assert(stub.posted[0]?.includes(VIDEO.videoUrl));
  assertEquals((await triageRuns(app.db).get(ISSUE))?.status, "posted");
  assertEquals(await state(app, key), "COMPLETED");

  assert(app.api);
  const status = await app.api.call<{ status: string; videoUrl: string }>("getTriage", { query: { issue: ISSUE } });
  assertEquals(status.status, 200);
  assertEquals(status.body.status, "posted");
  const all = await app.api.call<{ runs: unknown[] }>("getTriage");
  assertEquals(all.body.runs.length, 1);
});

test("flow: confidently missing → deterministic request (no agent) → author reply re-triages", async () => {
  const { app, stub } = await boot();
  const states: string[] = [];
  const draftPrompts: string[] = [];
  await decide(app, [{ decision: decisionOf(YES, YES, NO) }, COMPLETE], states);
  await agent(app, "senior:triage", [{ complete: false }], draftPrompts);
  await agent(app, "senior:triage-video", [VIDEO], []);
  const key = await start(app);
  await app.settle();

  const row = await triageRuns(app.db).get(ISSUE);
  assertEquals(row?.status, "awaiting_author");
  assertEquals(row?.issue_author, "alice");
  assertEquals(draftPrompts.length, 0, "the request is built by a plain worker");
  assertEquals(stub.posted.length, 1);
  assert(stub.posted[0]?.endsWith(requestInfoComment("alice", TRIAGE_QUESTIONS.has_version_env ?? "")), "exactly the missing item");

  // No reply yet: the poller publishes nothing.
  assertEquals(await pollTriageReplies(app.db, app.engine, stub.github), 0);
  // The author replies (after the request) — the poller correlates it exactly once.
  stub.comments.push({ id: 9, login: "alice", body: "v2.3.1 on Linux", association: "NONE", createdAt: new Date(Date.now() + 60_000).toISOString() });
  const sent: { correlationKey?: string }[] = [];
  const realPublish = app.engine.publishMessage.bind(app.engine);
  app.engine.publishMessage = async (m) => {
    sent.push(m);
    return realPublish(m);
  };
  assertEquals(await pollTriageReplies(app.db, app.engine, stub.github), 1);
  app.engine.publishMessage = realPublish;
  // Correlated by the per-run id, never the shared issue key: a superseded run's stale subscription
  // (cancel + restart) can never receive the new run's reply.
  const runId = (await triageRuns(app.db).get(ISSUE))?.run_id;
  assert(runId, "the run carries an ownership id");
  assertEquals(sent.map((m) => m.correlationKey), [runId]);
  assertEquals(await pollTriageReplies(app.db, app.engine, stub.github), 0, "never published twice for one reply");
  await app.settle();

  assertEquals(states.length, 2, "re-triaged");
  assert(states[1]?.includes("v2.3.1 on Linux"), "the reply is part of the new decision state");
  const after1 = await triageRuns(app.db).get(ISSUE);
  assertEquals(after1?.reply_count, 1);
  assertEquals(after1?.status, "awaiting_review");
  assertEquals(await state(app, key), "ACTIVE");
});

test("flow: low confidence → draft agent asks → no reply before the timeout → run ends stale", async () => {
  const { app, stub } = await boot();
  const draftPrompts: string[] = [];
  await decide(app, [{ decision: decisionOf(YES, ["no", 0.55], NO) }], []);
  await agent(app, "senior:triage", [{ complete: false, missing: "- Which browser shows the 500?" }], draftPrompts);
  await agent(app, "senior:triage-video", [VIDEO], []);
  // A per-run reply timeout keeps the virtual-clock advance short (the default is P7D).
  const key = await start(app, { replyTimeout: "PT5M" });
  await app.settle();
  assertEquals(draftPrompts.length, 1, "a hesitant answer goes to the coding agent");
  assert(draftPrompts[0]?.includes(ISSUE), "the draft agent is told which issue");
  assertEquals(stub.posted.length, 1);
  assert(stub.posted[0]?.includes("- Which browser shows the 500?"), "the agent's drafted questions are posted");
  assertEquals((await triageRuns(app.db).get(ISSUE))?.status, "awaiting_author");
  await app.advanceTime(isoDurationToMs("PT4M", "PT4M"));
  assertEquals((await triageRuns(app.db).get(ISSUE))?.status, "awaiting_author", "still waiting before the timeout");

  await app.advanceTime(isoDurationToMs("PT2M", "PT2M"));

  assertEquals((await triageRuns(app.db).get(ISSUE))?.status, "stale");
  assertEquals(await state(app, key), "COMPLETED");
  assertEquals(stub.posted.length, 1, "only the request for info was ever posted");
});

test("flow: refused answer → draft agent finds it complete → reviewer rejects → re-record with feedback → approve", async () => {
  const { app, stub } = await boot();
  const draftPrompts: string[] = [];
  const videoPrompts: string[] = [];
  await decide(app, [{ decision: decisionOf(YES, [null, null], YES) }], []);
  await agent(app, "senior:triage", [{ complete: true, summary: "Complete after a closer read." }], draftPrompts);
  await agent(app, "senior:triage-video", [VIDEO, { ...VIDEO, videoSummary: "Retake, slower." }], videoPrompts);
  const key = await start(app);
  await app.settle();
  assertEquals(draftPrompts.length, 1);
  assertEquals(stub.posted.length, 0, "a complete verdict asks nothing");

  const first = await reviewTask(app);
  assert(first);
  await app.engine.completeUserTask(first, { reviewDecision: "reject", feedback: "Too fast — pause on the error." });
  await app.settle();

  assertEquals(videoPrompts.length, 2, "sent back to the video agent");
  assert(!videoPrompts[0]?.includes("REJECTED"));
  assert(videoPrompts[1]?.includes("Too fast — pause on the error."), "the feedback reaches the video agent");
  const row = await triageRuns(app.db).get(ISSUE);
  assertEquals(row?.video_attempts, 2);
  assertEquals(row?.review_feedback, "Too fast — pause on the error.");
  assertEquals(stub.posted.length, 0);

  const second = await reviewTask(app);
  assert(second && second !== first, "a fresh review task");
  // Issue #915: the re-opened review must not prefill the previous decision/feedback.
  assertEquals(await prefilledKeys(app.engine, key, ["reviewDecision", "feedback"]), [], "the repeat review opens blank");
  await app.engine.completeUserTask(second, { reviewDecision: "approve" });
  await app.settle();
  assertEquals(stub.posted.length, 1);
  assert(stub.posted[0]?.includes("Retake, slower."));
  assertEquals(await state(app, key), "COMPLETED");
});

for (const stage of ["assess", "draft", "video"] as const) {
  test(`flow: the ${stage} step never finishes → its SLA boundary trips → run ends failed`, async () => {
    const { app, stub } = await boot();
    // Every step before `stage` completes; `stage` has no worker, so its SLA timer fires. A short
    // per-run SLA keeps the virtual-clock advance cheap.
    if (stage !== "assess") await decide(app, [{ decision: decisionOf(YES, ["yes", 0.4], YES) }], []);
    if (stage === "video") await agent(app, "senior:triage", [{ complete: true }], []);
    const { processInstanceKey: key } = await startTriage({ data: app.db, engine: app.engine, github: stub.github }, ISSUE, { agentSlaTimeout: "PT5M" });
    await app.settle();
    assertEquals((await triageRuns(app.db).get(ISSUE))?.status, stage === "video" ? "recording" : "triaging");
    await app.advanceTime(6 * 60 * 1000);
    assertEquals((await triageRuns(app.db).get(ISSUE))?.status, "failed");
    assertEquals(await state(app, key), "COMPLETED");
  });
}

test("API: start rejects a bad reference (400) and a second start while live (409)", async () => {
  const { app } = await boot();
  assert(app.api);
  const bad = await app.api.call("startTriage", { body: { issue: "not an issue" } });
  assertEquals(bad.status, 400);
  await start(app);
  const again = await app.api.call("startTriage", { body: { issue: ISSUE } });
  assertEquals(again.status, 409);
  const missing = await app.api.call("getTriage", { query: { issue: "acme/widgets#7" } });
  assertEquals(missing.status, 404);
});

/** Boot a run parked on the author-reply wait (one request posted). */
async function parkedOnReply(): Promise<{ app: TestApp; stub: Stub; key: string }> {
  const { app, stub } = await boot();
  await decide(app, [{ decision: decisionOf(YES, YES, NO) }, COMPLETE], []);
  await agent(app, "senior:triage", [{ complete: false }], []);
  await agent(app, "senior:triage-video", [VIDEO], []);
  const key = await start(app);
  await app.settle();
  assertEquals((await triageRuns(app.db).get(ISSUE))?.status, "awaiting_author");
  return { app, stub, key };
}

function quiet<T>(f: () => Promise<T>): Promise<T> {
  const errors = console.error;
  console.error = () => {};
  return f().finally(() => {
    console.error = errors;
  });
}

test("pollTriageReplies: a failed publish leaves the reply scannable; the next pass delivers it", async () => {
  const { app, stub } = await parkedOnReply();
  stub.comments.push({ id: 9, login: "alice", body: "v2.3.1", association: "NONE", createdAt: new Date().toISOString() });
  const failing: typeof app.engine = Object.create(app.engine);
  failing.publishMessage = async () => Promise.reject(new Error("broker down"));
  assertEquals(await quiet(() => pollTriageReplies(app.db, failing, stub.github)), 0);
  assertEquals((await triageRuns(app.db).get(ISSUE))?.status, "awaiting_author", "nothing flipped before delivery");
  assertEquals(await pollTriageReplies(app.db, app.engine, stub.github), 1, "the next pass delivers");
  await app.settle();
  const row = await triageRuns(app.db).get(ISSUE);
  assertEquals(row?.reply_count, 1, "re-entry counts the reply");
  assertEquals(row?.request_url, null, "and retires the answered request");
});

test("pollTriageReplies: a crash after publish (row never flipped) never re-publishes", async () => {
  const { app, stub } = await parkedOnReply();
  stub.comments.push({ id: 9, login: "alice", body: "v2.3.1", association: "NONE", createdAt: new Date().toISOString() });
  let published = 0;
  const real = app.engine.publishMessage.bind(app.engine);
  const crashing = app.engine;
  crashing.publishMessage = async (m) => {
    await real(m);
    published += 1;
  };
  // Simulate the crash by restoring the row to `awaiting_author` after a successful delivery.
  const before = await triageRuns(app.db).get(ISSUE);
  assertEquals(await pollTriageReplies(app.db, crashing, stub.github), 1);
  await triageRuns(app.db).update(ISSUE, { status: "awaiting_author", info_requested_at: before?.info_requested_at ?? null, request_comment_id: before?.request_comment_id ?? null });
  await app.settle();
  // The instance has re-triaged and re-requested (a NEW request); the old reply is before its cutoff.
  assertEquals(await pollTriageReplies(app.db, crashing, stub.github), 0);
  assertEquals(published, 1);
});

test("pollTriageReplies: a reply before the reply subscription opens is retained, not lost", async () => {
  const { app, stub } = await parkedOnReply();
  stub.comments.push({ id: 9, login: "alice", body: "v2.3.1", association: "NONE", createdAt: new Date().toISOString() });
  const notYet: typeof app.engine = Object.create(app.engine);
  notYet.searchElementInstanceWaitStates = async () => [];
  // Stub the element search too: the inherited one throws on `Object.create`'s private-field access,
  // which the poller would swallow and still return 0 — masking the no-open-wait path under test.
  notYet.searchElementInstances = async () => [];
  let published = 0;
  notYet.publishMessage = async () => {
    published += 1;
  };
  const errors: unknown[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };
  try {
    assertEquals(await pollTriageReplies(app.db, notYet, stub.github), 0);
  } finally {
    console.error = realError;
  }
  assertEquals(errors, [], "the no-open-wait path is taken cleanly, not via a swallowed error");
  assertEquals(published, 0, "never published into the void");
  assertEquals((await triageRuns(app.db).get(ISSUE))?.status, "awaiting_author");
  assertEquals(await pollTriageReplies(app.db, app.engine, stub.github), 1, "delivered once the wait is open");
});

test("pollTriageReplies: a cancelled run (derived abandoned) is never polled; it can be restarted", async () => {
  const { app, stub, key } = await parkedOnReply();
  await app.engine.cancelInstance({ processInstanceKey: key });
  await app.settle();
  const derived = await triageTracking(app.db).get(ISSUE);
  if (derived?.derived_status !== "abandoned") {
    // The testkit reconciler may not have folded yet; force the derived fold the way the VIEW would.
    await triageRuns(app.db).update(ISSUE, { status: "abandoned" });
  }
  stub.comments.push({ id: 9, login: "alice", body: "v2.3.1", association: "NONE", createdAt: new Date().toISOString() });
  assertEquals(await pollTriageReplies(app.db, app.engine, stub.github), 0);
  await start(app);
});

test("startTriage: concurrent starts of one issue create exactly one instance", async () => {
  const { app } = await boot();
  await decide(app, [{ decision: decisionOf(YES, YES, NO) }], []);
  await agent(app, "senior:triage", [{ complete: false }], []);
  assert(app.api);
  const results = await Promise.all([1, 2, 3].map(() => app.api?.call("startTriage", { body: { issue: ISSUE } })));
  assertEquals(results.filter((r) => r?.status === 200).length, 1, "one winner");
  assertEquals(results.filter((r) => r?.status === 409).length, 2, "the losers get 409");
});

test("startTriage: concurrent RE-starts of a finished issue create exactly one instance", async () => {
  const { app } = await boot();
  await decide(app, [{ decision: decisionOf(YES, YES, NO) }], []);
  await agent(app, "senior:triage", [{ complete: false }], []);
  await start(app);
  await app.settle();
  await triageRuns(app.db).update(ISSUE, { status: "stale" });
  assert(app.api);
  const results = await Promise.all([1, 2].map(() => app.api?.call("startTriage", { body: { issue: ISSUE } })));
  assertEquals(results.map((r) => r?.status).sort(), [200, 409]);
});

test("startTriage: a failed instance creation releases the claim (terminal failed; restartable)", async () => {
  const { app, stub } = await boot();
  const broken: typeof app.engine = Object.create(app.engine);
  broken.createInstance = async () => Promise.reject(new Error("engine down"));
  await assertRejects(() => startTriage({ data: app.db, engine: broken, github: stub.github }, ISSUE));
  assertEquals((await triageRuns(app.db).get(ISSUE))?.status, "failed");
  await startTriage({ data: app.db, engine: app.engine, github: stub.github }, ISSUE);
  assertEquals((await triageRuns(app.db).get(ISSUE))?.status, "triaging");
});

test("findAuthorReply: a same-second reply after the request counts (id cutoff; floored timestamp)", () => {
  const reply = c("alice", "2026-12-01T10:00:00Z", "v1", 11);
  assertEquals(findAuthorReply([reply], "alice", "2026-12-01T10:00:00.500Z", 10)?.id, 11, "by id");
  assertEquals(findAuthorReply([reply], "alice", "2026-12-01T10:00:00.500Z")?.id, 11, "by floored second");
  assertEquals(findAuthorReply([c("alice", "2026-12-01T10:00:00Z", "v1", 9)], "alice", "2026-12-01T10:00:00.500Z", 10), null, "earlier id");
});

test("postVideo: a retry after a lost response adopts the posted comment (no duplicate)", async () => {
  const { app, stub } = await boot();
  await triageRuns(app.db).insert({
    triage_key: ISSUE, repo: "acme/widgets", issue_number: 42, issue_url: "u", title: null, status: "awaiting_review", process_key: "p1", run_id: "r1",
    missing: null, summary: null, issue_author: "alice", info_requested_at: null, request_url: null, request_comment_id: null, reply_count: 0,
    video_url: "v", video_summary: null, video_attempts: 1, review_feedback: null, posted_url: null, created_at: "t", updated_at: "t",
  });
  const lossy: TriageGithub = { ...stub.github, comment: async (r, n, b) => { await stub.github.comment(r, n, b); throw new Error("timeout"); } };
  await assertRejects(() => postVideo(app.db, lossy, ISSUE));
  assertEquals(await postVideo(app.db, stub.github, ISSUE), "https://github.com/acme/widgets/issues/42#issuecomment-1");
  assertEquals(stub.posted.length, 1);
});

test("requestInfo: a retried job whose request was already posted posts no second comment", async () => {
  const { app, stub } = await boot();
  await decide(app, [{ decision: decisionOf(YES, YES, NO) }], []);
  await agent(app, "senior:triage", [{ complete: false }], []);
  await start(app);
  await app.settle();
  assertEquals(stub.posted.length, 1);
  // A request job whose comment POSTED but whose response was lost (row never updated) is retried.
  await triageRuns(app.db).update(ISSUE, { status: "triaging", request_url: null, request_comment_id: null, info_requested_at: null });
  const lossy: TriageGithub = { ...stub.github, comment: async (r, n, body) => { await stub.github.comment(r, n, body); throw new Error("timeout"); } };
  await assertRejects(() => requestInfo(app.db, lossy, ISSUE, "- more", null, new Date(), "job-7"));
  assertEquals(stub.posted.length, 2);
  const first = stub.comments.at(-1);
  await requestInfo(app.db, stub.github, ISSUE, "- more", null, new Date(Date.now() + 3_600_000), "job-7");
  assertEquals(stub.posted.length, 2, "no duplicate request comment on retry");
  const row = await triageRuns(app.db).get(ISSUE);
  assertEquals(row?.status, "awaiting_author");
  assertEquals(row?.info_requested_at, first?.createdAt, "the original request time is kept");
  assertEquals(row?.request_comment_id, first?.id, "the original request is the cutoff");
});

test("recordVideo: the video summary comes only from videoSummary, never the verdict's summary", async () => {
  const { app } = await boot();
  await decide(app, [{ decision: decisionOf(YES, YES, NO) }], []);
  await agent(app, "senior:triage", [{ complete: false }], []);
  await start(app);
  await app.settle();
  await recordVideo(app.db, ISSUE, { videoUrl: "u", videoSummary: undefined });
  assertEquals((await triageRuns(app.db).get(ISSUE))?.video_summary, null);
});

test("recordVideo: a retried job replaying the same result does not count a second attempt", async () => {
  const { app } = await boot();
  await decide(app, [{ decision: decisionOf(YES, YES, NO) }], []);
  await agent(app, "senior:triage", [{ complete: false }], []);
  await start(app);
  await app.settle();
  await recordVideo(app.db, ISSUE, { videoUrl: "u1", videoSummary: "s" });
  await recordVideo(app.db, ISSUE, { videoUrl: "u1", videoSummary: "s" });
  assertEquals((await triageRuns(app.db).get(ISSUE))?.video_attempts, 1);
  await recordVideo(app.db, ISSUE, { videoUrl: "u2", videoSummary: "s" });
  assertEquals((await triageRuns(app.db).get(ISSUE))?.video_attempts, 2, "a genuinely new recording still counts");
});

test("setTriageStatus: re-entering recording (after a rejection) retires the rejected video", async () => {
  const { app } = await boot();
  await decide(app, [{ decision: decisionOf(YES, YES, NO) }], []);
  await agent(app, "senior:triage", [{ complete: false }], []);
  await start(app);
  await app.settle();
  await recordVideo(app.db, ISSUE, { videoUrl: "rejected", videoSummary: "old" });
  await setTriageStatus(app.db, ISSUE, "recording");
  const row = await triageRuns(app.db).get(ISSUE);
  assertEquals(row?.video_url, null);
  assertEquals(row?.video_summary, null);
  assertEquals(row?.video_attempts, 1, "the attempt count survives");
  await setTriageStatus(app.db, ISSUE, "stale");
  assertEquals((await triageRuns(app.db).get(ISSUE))?.status, "stale");
});

test("toEffectiveTriageView: a committed operator cancel reads cancelled, a bare terminate abandoned", async () => {
  const { app } = await boot();
  const row = { triage_key: ISSUE, repo: "o/r", issue_number: 1, issue_url: "u", title: null, status: "triaging", derived_status: "abandoned", process_key: "pk-1", created_at: "t", updated_at: "t" } as unknown as TriageTrackedRow;
  assertEquals((await toEffectiveTriageView(app.db, row)).status, "abandoned");
  await recordRunCancellation(app.db, { processKey: "pk-1", cancelledBy: "op" });
  assertEquals((await toEffectiveTriageView(app.db, row)).status, "abandoned", "an uncommitted attempt never promotes");
  await commitRunCancellation(app.db, "pk-1");
  assertEquals((await toEffectiveTriageView(app.db, row)).status, "cancelled");
});

test("startTriage: repository casing never admits a second live run (case-insensitive key)", async () => {
  const { app, stub } = await boot();
  await decide(app, [{ decision: decisionOf(YES, YES, NO) }], []);
  await agent(app, "senior:triage", [{ complete: false }], []);
  const first = await startTriage({ data: app.db, engine: app.engine, github: stub.github }, "Acme/Widgets#42");
  assertEquals(first.triageKey, "acme/widgets#42");
  await assertRejects(() => startTriage({ data: app.db, engine: app.engine, github: stub.github }, "acme/widgets#42"), TriageAlreadyRunningError);
  await assertRejects(() => startTriage({ data: app.db, engine: app.engine, github: stub.github }, "https://github.com/ACME/widgets/issues/42"), TriageAlreadyRunningError);
});

test("fetchTriageState: an unreadable issue or comment list fails the job, never assesses an empty issue", async () => {
  const { app, stub } = await boot();
  const parked: typeof app.engine = Object.create(app.engine);
  parked.createInstance = async () => Promise.reject(new Error("no instance needed"));
  await assertRejects(() => startTriage({ data: app.db, engine: parked, github: stub.github }, ISSUE));
  const issueDown: TriageGithub = { ...stub.github, issue: async () => Promise.reject(new Error("GitHub 502")) };
  await assertRejects(() => fetchTriageState(app.db, issueDown, ISSUE));
  const commentsDown: TriageGithub = { ...stub.github, listComments: async () => null };
  await assertRejects(() => fetchTriageState(app.db, commentsDown, ISSUE));
});

test("videoAssetName: run-unique, so a restart never overwrites an earlier run's posted video", () => {
  const a = videoAssetName(42, "2026-12-03T12:06:48.448Z");
  const b = videoAssetName(42, "2026-12-04T09:00:00.000Z");
  assertEquals(a, "issue-42-before-20261203120648448.mp4");
  assert(a !== b);
  assert(videoBrief("acme/widgets#42", "acme/widgets", 42, "u", a).includes(a));
});

test("parseTriageIssue: one canonical lower-cased key for admission and lookup", () => {
  const a = parseTriageIssue("Acme/Widgets#42");
  const b = parseTriageIssue("https://github.com/acme/widgets/issues/42");
  assertEquals(a?.triageKey, "acme/widgets#42");
  assertEquals(b?.triageKey, a?.triageKey);
  assertEquals(a?.url, "https://github.com/acme/widgets/issues/42");
  assertEquals(parseTriageIssue("nonsense"), null);
});

test("triageDecisionState: an over-budget discussion keeps the latest author reply", () => {
  const huge = "x".repeat(250_000);
  const state = triageDecisionState({ author: "alice", title: "T", body: "B" }, [
    c("alice", "2026-01-01T00:00:00Z", huge, 1),
    c("alice", "2026-01-02T00:00:00Z", "LATEST-REPLY", 2),
  ]);
  assert(state.length <= 200_000, "within budget");
  assert(state.startsWith("# T"), "head kept");
  assert(state.includes("LATEST-REPLY"), "latest reply kept");
  assert(state.includes("truncated"), "marked truncated");
});

test("run-ownership fence: a superseded run's late writes never touch the replacement run", async () => {
  const { app, stub } = await boot();
  const live = {
    triage_key: ISSUE, repo: "acme/widgets", issue_number: 42, issue_url: "u", title: null, status: "awaiting_author", process_key: "pk-new", run_id: "new",
    missing: null, summary: null, issue_author: "alice", info_requested_at: "2026-12-03T00:00:00.000Z", request_url: "r", request_comment_id: 7, reply_count: 0,
    video_url: "v", video_summary: null, video_attempts: 1, review_feedback: null, posted_url: null, created_at: "t", updated_at: "t",
  };
  await triageRuns(app.db).insert(live);
  const old = "old";
  await fetchTriageState(app.db, stub.github, ISSUE, new Date(), old);
  await recordVerdict(app.db, ISSUE, { complete: true, missing: null, summary: "s" }, new Date(), old);
  await requestInfo(app.db, stub.github, ISSUE, "- more", null, new Date(), "job-old", old);
  await setTriageStatus(app.db, ISSUE, "stale", new Date(), old);
  await recordVideo(app.db, ISSUE, { videoUrl: "x", videoSummary: "y" }, new Date(), old);
  assertEquals(await postVideo(app.db, stub.github, ISSUE, new Date(), "job-old2", old), null);
  assertEquals(stub.posted.length, 0, "a superseded run posts nothing");
  const row = await triageRuns(app.db).get(ISSUE);
  assertEquals(row?.status, "awaiting_author");
  assertEquals(row?.request_comment_id, 7);
  assertEquals(row?.info_requested_at, live.info_requested_at);
  assertEquals(row?.reply_count, 0);
  assertEquals(row?.video_url, "v");
  assertEquals(row?.posted_url, null);
  // The owning run's writes land.
  await setTriageStatus(app.db, ISSUE, "stale", new Date(), "new");
  assertEquals((await triageRuns(app.db).get(ISSUE))?.status, "stale");
});


test("run-ownership fence: start mints the run id in the claim itself — no unowned window after a re-claim", async () => {
  const { app, stub } = await boot();
  await triageRuns(app.db).insert({
    triage_key: ISSUE, repo: "acme/widgets", issue_number: 42, issue_url: "u", title: null, status: "stale", process_key: "pk-old", run_id: "old",
    missing: null, summary: null, issue_author: "alice", info_requested_at: null, request_url: null, request_comment_id: null, reply_count: 0,
    video_url: "v", video_summary: null, video_attempts: 1, review_feedback: null, posted_url: null, created_at: "t", updated_at: "t",
  });
  // The engine refuses the start: the claim has already happened, process_key is still NULL — the
  // window in which a NULL-tolerant fence let the superseded run's late write through.
  let windowRow: Awaited<ReturnType<ReturnType<typeof triageRuns>["get"]>> = null;
  const engine = { ...app.engine, createInstance: async () => {
    windowRow = await triageRuns(app.db).get(ISSUE);
    assertEquals(await fencedTriageUpdate(app.db, ISSUE, "old", { status: "posted" }), false, "superseded write rejected in the window");
    assertEquals(await postVideo(app.db, stub.github, ISSUE, new Date(), "job-old", "old"), null, "superseded post refused in the window");
    throw new Error("boom");
  } };
  await assertRejects(() => startTriage({ data: app.db, engine, github: stub.github }, ISSUE));
  assert(windowRow !== null, "createInstance reached");
  const w = windowRow as unknown as { process_key: string | null; run_id: string | null };
  assertEquals(w.process_key, null);
  assert(w.run_id !== null && w.run_id !== "old", "a fresh run id is minted by the claim");
  assertEquals(stub.posted.length, 0);
});

test("triageJobOwner: fails closed on a job with no run id", () => {
  assertEquals(triageJobOwner({ triageRunId: "r" }), "r");
  let threw = false;
  try {
    triageJobOwner({});
  } catch {
    threw = true;
  }
  assert(threw, "no run id → throw");
});

test("startTriage: a start superseded while createInstance is in flight never overwrites the new run (late process_key / failed writes are fenced)", async () => {
  for (const outcome of ["resolve", "reject"] as const) {
    const { app, stub } = await boot();
    const slow: typeof app.engine = Object.create(app.engine);
    slow.createInstance = async (req) => {
      // Re-claim the row as a second run while this start's createInstance is still in flight.
      await triageRuns(app.db).update(ISSUE, { status: "stale" });
      await startTriage({ data: app.db, engine: app.engine, github: stub.github }, ISSUE);
      if (outcome === "reject") throw new Error("engine down");
      return app.engine.createInstance(req);
    };
    const first = startTriage({ data: app.db, engine: slow, github: stub.github }, ISSUE);
    if (outcome === "reject") await assertRejects(() => first);
    else await first;
    const row = await triageRuns(app.db).get(ISSUE);
    assertEquals(row?.status, "triaging", `${outcome}: the new run is not marked failed`);
    const second = row?.process_key;
    assert(second, `${outcome}: the new run keeps its process_key`);
    if (outcome === "resolve") assert((await first).processInstanceKey !== second, "the stale start did not overwrite process_key");
  }
});

test("pre-post fence: a run superseded or cancelled while the poster reads GitHub posts nothing", async () => {
  for (const flip of [{ run_id: "new" }, { status: "abandoned" }]) {
    for (const step of ["request", "video"] as const) {
      const { app, stub } = await boot();
      await triageRuns(app.db).insert({
        triage_key: ISSUE, repo: "acme/widgets", issue_number: 42, issue_url: "u", title: null, status: "awaiting_review", process_key: "pk", run_id: "old",
        missing: "- x", summary: null, issue_author: "alice", info_requested_at: null, request_url: null, request_comment_id: null, reply_count: 0,
        video_url: "v", video_summary: null, video_attempts: 1, review_feedback: null, posted_url: null, created_at: "t", updated_at: "t",
      });
      // The race: ownership holds at entry, then flips during the awaited GitHub read before the post.
      const github = { ...stub.github, listComments: async () => {
        await triageRuns(app.db).update(ISSUE, flip);
        return stub.comments;
      } };
      if (step === "request") await requestInfo(app.db, github, ISSUE, "- x", null, new Date(), "job", "old");
      else assertEquals(await postVideo(app.db, github, ISSUE, new Date(), "job", "old"), null);
      assertEquals(stub.posted.length, 0, `${step} after ${JSON.stringify(flip)}: nothing posted`);
    }
  }
});

test("triage_runs_view (the page read model): a committed operator cancel reads cancelled, like the API", async () => {
  const { app } = await boot();
  const db = app.db.source().db;
  await triageRuns(app.db).insert({ triage_key: ISSUE, repo: "acme/widgets", issue_number: 42, issue_url: "u", title: null, status: "abandoned", process_key: "pk-v", run_id: null, created_at: "t", updated_at: "t" } as never);
  const read = async () => (await db.all<{ effective_status: string }>("SELECT effective_status FROM triage_runs_view WHERE triage_key = ?", [ISSUE]))[0]?.effective_status;
  assertEquals(await read(), "abandoned");
  await recordRunCancellation(app.db, { processKey: "pk-v", cancelledBy: "op" });
  assertEquals(await read(), "abandoned", "an uncommitted attempt never promotes");
  await commitRunCancellation(app.db, "pk-v");
  assertEquals(await read(), "cancelled");
  const page = JSON.parse(readFileSync(join(APP_ROOT, "pages/triage.page.json"), "utf8")) as { body?: unknown };
  const text = JSON.stringify(page);
  assert(text.includes('"table":"triage_runs_view"') && text.includes('"field":"effective_status"'), "the page renders the effective status");
});

test("pollTriageReplies: an open reply wait is detected on the event-based gateway (engine-wasm 0.22+) and on the catch (0.21) (#1247)", async () => {
  for (const elementId of ["gw-reply", "wait-reply"]) {
    const { app, stub } = await parkedOnReply();
    stub.comments.push({ id: 9, login: "alice", body: "v2.3.1", association: "NONE", createdAt: new Date().toISOString() });
    // Hide the MESSAGE wait-state park (the 0.22 gateway-held subscription the wait-state read misses)
    // and report the given element as the active wait instead.
    // Patch the real client in place (an Object.create proxy breaks its #private fields on publish).
    const engine = app.engine;
    engine.searchElementInstanceWaitStates = async () => [];
    engine.searchElementInstances = async (f) => [{ elementInstanceKey: "1", processInstanceKey: String(f?.processInstanceKey), elementId, state: "ACTIVE" }];
    assertEquals(await pollTriageReplies(app.db, engine, stub.github), 1, `the reply is delivered while ${elementId} is the active wait`);
  }
});
