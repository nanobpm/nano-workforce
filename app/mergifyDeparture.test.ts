// Issue #2006: a PR dropped from MERGIFY's queue is observed from Mergify's own status comment and takes
// the native-queue eviction path, instead of parking until the landing timeout.
import { after, before, beforeEach, test } from "node:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { runLandedProbe } from "../workers/landed-probe/worker.ts";
import { fetchLinkedCheckFailures } from "./github.ts";
import type { IssueComment } from "./issuePrLink.ts";
import { serialTx } from "./serialTx.ts";
import { MERGE_GROUP_FAILED_OUTCOME } from "./mergeGroupSkew.ts";
import { _clearMergeProtocolCache } from "./mergeProtocol.ts";
import { pollMerges } from "./mergeStage.ts";
import { DEQUEUE_POSTED_OUTCOME, loopOwnsDequeue, observeMergifyDeparture, parseMergifyDeparture, postLoopDequeue } from "./mergifyDeparture.ts";

const REPO = "o/r";
const NUMBER = 100;
const KEY = `${REPO}#${NUMBER}`;
const HEAD = "d".repeat(40);
const ENQUEUED = "2026-12-25T07:47:12.000Z";
const LEFT = "2026-12-25T08:10:07.518981+00:00";
const JOB = "https://github.com/o/r/actions/runs/51/job/159";
const FAILED = { code: "CHECKS_FAILED", message: "The checks failed", checks: ["rustfmt"], checks_count: 1 };

function status(payload: Record<string, unknown> | string, report?: Record<string, unknown>): string {
  const json = typeof payload === "string" ? payload : JSON.stringify(payload);
  return [
    `<!---\nDO NOT EDIT\n-*- Mergify Payload -*-\n${json}\n-*- Mergify Payload End -*-\n-->`,
    ...(report ? [`<!-- mergify:report ${JSON.stringify(report)} -->`] : []),
    "### Queue status",
  ].join("\n\n");
}
const dequeued = (over: Record<string, unknown> = {}) => ({ version: 1, state: "dequeued", queued_at: "2026-12-25T07:47:15+00:00", left_at: LEFT, dequeue_reason: FAILED, ...over });
const report = (alone: boolean) => ({
  schema: "mergify.report/2",
  notes: alone ? [{ lines: ["The failure is in this pull request. When Mergify split its batch, it failed alone on top of `main`."] }] : [],
  failing_checks: [{ name: "rustfmt", result: "failure", url: JOB }],
});
const comment = (body: string, over: Partial<IssueComment> = {}): IssueComment => ({
  id: 10,
  login: "mergify[bot]",
  association: "NONE",
  createdAt: "2026-12-25T07:47:17Z",
  updatedAt: "2026-12-25T08:10:09Z",
  body,
  ...over,
});

test("parse: a failed-checks departure carries its event, linked checks and alone verdict", () => {
  assertEquals(parseMergifyDeparture([comment(status(dequeued(), report(true)))], ENQUEUED), {
    event: { reason: "CHECKS_FAILED", actorLogin: "mergify[bot]", actorType: "Bot", createdAt: LEFT },
    checks: [{ name: "rustfmt", url: JOB }],
    failedAlone: true,
  });
  // Mergify's other wording for the same verdict.
  const other = { ...report(false), notes: [{ lines: ["It failed tested alone on top of `main`."] }] };
  assertEquals(parseMergifyDeparture([comment(status(dequeued(), other))], ENQUEUED)?.failedAlone, true);
  assertEquals(parseMergifyDeparture([comment(status(dequeued(), report(false)))], ENQUEUED)?.failedAlone, false);
});

test("parse: unreadable, missing or malformed payloads are indeterminate", () => {
  const bodies = [
    "Left the queue",
    status("{not json"),
    status("[]"),
    status(dequeued({ left_at: null })),
    status(dequeued({ left_at: "soon" })),
    status(dequeued({ dequeue_reason: null })),
    status(dequeued({ dequeue_reason: { checks: ["rustfmt"] } })),
  ];
  for (const body of bodies) assertEquals(parseMergifyDeparture([comment(body)], ENQUEUED), null, body);
  assertEquals(parseMergifyDeparture([], ENQUEUED), null);
  assertEquals(parseMergifyDeparture([comment(status(dequeued()))], "never"), null);
});

test("parse: a newer cycle's status outranks an older report edited later", () => {
  const old = comment(status(dequeued()), { id: 10, updatedAt: "2026-12-25T09:00:00Z" });
  const live = comment(status({ state: "checking" }), { id: 11 });
  assertEquals(parseMergifyDeparture([old, live], ENQUEUED), null);
});

test("parse: a dequeue command is a manual removal naming who asked", () => {
  const reason = { code: "PR_DEQUEUED", message: "Pull request dequeued by @octocat with a dequeue command" };
  const d = parseMergifyDeparture([comment(status(dequeued({ dequeue_reason: reason })))], ENQUEUED);
  assertEquals([d?.event.reason, d?.event.actorLogin], ["manual", "octocat"]);
});

// ── The poller and the landed probe over a real ledger; only GitHub is faked. ──
type App = Awaited<ReturnType<typeof bootPreMigrated>>;
let app: App;
let dir: string;
const data = (): DataLayer => app.db as unknown as DataLayer;

before(async () => {
  dir = testTmpDir("nwf-mergify-departure-");
  app = await bootPreMigrated(resolve(import.meta.dirname, ".."), { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
});
after(async () => {
  await app.stop();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  _clearMergeProtocolCache();
  for (const r of await data().table("merges", "id").find({ pr_key: KEY })) await data().table("merges", "id").delete(r.id);
  await data().table("pull_requests", "pr_key").delete(KEY);
  await data().table("pull_requests", "pr_key").insert({ pr_key: KEY, repo: REPO, number: NUMBER, url: `https://github.com/${KEY}`, status: "queued", merge_requested: 1, created_at: ENQUEUED, updated_at: ENQUEUED });
  await data().table("merges", "id").insert({ pr_key: KEY, outcome: "queued", method: "queue-comment", detail: "enqueued", at: ENQUEUED });
});

interface Gh {
  /** Status of Mergify's queue check run on the head (issue #2097). */
  queueCheck?: string;
  queueCheckName?: string;
  comments: IssueComment[];
  method?: string;
  merged?: boolean;
  /** GitHub's REST `mergeable_state` (default `clean`) and head SHA. */
  mergeable?: string;
  head?: string;
}
async function withGithub<T>(gh: Gh, fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const json = (b: unknown, code = 200) => new Response(JSON.stringify(b), { status: code });
    if (u.pathname === "/graphql") {
      if (String(init?.body).includes("autoMergeRequest")) return json({ data: { repository: { pullRequest: { id: "PR", autoMergeRequest: null } } } });
      if (String(init?.body).includes("reviewThreads")) return json({ data: { repository: { pullRequest: { reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
      return json({ data: { repository: { mergeQueue: null, pullRequest: { mergeQueueEntry: null } } } });
    }
    if (u.pathname.endsWith(`/issues/${NUMBER}/comments`)) {
      if (init?.method === "POST") return json({ id: 99 }, 201);
      return json(gh.comments.map((c) => ({ id: c.id, user: { login: c.login }, author_association: "NONE", created_at: c.createdAt, updated_at: c.updatedAt, body: c.body })));
    }
    if (u.pathname.endsWith("/contents/.github/merge-protocol.json")) {
      const text = JSON.stringify({ land: { method: gh.method ?? "mergify-queue" } });
      return String(new Headers(init?.headers).get("accept")).includes("raw") ? new Response(text) : json({ encoding: "base64", content: Buffer.from(text).toString("base64") });
    }
    if (u.pathname.endsWith(`/pulls/${NUMBER}`)) {
      return json({ merged: gh.merged === true, merged_at: gh.merged ? LEFT : null, state: gh.merged ? "closed" : "open", mergeable_state: gh.mergeable ?? "clean", draft: false, head: { sha: gh.head ?? HEAD }, base: { ref: "main" } });
    }
    if (u.pathname.endsWith(`/pulls/${NUMBER}/files`)) return json([{ filename: "src/other.rs" }]);
    if (u.pathname.endsWith("/check-runs/159/annotations")) return json([]);
    if (u.pathname.endsWith("/actions/jobs/159/logs")) return new Response("2026-12-25T08:06:01.1Z \u001b[31merror\u001b[0m: Diff in lib.rs\n");
    if (u.pathname.endsWith("/actions/runs/51")) return json({ workflow_id: 7 });
    if (gh.queueCheck !== undefined && u.pathname.endsWith("/check-runs")) {
      // The queue check is on page 2, behind a page of other checks and same-named or same-app decoys.
      const mergify = { slug: "mergify" };
      const name = gh.queueCheckName ?? "Mergify Merge Queue";
      const page1 = Array.from({ length: 100 }, (_, i) => ({ name: `ci ${i}`, status: "in_progress", app: { slug: "github-actions" } }));
      const page2 = [
        { name, status: "in_progress", app: { slug: "someone-else" }, output: { title: "decoy" } },
        { name: "Mergify Merge Protections", status: "in_progress", app: mergify, output: { title: "decoy" } },
        { name, status: "completed", app: mergify, output: { title: "an older run" } },
        { name, status: gh.queueCheck, app: mergify, output: { title: "Running merge queue checks" } },
      ];
      const asked = u.searchParams.get("check_name");
      const runs = (u.searchParams.get("page") === "2" ? page2 : page1).filter((r) => asked === null || r.name === asked);
      return json({ total_count: 104, check_runs: runs });
    }
    if (u.pathname.endsWith("/check-runs")) return json({ total_count: 0, check_runs: [] });
    if (u.pathname.endsWith("/status")) return json({ state: "success", statuses: [] });
    return json({ message: "Not Found" }, 404);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}
async function poll(gh: Gh): Promise<{ name: string; variables?: Record<string, unknown> }[]> {
  const messages: any[] = [];
  const engine = { publishMessage: async (m: unknown) => void messages.push(m) } as unknown as EngineClient;
  await withGithub(gh, () => pollMerges(data(), engine, "tok"));
  return messages;
}
const evictions = async () =>
  (await data().table("merges", "id").find({ pr_key: KEY })).filter((r) => r.outcome === MERGE_GROUP_FAILED_OUTCOME).map((r) => JSON.parse(String(r.detail)));

test("dequeued after our enqueue evicts, attributed to this PR with the batch job's log", async () => {
  const messages = await poll({ comments: [comment(status(dequeued(), report(true)))] });
  assertEquals(messages.map((m) => [m.name, m.variables?.mergeStatus]), [["merge-evicted", "dequeued:failed_checks"]]);
  const [rec, ...rest] = await evictions();
  assertEquals(rest.length, 0);
  assertEquals([rec.decision, rec.attribution, rec.head, rec.checks], ["own-failure", "culprit", HEAD, ["rustfmt"]]);
  assertStringIncludes(rec.excerpt, "error: Diff in lib.rs");
});

test("a failure Mergify did not pin on this PR re-queues against the retry budget", async () => {
  const messages = await poll({ comments: [comment(status(dequeued(), report(false)))] });
  assertEquals(messages.map((m) => m.name), ["merge-evicted"]);
  assertEquals((await evictions()).map((r) => r.decision), ["transient"]);
});

test("the cycle cap also bounds Mergify evictions", async () => {
  const at = Date.parse(LEFT);
  // A different check fails each time: neither attributable to this PR nor a skew.
  const decisions: string[] = [];
  for (let i = 0; i < 6 && decisions.at(-1) !== "cap"; i++) {
    const left = new Date(at + i * 3_600_000).toISOString();
    await data().table("pull_requests", "pr_key").update(KEY, { status: "queued" });
    await data().table("merges", "id").insert({ pr_key: KEY, outcome: "queued", method: "queue-comment", detail: "again", at: new Date(Date.parse(left) - 60_000).toISOString() });
    await poll({ comments: [comment(status(dequeued({ left_at: left, dequeue_reason: { ...FAILED, checks: [`check-${i}`] } })), { id: 10 + i })] });
    decisions.push((await evictions()).at(-1).decision);
  }
  assertEquals(decisions.at(-1), "cap", decisions.join());
  assert(decisions.length > 1 && decisions.slice(0, -1).every((d) => d === "transient"), decisions.join());
});

test("no eviction: dequeued before our enqueue, checking, another author, malformed, or another land method", async () => {
  const body = status(dequeued(), report(true));
  const cases: Record<string, Gh> = {
    "before enqueue": { comments: [comment(status(dequeued({ left_at: "2026-12-25T07:00:00Z" })))] },
    checking: { comments: [comment(status({ version: 1, state: "checking", queued_at: "2026-12-25T07:47:15Z" }))] },
    "another author": { comments: [comment(body, { login: "octocat" })] },
    "a user named mergify": { comments: [comment(body, { login: "mergify" })] },
    malformed: { comments: [comment(status("{"))] },
    "no comment": { comments: [] },
    "another land method": { comments: [comment(body)], method: "gh-merge" },
  };
  for (const [name, gh] of Object.entries(cases)) {
    _clearMergeProtocolCache();
    assertEquals(await poll(gh), [], name);
    assertEquals((await data().table("pull_requests", "pr_key").get(KEY))?.status, "queued", name);
  }
  assertEquals(await evictions(), []);
});

test("a merged PR reads as landed, whatever the payload says", async () => {
  const messages = await poll({ comments: [comment(status(dequeued(), report(true)))], merged: true });
  assertEquals(messages.map((m) => m.name), ["merge-landed"]);
  assertEquals(await evictions(), []);
});

test("a person's dequeue is recorded as manual; the loop's own dequeue is not", async () => {
  const gh: Gh = { comments: [comment(status(dequeued({ left_at: "2999-01-01T00:00:00Z", dequeue_reason: { code: "PR_DEQUEUED", message: "dequeue command" } })))] };
  assertEquals((await poll(gh)).length, 1);
  assertEquals((await evictions()).map((r) => r.decision), ["manual"]);

  for (const r of await data().table("merges", "id").find({ pr_key: KEY })) if (r.outcome !== "queued") await data().table("merges", "id").delete(r.id);
  await data().table("pull_requests", "pr_key").update(KEY, { status: "queued" });
  assertEquals(await postLoopDequeue(data(), KEY, async () => ({ ok: true })), true);
  const own = comment("@mergifyio dequeue", { id: 5, login: "operator", createdAt: new Date().toISOString(), updatedAt: undefined });
  assertEquals((await poll({ comments: [...gh.comments!, own] })).length, 1);
  assertEquals(await evictions(), []);
});

test("a dequeue post that reported failure keeps its audit row", async () => {
  assertEquals(await postLoopDequeue(data(), KEY, async () => ({ ok: false })), false);
  assertEquals((await data().table("merges", "id").find({ pr_key: KEY })).filter((r) => r.outcome === DEQUEUE_POSTED_OUTCOME).length, 1);
});

test("dequeue audit rows survive another handler's rolled-back serialTx (#1139)", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const other = serialTx(data().open(), async () => {
    await gate;
    throw new Error("rollback");
  }).catch(() => null);
  await new Promise((r) => setTimeout(r, 5));
  const posting = postLoopDequeue(data(), KEY, async () => ({ ok: true, id: 4242 }));
  await new Promise((r) => setTimeout(r, 5));
  release();
  await other;
  assertEquals(await posting, true);
  const rows = (await data().table("merges", "id").find({ pr_key: KEY })).filter((r) => r.outcome === DEQUEUE_POSTED_OUTCOME);
  assertEquals(rows.length, 2, "write-ahead and confirmed-id rows both committed");
  const own = comment("@mergifyio dequeue", { id: 4242, login: "operator", createdAt: new Date().toISOString(), updatedAt: undefined });
  const ledger = rows.map((r) => ({ outcome: String(r.outcome), at: String(r.at), detail: r.detail as string | undefined }));
  assertEquals(loopOwnsDequeue([own], ledger, ENQUEUED, new Date(Date.now() + 60_000).toISOString()), true);
});

test("loopOwnsDequeue credits only the loop's own, unrefused, landed command", () => {
  const row = { outcome: DEQUEUE_POSTED_OUTCOME, at: "2026-12-25T08:00:00Z" };
  const cmd = (at: string, id = 1) => comment("@mergifyio dequeue", { id, login: "operator", createdAt: at, updatedAt: undefined });
  const refusal = comment("> dequeue\n\n## Command not allowed\n\nYou are not allowed to run this command", { id: 50, createdAt: "2026-12-25T08:00:20Z", updatedAt: undefined });
  const own = cmd("2026-12-25T08:00:01Z");
  const cases: [string, IssueComment[], boolean][] = [
    ["own command (even when its post reported a transport error)", [own], true],
    ["uncertain post that never landed, person dequeues later", [cmd("2026-12-25T08:05:00Z")], false],
    ["own command refused, person dequeues later", [own, refusal, cmd("2026-12-25T08:05:00Z", 2)], false],
    ["own command refused", [own, refusal], false],
    ["no command at all", [], false],
  ];
  for (const [name, comments, want] of cases) assertEquals(loopOwnsDequeue(comments, [row], ENQUEUED, LEFT), want, name);
  assertEquals(loopOwnsDequeue([own], [], ENQUEUED, LEFT), false, "no audit row");
  // Same-second: a millisecond audit row before a second-granular comment timestamp.
  assertEquals(loopOwnsDequeue([cmd("2026-12-25T08:00:00Z")], [{ outcome: DEQUEUE_POSTED_OUTCOME, at: "2026-12-25T08:00:00.500Z" }], ENQUEUED, LEFT), true, "same-second post");
  // Identity: a confirmed post names its comment; a person's identical command 30s later is not ours.
  const confirmedRows = [row, { ...row, detail: "posted comment id 1" }];
  assertEquals(loopOwnsDequeue([own], confirmedRows, ENQUEUED, LEFT), true, "confirmed id matches");
  assertEquals(loopOwnsDequeue([cmd("2026-12-25T08:00:30Z", 7)], confirmedRows, ENQUEUED, LEFT), false, "other comment than the confirmed one");
  // A confirmed id is ours even when the post landed past the proximity window (delayed serialSection).
  const late = cmd("2026-12-25T08:02:01Z", 4242);
  assertEquals(loopOwnsDequeue([late], [row, { ...row, detail: "posted comment id 4242" }], ENQUEUED, LEFT), true, "confirmed id beyond window");
  assertEquals(loopOwnsDequeue([late], [row], ENQUEUED, LEFT), false, "unconfirmed post beyond window");
  // A refusal posted after the observed departure cannot revoke it.
  const lateRefusal = comment("> dequeue\n\n## Command not allowed\n\nYou are not allowed to run this command", { id: 60, createdAt: "2026-12-25T08:30:00Z", updatedAt: undefined });
  assertEquals(loopOwnsDequeue([own, lateRefusal], [row], ENQUEUED, LEFT), true, "refusal after leftAt");
});

test("a dequeue audited while comments are read is in the ledger snapshot", async () => {
  const rows: { outcome: string; at: string }[] = [{ outcome: "queued", at: ENQUEUED }];
  const body = status(dequeued({ dequeue_reason: { code: "PR_DEQUEUED", message: "dequeue command" } }));
  const comments = [comment(body), comment("@mergifyio dequeue", { id: 5, login: "operator", createdAt: "2026-12-25T08:00:01Z", updatedAt: undefined })];
  const out = await observeMergifyDeparture(
    {
      loadProtocol: async () => ({ land: { method: "mergify-queue" } }) as never,
      readComments: async () => {
        rows.push({ outcome: DEQUEUE_POSTED_OUTCOME, at: "2026-12-25T08:00:00Z" });
        return comments;
      },
      readRows: async () => [...rows],
    },
    { merged: false, state: "open", mergeQueueEntry: null } as never,
  );
  assertEquals([out?.ownDequeue, out?.event.reason], [true, "withdrawn"]);
});

test("the landed probe classifies a Mergify eviction the timer observed first", async () => {
  const out = await withGithub({ comments: [comment(status(dequeued(), report(true)))] }, () =>
    runLandedProbe(data() as Parameters<typeof runLandedProbe>[0], { repo: REPO, prNumber: NUMBER, prKey: KEY, landedExtensions: 0, jobKey: "j1" }, "tok"),
  );
  assertEquals([out.landedVerdict, out.mergeStatus], ["evicted", "dequeued:failed_checks"]);
  assertEquals((await evictions()).map((r) => r.decision), ["own-failure"]);
});

test("the landed probe reads Mergify's queue check run from GitHub when no comment settles the state (#2097)", async () => {
  const run = (gh: Gh) =>
    withGithub(gh, () => runLandedProbe(data() as Parameters<typeof runLandedProbe>[0], { repo: REPO, prNumber: NUMBER, prKey: KEY, landedExtensions: 0, jobKey: "j1" }, "tok"));
  for (const queueCheckName of ["Mergify Merge Queue", "Mergify — Merge Queue"]) {
    const queued = await run({ comments: [], queueCheck: "in_progress", queueCheckName });
    assertEquals([queued.landedVerdict, queued.landedDetail], ["queued", "Mergify's merge-queue check is `in_progress`: Running merge queue checks"], queueCheckName);
  }
  const none = await run({ comments: [] });
  assertEquals([none.landedVerdict, none.landedQueueSeen], ["waiting", false]);
});

test("the job log is read through a gh that withholds ANSI escapes unless allowed", async () => {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
case "$*" in
  *annotations*) echo '[]' ;;
  *actions/runs/51) echo '{"workflow_id":7}' ;;
  *--allow-escape-sequences*jobs/159/logs) echo 'error: Diff in lib.rs' ;;
  *jobs/159/logs) echo 'the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway' >&2; exit 1 ;;
  *) exit 1 ;;
esac
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const prev = { path: process.env["PATH"], mode: process.env["NANO_PR_GITHUB_TRANSPORT"] };
  process.env["PATH"] = `${bin}${delimiter}${prev.path}`;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "gh";
  try {
    assertEquals(await fetchLinkedCheckFailures(REPO, [{ name: "rustfmt", url: JOB }, { name: "elsewhere", url: "https://github.com/x/y/actions/runs/51/job/159" }], ""), [
      { name: "rustfmt", excerpt: "error: Diff in lib.rs", url: JOB, workflowId: "7" },
      { name: "elsewhere", excerpt: "", url: "https://github.com/x/y/actions/runs/51/job/159" },
    ]);
  } finally {
    process.env["PATH"] = prev.path;
    if (prev.mode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prev.mode;
  }
});

// ── Issue #2058: why Mergify dropped the PR decides who acts. The fixtures are Mergify's own status
// comments on nano-bpm PRs 4605 and 4659 (dropped for a conflict) and 4611 (`@mergifyio dequeue`). ──
const real = (pr: number, edit: (body: string) => string = (b) => b): IssueComment =>
  comment(edit(readFileSync(resolve(import.meta.dirname, `../test/fixtures/mergify/${pr}.md`), "utf8")), { updatedAt: "2026-12-27T16:30:00Z" });
/** The real 4605 payload with its unmet condition replaced, in the report and in the visible text. */
const unmet = (condition: string) => real(4605, (b) => b.replaceAll("`-conflict`", `\`${condition}\``));
/** The real 4605 payload without any explanation: only the generic code is left. */
const unexplained = () => real(4605, (b) => b.replaceAll("Queue conditions are not satisfied", "The pull request left the queue").replaceAll("`-conflict`", ""));
const setStatus = (value: string) => data().table("pull_requests", "pr_key").update(KEY, { status: value });
/** What the merge loop is told once the evicted PR waits at the mergeable gate again. */
async function nextRoute(gh: Gh): Promise<Record<string, unknown> | undefined> {
  // A live owner: the poller publishes nothing for a row without one.
  await data().table("pull_requests", "pr_key").update(KEY, { status: "waiting_merge", process_key: "4242" });
  return (await poll(gh)).find((m) => m.name === "merge-ready")?.variables;
}
const mergeStatuses = (messages: { name: string; variables?: Record<string, unknown> }[]) => messages.map((m) => [m.name, m.variables?.mergeStatus]);

test("#2058: PR_DEQUEUED for a conflict rebases and then queues again; no person is named", async () => {
  for (const pr of [4605, 4659]) {
    await setStatus("queued");
    const gh: Gh = { comments: [real(pr)], mergeable: "dirty" };
    assertEquals(mergeStatuses(await poll(gh)), [["merge-evicted", "dequeued:conflict"]], String(pr));
    assertEquals(await evictions(), [], "a conflict spends no retry budget and is no manual removal");
    assertEquals((await nextRoute(gh))?.mergeState, "conflict", "the rebase path");
    assertEquals((await nextRoute({ ...gh, mergeable: "clean", head: "e".repeat(40) }))?.mergeState, "ready", "queued again after the rebase");
  }
});

test("#2058: the conflict is read from the payload even while GitHub still computes mergeability", async () => {
  assertEquals(mergeStatuses(await poll({ comments: [real(4605)], mergeable: "unknown" })), [["merge-evicted", "dequeued:conflict"]]);
  // Without the report block the visible text still names the condition.
  const visible = parseMergifyDeparture([real(4605, (b) => b.replace(/<!-- mergify:report .* -->/, ""))], ENQUEUED);
  assertEquals([visible?.event.reason, visible?.unmet], ["conflict", ["-conflict"]]);
});

test("#2058: an unmet condition the loop cannot meet escalates naming it", async () => {
  const gh: Gh = { comments: [unmet("label=ready-to-land")] };
  assertEquals(mergeStatuses(await poll(gh)), [["merge-evicted", "dequeued:unmet_condition"]]);
  assertEquals((await evictions()).map((r) => [r.decision, r.checks]), [["unmet-condition", ["label=ready-to-land"]]]);
  const route = await nextRoute(gh);
  assertEquals(route?.mergeState, "dequeued-manual");
  assertStringIncludes(String(route?.failingChecksList), "`label=ready-to-land`");
  assertEquals(String(route?.failingChecksList).includes("A person removed"), false);
});

test("#2058: an unmet condition the gate watches is waited for once, then escalates", async () => {
  const gh: Gh = { comments: [unmet("check-success=build")] };
  await poll(gh);
  assertEquals((await evictions()).map((r) => r.decision), ["condition-wait"]);
  assertEquals((await nextRoute(gh))?.mergeState, "ready");
  // The same head is dropped for it again: waiting did not help, so a person decides.
  await setStatus("queued");
  await data().table("merges", "id").insert({ pr_key: KEY, outcome: "queued", method: "queue-comment", detail: "again", at: "2026-12-27T17:00:00.000Z" });
  const again: Gh = { comments: [{ ...unmet("check-success=build"), id: 11 }].map((c) => ({ ...c, body: c.body.replaceAll("2026-12-27T16:04:35.567544", "2026-12-27T17:05:00.000000") })) };
  await poll(again);
  assertEquals((await evictions()).map((r) => r.decision), ["condition-wait", "unmet-condition"]);
  assertEquals((await nextRoute(again))?.mergeState, "dequeued-manual");
});

test("#2058: a conflict outranks another unmet condition", async () => {
  const gh: Gh = { comments: [unmet("label=ready-to-land")], mergeable: "dirty" };
  assertEquals(mergeStatuses(await poll(gh)), [["merge-evicted", "dequeued:conflict"]]);
  assertEquals((await nextRoute(gh))?.mergeState, "conflict");
});

test("#2058: PR_MANUALLY_DEQUEUED escalates naming the person and is never queued again", async () => {
  const gh: Gh = { comments: [real(4611)] };
  assertEquals(mergeStatuses(await poll(gh)), [["merge-evicted", "dequeued:manual"]]);
  assertEquals((await evictions()).map((r) => r.decision), ["manual"]);
  const route = await nextRoute(gh);
  assertEquals(route?.mergeState, "dequeued-manual");
  assertStringIncludes(String(route?.failingChecksList), "removed by @octocat");
});

test("#2058: with no readable reason the mergeable state decides before a person is blamed", async () => {
  // Still computing: nothing is concluded and the PR stays observed.
  assertEquals(await poll({ comments: [unexplained()], mergeable: "unknown" }), []);
  assertEquals((await data().table("pull_requests", "pr_key").get(KEY))?.status, "queued");
  // In conflict: the rebase path.
  assertEquals(mergeStatuses(await poll({ comments: [unexplained()], mergeable: "dirty" })), [["merge-evicted", "dequeued:conflict"]]);
  assertEquals(await evictions(), []);
  // No conflict: fail safe, never re-queue behind a possible person.
  await setStatus("queued");
  assertEquals(mergeStatuses(await poll({ comments: [unexplained()] })), [["merge-evicted", "dequeued:manual"]]);
  assertEquals((await evictions()).map((r) => r.decision), ["manual"]);
});

test("#2058: only unmet conditions are read, in any nesting", () => {
  const lines = ["Queue conditions are not satisfied:", "> - [ ] any of:", ">   - [ ] `label=a`", ">   - [ ] `label=b`", "> - [x] all of:", ">   - [ ] `label=skipped`", "> - [X] `-draft`", "> - [ ] `#approved-reviews-by>=1`", "Unrelated `code`"];
  const body = status(dequeued({ dequeue_reason: { code: "PR_DEQUEUED", message: "Queue conditions are not satisfied" } }), { notes: [{ title: "Reason", lines }] });
  assertEquals(parseMergifyDeparture([comment(body)], ENQUEUED)?.unmet, ["label=a", "label=b", "#approved-reviews-by>=1"]);
});
