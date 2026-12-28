// End-to-end proof of `draftUntilConverged` (issues #2051, #2063): the real app, the real convergence and
// merge loops and the real pollers, against a fake GitHub (support/fake-gh-draft.ts). Only the agents are
// stubbed. Review rounds run on the draft, the PR is marked ready once, and it merges on the CI run that
// transition started.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertThatResponse, type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { pollMerges } from "../app/mergeStage.ts";
import { pollReviews } from "../app/reviewStage.ts";
import { installDraftGh, NUMBER, pushHead, REPO, readDraftGh, readEscapes } from "./support/fake-gh-draft.ts";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KEY = `${REPO}#${NUMBER}`;

describe("draft until converged (issue #2063)", () => {
  let dir: string;
  let statePath: string;
  let app: TestApp;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    dir = testTmpDir("nwf-draft-e2e-");
    const gh = installDraftGh(dir);
    statePath = gh.statePath;
    for (const [k, v] of Object.entries(gh.env)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  });

  afterEach(async () => {
    await app?.stop();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  /** `settle()` doesn't wait for a handler blocked on a real `gh` process, so drain until no job is running. */
  async function quiesce(): Promise<void> {
    const deadline = Date.now() + 60_000;
    for (;;) {
      await app.settle();
      const { jobs } = app.snapshot();
      const running = Array.isArray(jobs) ? jobs.filter((j: { state?: string }) => j.state === "Activated") : [];
      if (running.length === 0) return;
      assert.ok(Date.now() < deadline, `jobs still running: ${JSON.stringify(running)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  test("two review rounds stay on the draft, then one promotion, one full CI run and the merge", async () => {
    const draftAtRound: boolean[] = [];
    await app.engine.registerWorker("senior:pr-review", () => {
      draftAtRound.push(readDraftGh(statePath).isDraft);
      if (draftAtRound.length > 2) return { status: "converged", summary: "nothing left" };
      pushHead(statePath);
      return { status: "addressed", summary: "fixed a finding", addressed: 1 };
    });
    await app.engine.registerWorker("senior:scope-classify", () => ({ scopeBlocked: false, scopeBlockReason: "" }));
    await app.engine.registerWorker("senior:adversarial-review", () => ({ status: "clean", findings: [] }));

    assertThatResponse(await app.api!.call("startConvergenceLoop", { body: { pr: KEY } })).hasStatus(201);
    const prs = app.db.table<{ pr_key: string; status: string; last_nudge_at: string | null }>("pull_requests", "pr_key");
    const status = async () => (await prs.findOne({ pr_key: KEY }))?.status;
    const seen: unknown[] = [];
    for (let pass = 0; pass < 12 && (await status()) !== "merged"; pass++) {
      await quiesce();
      seen.push([pass, await status(), draftAtRound.length, readDraftGh(statePath).mutations.join()]);
      // The nudge cooldown is real time: let it have elapsed by the next pass.
      await prs.update(KEY, { last_nudge_at: null });
      await pollReviews(app.db, app.engine, "");
      await pollMerges(app.db, app.engine, "");
      await quiesce();
    }
    const gh = readDraftGh(statePath);
    assert.equal(await status(), "merged", JSON.stringify(seen));
    assert.deepEqual(draftAtRound, [true, true, true], "every review round ran on the draft");
    assert.deepEqual(gh.mutations, ["review", "review", "ready", "merge"], "marked ready exactly once, after the last review");
    const head = gh.shas[gh.shas.length - 1];
    assert.deepEqual(
      gh.runs.filter((r) => r.conclusion !== "SKIPPED").map((r) => r.sha),
      [head],
      "one full CI run, on the converged head",
    );
    assert.deepEqual(gh.merged, [head]);
    assert.deepEqual(readEscapes(statePath), [], "every GitHub call was served by the fake");
  });
});
