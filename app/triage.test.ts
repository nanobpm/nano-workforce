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
import { assert, assertEquals } from "#test-assert";
import type { JobHandler } from "@nanobpm/urban";
import { bootTestApp, type TestApp } from "@nanobpm/urban-testkit";
import type { IssueComment } from "./issuePrLink.ts";
import { isoDurationToMs } from "./reviewWait.ts";
import {
  DEFAULT_TRIAGE_REPLY_TIMEOUT,
  findAuthorReply,
  missingFromDecision,
  isComplete,
  pollTriageReplies,
  postVideoComment,
  recordVideo,
  requestInfo,
  requestInfoComment,
  setTriageGithubFactory,
  startTriage,
  TRIAGE_COMMENT_MARKER,
  TRIAGE_CONFIDENCE,
  TRIAGE_QUESTIONS,
  TRIAGE_REVIEW_ELEMENT,
  type TriageGithub,
  triageDecisionState,
  triageReplyTimeout,
  triageReviewQuestion,
  triageRuns,
} from "./triage.ts";
import { userTaskKindLabel } from "./userTasks.ts";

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
  const app = await bootTestApp(APP_ROOT, {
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
  assert(videoPrompts[0]?.includes("issue-42-before.mp4"), "the video agent is told where to publish");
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
  assertEquals(stub.posted, [requestInfoComment("alice", TRIAGE_QUESTIONS.has_version_env ?? "")], "exactly the missing item");

  // No reply yet: the poller publishes nothing.
  assertEquals(await pollTriageReplies(app.db, app.engine, stub.github), 0);
  // The author replies (after the request) — the poller correlates it exactly once.
  stub.comments.push({ id: 9, login: "alice", body: "v2.3.1 on Linux", association: "NONE", createdAt: new Date(Date.now() + 60_000).toISOString() });
  assertEquals(await pollTriageReplies(app.db, app.engine, stub.github), 1);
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

test("pollTriageReplies: a failed publish rolls the CAS back so the next pass re-publishes the reply", async () => {
  const { app, stub } = await boot();
  await decide(app, [{ decision: decisionOf(YES, YES, NO) }, COMPLETE], []);
  await agent(app, "senior:triage", [{ complete: false }], []);
  await agent(app, "senior:triage-video", [VIDEO], []);
  await start(app);
  await app.settle();
  const before = await triageRuns(app.db).get(ISSUE);
  assertEquals(before?.status, "awaiting_author");
  stub.comments.push({ id: 9, login: "alice", body: "v2.3.1", association: "NONE", createdAt: new Date(Date.now() + 60_000).toISOString() });
  const failing: typeof app.engine = Object.create(app.engine);
  failing.publishMessage = async () => Promise.reject(new Error("broker down"));
  const errors = console.error;
  console.error = () => {};
  try {
    assertEquals(await pollTriageReplies(app.db, failing, stub.github), 0);
  } finally {
    console.error = errors;
  }
  const rolled = await triageRuns(app.db).get(ISSUE);
  assertEquals(rolled?.status, "awaiting_author", "the reply stays scannable");
  assertEquals(rolled?.reply_count, before?.reply_count);
  assertEquals(rolled?.request_url, before?.request_url);
  assertEquals(await pollTriageReplies(app.db, app.engine, stub.github), 1, "the next pass re-publishes");
  assertEquals((await triageRuns(app.db).get(ISSUE))?.request_url, null, "a correlated reply clears the request URL");
});

test("requestInfo: a retried job whose request was already posted posts no second comment", async () => {
  const { app, stub } = await boot();
  await decide(app, [{ decision: decisionOf(YES, YES, NO) }], []);
  await agent(app, "senior:triage", [{ complete: false }], []);
  await start(app);
  await app.settle();
  assertEquals(stub.posted.length, 1);
  await requestInfo(app.db, stub.github, ISSUE, "- more", null);
  assertEquals(stub.posted.length, 1, "no duplicate request comment on retry");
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
