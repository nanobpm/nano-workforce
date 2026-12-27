// Shared pieces of the close-intent restart e2e (issue #1857): the seeded PR, the fake-`gh` install, and
// ONE poller pass over a booted app's real DataLayer. The pass runs the production close+reopen nudge
// (`maybeEnsureFreshHeadRun` with the real `ensureFreshHeadRun` / `reopenPullRequestWithRetry`) on the
// `gh` transport, which `installFakeGh` points at `fake-gh.ts`. The scan snapshot is passed in (so a test
// can replay a delayed or stale scan), and the fresh confirming read goes through `gh pr view` too.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DataLayer } from "@nanobpm/urban";
import { classifyPrLiveness, type PrState, runGh } from "../../app/github.ts";
import { parseMergeProtocol } from "../../app/mergeProtocol.ts";
import { maybeEnsureFreshHeadRun } from "../../app/mergeStage.ts";
import { prs } from "../../app/prSubmit.ts";
import { type FakeGhState, writeFakeGhState } from "./fake-gh.ts";

export const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const REPO = "o/r";
export const NUMBER = 1;
export const KEY = `${REPO}#${NUMBER}`;
export const OWNER = "p1";
export const HEAD = "h1";
export const VIEWER = "nwf-bot";
const REOPEN = parseMergeProtocol({ freshHeadRun: "reopen", land: { method: "gh-merge" } });

/** Writes the fake's initial state and a `gh` shim into `dir`; returns the env a process needs to use it. */
export function installFakeGh(dir: string): { statePath: string; env: Record<string, string> } {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const statePath = join(dir, "gh-state.json");
  const initial: FakeGhState = {
    repo: REPO,
    number: NUMBER,
    viewer: VIEWER,
    state: "OPEN",
    closedAt: null,
    events: [],
    nextEventId: 9000,
    closes: 0,
    reopens: 0,
    calls: [],
    escapes: [],
    hang: null,
    hungPid: null,
    staleViews: [],
  };
  writeFakeGhState(statePath, initial);
  const shim = join(bin, "gh");
  const script = join(APP_ROOT, "e2e/support/fake-gh.ts");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" --experimental-strip-types --no-warnings "${script}" "$@"\n`);
  chmodSync(shim, 0o755);
  return {
    statePath,
    env: { PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_GH_STATE: statePath, NANO_PR_GITHUB_TRANSPORT: "gh" },
  };
}

/** Seeds the tracked PR row the nudge acts on (a live run waiting to merge, no nudge recorded yet). */
export async function seedPr(data: DataLayer): Promise<void> {
  const at = new Date().toISOString();
  await data
    .open()
    .exec("INSERT INTO pull_requests (pr_key, repo, number, url, title, status, process_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
      KEY,
      REPO,
      NUMBER,
      `https://github.com/${REPO}/pull/${NUMBER}`,
      "t",
      "waiting_merge",
      OWNER,
      at,
      at,
    ]);
}

export function scan(state: "open" | "closed"): PrState {
  return {
    merged: false,
    state,
    mergeStateStatus: "BLOCKED",
    failingChecks: 0,
    failingCheckNames: [],
    totalChecks: 0,
    presentCheckNames: [],
    pendingCheckNames: [],
    checkGateConclusions: {},
    isDraft: false,
    headRefOid: HEAD,
    mergeQueueEntry: null,
    unresolvedThreads: 0,
  };
}

/** The fresh confirming read, through `gh pr view` (so the fake can serve it delayed or stale). */
async function readOpenViaGh(repo: string, number: number): Promise<boolean> {
  const v: unknown = JSON.parse(await runGh(["pr", "view", String(number), "--repo", repo, "--json", "state"], { site: "e2e.close-intent-restart" }));
  const state = v !== null && typeof v === "object" ? Reflect.get(v, "state") : undefined;
  return classifyPrLiveness(scan(state === "OPEN" ? "open" : "closed")) === "open";
}

/** One merge-stage nudge pass for the seeded PR, as the poller runs it, over the app's real DataLayer. */
export async function nudgePass(data: DataLayer, scanState: "open" | "closed"): Promise<boolean> {
  const row = await prs(data).get(KEY);
  if (row === null || row === undefined) throw new Error(`no pull_requests row for ${KEY}`);
  return await maybeEnsureFreshHeadRun(data, REPO, NUMBER, KEY, REOPEN, "waiting", scan(scanState), row, undefined, undefined, undefined, undefined, readOpenViaGh);
}
