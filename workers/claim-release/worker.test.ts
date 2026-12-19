// claim.release (issue #1349): picks the owning run by `claimOwner`, releases only our ledgered claim.
import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import { setClaimGithubForTests } from "../../app/claim.ts";
import { noopLog } from "../../test/log.ts";
import { freshData } from "../../test/reconcileDb.ts";
import acquire from "../claim-acquire/worker.ts";
import handler from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: job double
const job = (variables: Record<string, unknown>): any => ({ variables, processInstanceKey: "p1" });

test("claim.release: rejects a job without the owning run key", async () => {
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double
  const a: any = { data: freshData().data, engine: null, log: noopLog() };
  await assertRejects(() => handler(job({ claimOwner: "pr" }), a));
});

test("claim.acquire → claim.release: a PR-owned release drops only the PR run's claim", async () => {
  const assignees = new Map<number, string[]>([[3, []]]);
  const restore = setClaimGithubForTests({
    read: async (_r, t) => ({ viewer: "nwf-bot", subjects: [{ kind: "pr", number: Number(t.prNumber), assignees: [...(assignees.get(Number(t.prNumber)) ?? [])] }] }),
    assign: async (_r, n, l) => void assignees.set(n, [...(assignees.get(n) ?? []), l]),
    unassign: async (_r, n, l) => void assignees.set(n, (assignees.get(n) ?? []).filter((x) => x !== l)),
    viewer: async () => "nwf-bot",
  });
  try {
    // biome-ignore lint/suspicious/noExplicitAny: AppApi double
    const a: any = { data: freshData().data, engine: null, log: noopLog() };
    const got = await acquire(job({ repo: "o/r", claimOwnerKey: "o/r#3", claimPrNumber: 3 }), a);
    assertEquals(got.claimOutcome, "claimed");
    assertEquals(await handler(job({ claimOwner: "feature", featureKey: "o/r#1", prKey: "o/r#3" }), a), { claimReleased: "" });
    assertEquals(assignees.get(3), ["nwf-bot"]);
    assertEquals(await handler(job({ claimOwner: "pr", featureKey: "o/r#1", prKey: "o/r#3" }), a), { claimReleased: "#3" });
    assertEquals(assignees.get(3), []);
  } finally {
    restore();
  }
});
