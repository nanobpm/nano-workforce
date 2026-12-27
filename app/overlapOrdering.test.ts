// Tests for app/overlapOrdering.ts — split out of app/service.test.ts (issue #1473).

import { withDependencyLock } from "./overlapOrdering.ts";
import { submitPr } from "./prSubmit.ts";
import { assertEquals } from "#test-assert";
import { test } from "node:test";
import { adoptHead, adoptLoop, withGithubOff } from "../test/serviceHarness.ts";


// PR #1314 review: adopting with a dependency waits on the PR's dependency lock (`unionDependencies`),
// which the land-time `pr.merge` worker holds through landing. The hold must be applied BEFORE that
// wait, so a worker still holding the lock re-reads `merge_requested = 0` at its late intent checks.
test("a review-only adopter applies the merge-stage hold before waiting on the dependency lock (issue #1140)", async () => {
  await withGithubOff(async () => {
    const pr = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
    const merging = adoptLoop("waiting_merge", "ACTIVE", "2026-01-01T00:00:00.000Z");
    const rows = merging.data.table("pull_requests", "pr_key") as any;
    await rows.update(pr.prKey, { merge_requested: 1 });
    let release: () => void = () => {};
    let seenByWorker: unknown;
    const worker = withDependencyLock(pr.prKey, async () => {
      await new Promise<void>((r) => (release = r));
      seenByWorker = (await rows.get(pr.prKey))?.merge_requested;
    });
    const adopting = submitPr(merging.data, merging.engine, pr, ["owner/repo#15"], 20, false, null, false, false, false);
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    assertEquals((await rows.get(pr.prKey))?.merge_requested, 0, "hold applied while the merge worker holds the lock");
    release();
    await worker;
    assertEquals(adoptHead(await adopting), { prKey: pr.prKey, alreadyRunning: true });
    assertEquals(seenByWorker, 0, "the lock-holding worker's late intent check sees the withdrawal");
  });
});
