// A fake `gh` CLI for the draft-until-converged e2e (issue #2063). It serves ONE pull request of a repo that
// opted in, from a JSON state file (`FAKE_GH_STATE`), and models what the feature depends on:
//   - a push starts CI, whose required job is SKIPPED while the PR is a draft;
//   - marking the PR ready starts the one full CI run, a second after the transition;
//   - requesting Copilot reviews the current head.
// Every mutation is counted, and any invocation it doesn't know fails and is recorded (`readEscapes`).
//
// Run by a generated `gh` shell shim (`installDraftGh`), never directly.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = "acme/widgets";
export const NUMBER = 77;
export const REQUIRED = "build";

interface Run {
  id: number;
  sha: string;
  at: string;
  conclusion: "SKIPPED" | "SUCCESS";
}

export interface DraftGhState {
  shas: string[];
  isDraft: boolean;
  readyAt: string[];
  mergedAt: string | null;
  /** The head each successful merge landed. */
  merged: string[];
  runs: Run[];
  reviews: { sha: string; at: string }[];
  /** `ready`, `draft`, `close`, `review` and `merge`, in order. */
  mutations: string[];
}

export function readDraftGh(path: string): DraftGhState {
  // biome-ignore lint/plugin: test-only JSON state written by this module
  return JSON.parse(readFileSync(path, "utf8")) as DraftGhState;
}

/** Invocations the fake didn't know. Their own append-only file: reads run concurrently with mutations. */
export function readEscapes(path: string): string[] {
  const file = `${path}.escapes`;
  return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n") : [];
}

function write(path: string, s: DraftGhState): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s));
  renameSync(tmp, path);
}

/** GitHub timestamps have whole-second precision. */
const iso = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
const head = (s: DraftGhState): string => s.shas[s.shas.length - 1] ?? "";

function startCi(s: DraftGhState, atMs: number): void {
  s.runs.push({ id: s.runs.length + 1, sha: head(s), at: iso(atMs), conclusion: s.isDraft ? "SKIPPED" : "SUCCESS" });
}

/** A push to the PR branch: a new head, and the CI run it starts. */
export function pushHead(path: string): void {
  const s = readDraftGh(path);
  s.shas.push(String(s.shas.length + 1).repeat(40));
  startCi(s, Date.now());
  write(path, s);
}

/** Writes the initial draft and a `gh` shim into `dir`; returns the env the app needs to use it. */
export function installDraftGh(dir: string): { statePath: string; env: Record<string, string> } {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const statePath = join(dir, "gh-state.json");
  write(statePath, { shas: [], isDraft: true, readyAt: [], mergedAt: null, merged: [], runs: [], reviews: [], mutations: [] });
  pushHead(statePath);
  const shim = join(bin, "gh");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" --experimental-strip-types --no-warnings "${fileURLToPath(import.meta.url)}" "$@"\n`);
  chmodSync(shim, 0o755);
  return {
    statePath,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_GH_STATE: statePath,
      NANO_PR_GITHUB_TRANSPORT: "gh",
      NANO_PR_GITHUB_HTTP_CLIENT: "off",
      GITHUB_TOKEN: "",
    },
  };
}

/** One check run in the GraphQL shape (also the `gh pr view` rollup's, which ignores the extra fields). */
const checkRun = (r: Run): object => ({
  __typename: "CheckRun",
  databaseId: r.id,
  fullDatabaseId: String(r.id),
  name: REQUIRED,
  status: "COMPLETED",
  conclusion: r.conclusion,
  startedAt: r.at,
  completedAt: r.at,
  detailsUrl: `https://example.com/runs/${r.id}`,
  checkSuite: {
    createdAt: r.at,
    status: "COMPLETED",
    app: { databaseId: 1, slug: "github-actions" },
    workflowRun: { event: "pull_request", runNumber: r.id, runAttempt: 1, workflow: { databaseId: 1, name: "CI" } },
  },
});

/** The pull request in the GraphQL shape. */
function graphqlPr(s: DraftGhState): Record<string, unknown> {
  const contexts = s.runs.filter((r) => r.sha === head(s)).map(checkRun);
  const page = { hasNextPage: false, endCursor: null };
  const rollup = {
    state: "SUCCESS",
    contexts: { pageInfo: page, nodes: contexts },
    fpContexts: { checkRunCount: contexts.length, checkRunCountsByState: [], statusContextCount: 0, statusContextCountsByState: [] },
    fpStates: { pageInfo: page, nodes: contexts },
  };
  const transitions = s.readyAt.map((createdAt) => ({ __typename: "ReadyForReviewEvent", createdAt }));
  return {
    ...cliPr(s),
    reviewDecision: null,
    mergeQueueEntry: null,
    fpThreads: { totalCount: 0 },
    reviewThreads: { pageInfo: page, nodes: [] },
    lastReady: { nodes: transitions.slice(-1) },
    timelineItems: { filteredCount: transitions.length, nodes: transitions },
    commits: { nodes: [{ commit: { oid: head(s), statusCheckRollup: rollup } }] },
  };
}

/** The pull request in the `gh pr view --json` shape. */
function cliPr(s: DraftGhState): Record<string, unknown> {
  return {
    number: NUMBER,
    title: "feat: widgets",
    body: "Widgets.\n\n<!-- nwf:first-push-draft -->",
    url: `https://github.com/${REPO}/pull/${NUMBER}`,
    state: s.mergedAt === null ? "OPEN" : "MERGED",
    mergedAt: s.mergedAt,
    closedAt: s.mergedAt,
    isDraft: s.isDraft,
    headRefOid: head(s),
    headRefName: "feat/widgets",
    baseRefName: "main",
    mergeable: "MERGEABLE",
    mergeStateStatus: s.isDraft ? "DRAFT" : "CLEAN",
    updatedAt: s.runs[s.runs.length - 1]?.at ?? null,
    author: { login: "nwf-bot" },
    labels: [],
    files: [],
    isCrossRepository: false,
    statusCheckRollup: s.runs.filter((r) => r.sha === head(s)).map(checkRun),
  };
}

/** The pull request in the REST shape. */
function restPr(s: DraftGhState): Record<string, unknown> {
  const repo = { full_name: REPO };
  return {
    number: NUMBER,
    title: "feat: widgets",
    body: cliPr(s).body,
    state: s.mergedAt === null ? "open" : "closed",
    draft: s.isDraft,
    merged: s.mergedAt !== null,
    merged_at: s.mergedAt,
    mergeable: true,
    mergeable_state: s.isDraft ? "draft" : "clean",
    user: { login: "nwf-bot" },
    head: { sha: head(s), ref: "feat/widgets", repo },
    base: { sha: "b".repeat(40), ref: "main", repo },
    commits: s.shas.length,
    labels: [],
    requested_reviewers: [],
  };
}

const PROTOCOL = JSON.stringify({ autoMerge: false, draftUntilConverged: true, freshHeadRun: "ready", waitForChecks: true, land: { method: "gh-merge" }, requiredChecks: [REQUIRED] });

/** Resources this repo really doesn't have: a 404 is the right answer, not an escape. */
const ABSENT = ["/contents/AGENTS.md", "/branches/main/protection"];

/** The response to a read, or `undefined` for one the fake doesn't know. */
function read(s: DraftGhState, args: string[]): unknown {
  const joined = args.join(" ");
  if (args[0] === "--version") return "gh version 2.90.0 (2026-01-01)\n";
  if (args[0] === "pr" && args[1] === "view" && args[2] === String(NUMBER)) return cliPr(s);
  if (args[0] === "repo" && args[1] === "view" && args[2] === REPO) return { defaultBranchRef: { name: "main" } };
  if (args[0] !== "api") return undefined;
  if (args[1] === "graphql") {
    if (joined.includes("viewer{login}")) return { data: { viewer: { login: "nwf-bot" } } };
    if (!/pullRequest\(number/.test(joined)) return undefined;
    const pr = graphqlPr(s);
    const payload = JSON.stringify({ data: { rateLimit: { cost: 1 }, repository: { pullRequest: pr, [`p${NUMBER}`]: pr, mergeQueue: null, mq0: null } } });
    return args.includes("-i") ? `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n${payload}` : payload;
  }
  const path = args.find((a) => a.startsWith("repos/")) ?? args[1] ?? "";
  const rest = path.replace(`repos/${REPO}`, "").split("?")[0];
  const list = (items: unknown[]): unknown => (args.includes("--slurp") ? [items] : items);
  if (rest === "/contents/.github/merge-protocol.json") return PROTOCOL;
  if (rest === `/pulls/${NUMBER}` || rest === `/issues/${NUMBER}`) return restPr(s);
  if (rest === `/issues/${NUMBER}/labels`) return list([]);
  if (rest === "/git/ref/heads/feat/widgets") return { ref: "refs/heads/feat/widgets", object: { type: "commit", sha: head(s) } };
  if (rest === "/branches/main") return { name: "main", protected: false, commit: { sha: "b".repeat(40) } };
  if (rest === "/rules/branches/main" || rest === `/pulls/${NUMBER}/comments` || rest === `/issues/${NUMBER}/comments` || rest === `/issues/${NUMBER}/events`) return list([]);
  if (rest === `/pulls/${NUMBER}/commits`) return list(s.shas.map((sha) => ({ sha, commit: { message: "work" }, author: { login: "nwf-bot" }, parents: [{ sha: "b".repeat(40) }] })));
  if (rest === `/issues/${NUMBER}/timeline`) {
    return list(s.reviews.flatMap((r) => [
      { event: "review_requested", created_at: r.at, requested_reviewer: { login: "Copilot" } },
      { event: "copilot_work_started", created_at: r.at },
      { event: "reviewed", submitted_at: r.at, user: { login: "copilot-pull-request-reviewer[bot]" } },
    ]));
  }
  if (rest === `/pulls/${NUMBER}/reviews`) {
    return list(s.reviews.map((r, i) => ({ id: i + 1, user: { login: "copilot-pull-request-reviewer[bot]" }, body: "Approval recommended", state: "COMMENTED", commit_id: r.sha, submitted_at: r.at })));
  }
  if (rest === `/pulls/${NUMBER}/requested_reviewers`) return { users: [], teams: [] };
  return undefined;
}

function mutate(s: DraftGhState, args: string[]): boolean {
  if (args[0] !== "pr" || args[2] !== String(NUMBER)) return false;
  if (args[1] === "ready" && !args.includes("--undo")) {
    s.mutations.push("ready");
    const now = Date.now();
    s.isDraft = false;
    s.readyAt.push(iso(now));
    startCi(s, now + 1_000);
    return true;
  }
  if (args[1] === "edit" && args.includes("@copilot")) {
    s.mutations.push("review");
    s.reviews.push({ sha: head(s), at: iso(Date.now()) });
    return true;
  }
  if (args[1] === "merge") {
    s.mutations.push("merge");
    s.merged.push(head(s));
    s.mergedAt = iso(Date.now());
    return true;
  }
  return false;
}

function main(): void {
  const path = process.env.FAKE_GH_STATE ?? "";
  const args = process.argv.slice(2);
  const s = readDraftGh(path);
  if (mutate(s, args)) {
    write(path, s);
    return;
  }
  const out = read(s, args);
  if (out !== undefined) {
    process.stdout.write(typeof out === "string" ? out : JSON.stringify(out));
    return;
  }
  if (!ABSENT.some((p) => args.some((a) => a.startsWith(`repos/${REPO}${p}`)))) appendFileSync(`${path}.escapes`, `${args.join(" ")}\n`);
  process.stderr.write("gh: Not Found (HTTP 404)\n");
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
