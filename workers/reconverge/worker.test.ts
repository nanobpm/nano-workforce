// pr.reconverge (issue #939): findings on a head-current review hand the PR back to the ONE canonical
// convergence entry (`submitPr`), declaring the merge-loop instance as the hand-off source.
import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "#test-assert";
import { noopLog } from "../../test/log.ts";
import { makeHandler, makeReadLiveness, type FetchPrHead, type ReadLiveness, type Submit } from "./worker.ts";

// Deterministic liveness stub for hand-off tests: never reach the real GitHub transport.
const openLive: ReadLiveness = async () => "open";
const nullHead = (async () => null) as unknown as FetchPrHead;

// Issue #959: a reconverge hand-off can fire AFTER the PR landed out-of-band (a gate override /
// Mergify / a manual merge). Re-entering `submitPr` on a landed PR would restart a redundant
// convergence loop against a deleted head branch (the nano-bpm#1579 clone incident). The worker must
// instead stamp the row `merged` (so the merge-aware derivation reports `merged`, not `abandoned`,
// when the instance then ends), record the already-merged audit row, and end the loop cleanly — NOT
// reconverge.
test("an already-merged PR ends the loop cleanly instead of reconverging (#959)", async () => {
  const merges: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const app = {
    data: {
      table: (name: string) => ({
        get: async () => (name === "pull_requests" ? { auto_resolve_escalations: 0 } : undefined),
        find: async () => [],
        findOne: async () => undefined,
        insert: async (r: Record<string, unknown>) => (merges.push(r), 1),
        update: async (_k: string, patch: Record<string, unknown>) => (updates.push(patch), undefined),
      }),
      source: () => ({ on: () => {}, off: () => {}, emit: () => {} }),
    },
    engine: { createInstance: async () => ({ processInstanceKey: "retro-1" }) },
    log: noopLog(),
  } as any;
  let submitted = false;
  const submit = (async () => {
    submitted = true;
    return { prKey: "acme/w#7", processKey: "999" };
  }) as unknown as Submit;
  const head = (async () => ({ headRef: "feat/x", headSha: "b".repeat(40), baseRef: "main", headRepo: "acme/w" })) as unknown as FetchPrHead;
  const live: ReadLiveness = async () => "merged";
  const out = await makeHandler(submit, head, live)({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app);
  // Ends cleanly — NO reconverge submit, no mergeStatus routing (the loop completes at MergeReconverged).
  assertEquals(submitted, false);
  assertEquals(out, {});
  // The row is stamped landed (merged_at set) so the derivation reports `merged` on termination.
  assert(updates.some((u) => u.status === "merged" && typeof u.merged_at === "string"), "row must be stamped merged");
  // The audit trail carries the already-merged landing (alongside the reconverge-findings record).
  const landing = merges.filter((m) => m.outcome === "merged");
  assertEquals(landing.length, 1);
  assertEquals(landing[0].method, "already-merged");
});

// Issue #1047: with the `ux_merges_merged_pr` fence installed, a REDELIVERED already-merged hand-off
// (the merged row is already recorded) must not throw on the insert — it completes cleanly.
test("a replayed already-merged hand-off does not trip the merged-row unique fence (#1047)", async () => {
  const merges: Record<string, unknown>[] = [{ pr_key: "acme/w#7", outcome: "merged", method: "squash" }];
  const app = {
    data: {
      table: (name: string) => ({
        get: async () => (name === "pull_requests" ? { auto_resolve_escalations: 0 } : undefined),
        find: async () => [],
        findOne: async (q: Record<string, unknown>) =>
          name === "merges" ? (merges.find((m) => m.pr_key === q.pr_key && m.outcome === q.outcome) ?? null) : undefined,
        insert: async (r: Record<string, unknown>) => {
          if (r.outcome === "merged" && merges.some((m) => m.outcome === "merged")) throw new Error("UNIQUE constraint failed: merges.pr_key");
          merges.push(r);
          return 1;
        },
        update: async () => undefined,
      }),
      source: () => ({ on: () => {}, off: () => {}, emit: () => {} }),
    },
    engine: { createInstance: async () => ({ processInstanceKey: "retro-1" }) },
    log: noopLog(),
  } as any;
  const submit = (async () => ({ prKey: "acme/w#7", processKey: "999" })) as unknown as Submit;
  const out = await makeHandler(submit, nullHead, async () => "merged")({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app);
  assertEquals(out, {});
  assertEquals(merges.filter((m) => m.outcome === "merged").length, 1);
});

// The guard must NOT fire on a still-open PR: the normal reconverge hand-off proceeds.
test("a still-open PR proceeds with the normal reconverge hand-off", async () => {
  const app = {
    data: {
      table: (name: string) => ({
        get: async () => (name === "pull_requests" ? { auto_resolve_escalations: 0 } : undefined),
        insert: async () => 1,
        update: async () => undefined,
      }),
    },
    engine: {},
    log: noopLog(),
  } as any;
  let submitted = false;
  const submit = (async () => {
    submitted = true;
    return { prKey: "acme/w#7", processKey: "999" };
  }) as unknown as Submit;
  const head = (async () => ({ headRef: "feat/x", headSha: "b".repeat(40), baseRef: "main", headRepo: "acme/w" })) as unknown as FetchPrHead;
  const live: ReadLiveness = async () => "open";
  const out = await makeHandler(submit, head, live)({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app);
  assertEquals(submitted, true);
  assertEquals(out, {});
});

// An unreadable liveness read (transport hiccup) must not block a genuine reconverge — fail open.
test("an unreadable liveness read falls through to the normal hand-off (fail-open)", async () => {
  const app = {
    data: {
      table: (name: string) => ({
        get: async () => (name === "pull_requests" ? { auto_resolve_escalations: 0 } : undefined),
        insert: async () => 1,
        update: async () => undefined,
      }),
    },
    engine: {},
    log: noopLog(),
  } as any;
  let submitted = false;
  const submit = (async () => {
    submitted = true;
    return { prKey: "acme/w#7", processKey: "999" };
  }) as unknown as Submit;
  const head = (async () => ({ headRef: "feat/x", headSha: "b".repeat(40), baseRef: "main", headRepo: "acme/w" })) as unknown as FetchPrHead;
  const live: ReadLiveness = async () => {
    throw new Error("github unreachable");
  };
  await makeHandler(submit, head, live)({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app);
  assertEquals(submitted, true);
});

test("re-submits through submitPr with auto-merge on and handoffFrom = this merge-loop instance", async () => {
  const merges: Record<string, unknown>[] = [];
  const app = {
    data: {
      table: (name: string) => ({
        get: async () => (name === "pull_requests" ? { auto_resolve_escalations: 1 } : undefined),
        insert: async (r: Record<string, unknown>) => (merges.push(r), 1),
      }),
    },
    engine: {},
    log: noopLog(),
  } as any;
  let args: unknown[] = [];
  const submit = (async (...a: unknown[]) => {
    args = a;
    return { prKey: "acme/w#7" };
  }) as unknown as Submit;
  await makeHandler(submit, nullHead, openLive)({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app);
  assertEquals((args[2] as { prKey: string }).prKey, "acme/w#7");
  assertEquals(args[7], false, "no re-gate on human approval");
  assertEquals(args[8], true, "steward opt-in carried from the row");
  assertEquals(args[9], true, "auto-merge stays on");
  assertEquals(args[10], "4242", "hand-off source is this merge-loop instance");
  assertEquals(args[4], "persisted", "the run's persisted round budget is kept, never reset to the default (#1088)");
  assertEquals(merges[0].outcome, "reconverge");
});

// Issue #941 review: `submitPr` can return `processKey: null` after rewriting the row to
// `converging` with no owner (a create-instance failure window). Completing the job successfully
// then ends the merge loop at `MergeReconverged`, leaving the PR with NO live convergence or merge
// instance to advance it. The worker must throw on a null process key so the job stays retryable
// instead of stranding the PR.
test("throws on a null processKey so the hand-off stays retryable (#941)", async () => {
  const app = {
    data: {
      table: (name: string) => ({
        get: async () => (name === "pull_requests" ? { auto_resolve_escalations: 0 } : undefined),
        insert: async () => 1,
      }),
    },
    engine: {},
    log: noopLog(),
  } as any;
  const submit = (async () => ({ prKey: "acme/w#7", processKey: null })) as unknown as Submit;
  const err = await assertRejects(
    () => makeHandler(submit, nullHead, openLive)({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app),
    Error,
    "null processKey",
  );
  assertStringIncludes(err.message, "acme/w#7");
});

// Issue #941 round-4 review (Copilot "previously missed", high): the world checkpoint is written
// ONLY by the convergence loop's `pr.persist-round` — a merge-stage rebase/fix-ci push advances the
// PR head WITHOUT updating the checkpoint. On a durable-resume fleet a reconverge hand-off that
// re-enters `submitPr` on the checkpoint therefore provisions the fresh convergence agent at the
// PRE-MERGE tree, not the head whose review raised the findings. The hand-off must carry the
// CURRENT PR head SHA as `submitPr`'s restore override.
test("hands off at the CURRENT PR head, not the stale convergence checkpoint (#941 round 4)", async () => {
  const app = {
    data: {
      table: (name: string) => ({
        get: async () => (name === "pull_requests" ? { auto_resolve_escalations: 0 } : undefined),
        insert: async () => 1,
      }),
    },
    engine: {},
    log: noopLog(),
  } as any;
  let args: unknown[] = [];
  const submit = (async (...a: unknown[]) => {
    args = a;
    return { prKey: "acme/w#7", processKey: "999" };
  }) as unknown as Submit;
  const head = (async () => ({
    headRef: "feat/x",
    headSha: "b".repeat(40),
    baseRef: "main",
    headRepo: "acme/w",
  })) as unknown as FetchPrHead;
  await makeHandler(submit, head, openLive)({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app);
  assertEquals(args[11], "b".repeat(40), "the restore override is the live PR head SHA");
});

test("a head read that resolves no SHA degrades to the checkpoint restore (no override)", async () => {
  const app = {
    data: {
      table: (name: string) => ({
        get: async () => (name === "pull_requests" ? { auto_resolve_escalations: 0 } : undefined),
        insert: async () => 1,
      }),
    },
    engine: {},
    log: noopLog(),
  } as any;
  let args: unknown[] = [];
  const submit = (async (...a: unknown[]) => {
    args = a;
    return { prKey: "acme/w#7", processKey: "999" };
  }) as unknown as Submit;
  const head = (async () => null) as unknown as FetchPrHead;
  await makeHandler(submit, head, openLive)({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app);
  assertEquals(args[11], null, "no live head SHA → no override (checkpoint restore, the pre-fix behaviour)");
});

// Issue #956 review (Copilot thread 4547353262): a merge-stage reconverge re-enters `submitPr`
// WITHOUT the run's operator custom instructions, so the replacement convergence loop runs
// unsteered (and `submitPr`'s run-scoped reopen resets `custom_instructions` to 0). The worker must
// read the durable text off the PR row (`custom_instructions_text`, stamped by `submitPr`) and pass
// it through, so convergence → merge → reconvergence keeps the steering.
test("preserves the run's custom instructions across the merge→reconvergence handoff (#956)", async () => {
  const app = {
    data: {
      table: (name: string) => ({
        get: async () =>
          name === "pull_requests"
            ? { auto_resolve_escalations: 1, custom_instructions_text: "  commit as josh.wulf@camunda.com  " }
            : undefined,
        insert: async () => 1,
      }),
    },
    engine: {},
    log: noopLog(),
  } as any;
  let args: unknown[] = [];
  const submit = (async (...a: unknown[]) => {
    args = a;
    return { prKey: "acme/w#7", processKey: "999" };
  }) as unknown as Submit;
  const head = (async () => null) as unknown as FetchPrHead;
  await makeHandler(submit, head, openLive)({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app);
  assertEquals(args[12], "  commit as josh.wulf@camunda.com  ", "the durable instruction text rides the handoff into the fresh convergence run");
});

test("a PR row with no stored instructions hands off with null (no steering)", async () => {
  const app = {
    data: {
      table: (name: string) => ({
        get: async () => (name === "pull_requests" ? { auto_resolve_escalations: 0, custom_instructions_text: null } : undefined),
        insert: async () => 1,
      }),
    },
    engine: {},
    log: noopLog(),
  } as any;
  let args: unknown[] = [];
  const submit = (async (...a: unknown[]) => {
    args = a;
    return { prKey: "acme/w#7", processKey: "999" };
  }) as unknown as Submit;
  const head = (async () => null) as unknown as FetchPrHead;
  await makeHandler(submit, head, openLive)({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app);
  assertEquals(args[12], null, "no stored text → null (the fresh run's prompts stay byte-identical to no-instructions)");
});

// A PR closed WITHOUT merging before the hand-off must be settled abandoned via the canonical
// `abandonClosedPr` (row + plan tasks + audit) — never resubmitted into a replacement run.
function closedApp(intent: Record<string, unknown> | undefined = undefined) {
  const merges: Record<string, unknown>[] = [];
  const prUpdates: Record<string, unknown>[] = [];
  const app = {
    data: {
      table: (name: string) => ({
        get: async () =>
          name === "pull_requests" ? { pr_key: "acme/w#7", process_key: "4242", auto_resolve_escalations: 0 } : name === "pr_close_intents" ? intent : undefined,
        find: async () => [],
        findOne: async () => null,
        insert: async (r: Record<string, unknown>) => (name === "merges" && merges.push(r), 1),
        update: async (_k: string, patch: Record<string, unknown>) => (name === "pull_requests" && prUpdates.push(patch), undefined),
        upsert: async () => undefined,
      }),
      // Raw SQL surface: the terminal claim (closedPrIsGone) + repo-lock release (issue #1316). The
      // claim is held for job 4242, which owns the row.
      open: () => ({
        exec: async () => ({ changed: 1 }),
        tx: async <T>(fn: (t: unknown) => Promise<T>): Promise<T> => fn(undefined),
        query: async (_sql: string, params: unknown[] = []) => (params[0] === "acme/w#7" && params[1] === "4242" ? [{ held: 1 }] : []),
      }),
    },
    engine: {},
    log: noopLog(),
  } as any;
  return { app, merges, prUpdates };
}

test("a closed-unmerged PR is abandoned and no replacement run is submitted", async () => {
  const { app, merges, prUpdates } = closedApp();
  let submitted = false;
  const submit = (async () => {
    submitted = true;
    return { prKey: "acme/w#7", processKey: "999" };
  }) as unknown as Submit;
  const live: ReadLiveness = async () => "closed";
  const out = await makeHandler(submit, nullHead, live)({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app);
  assertEquals(submitted, false);
  assertEquals(out, {});
  assert(merges.some((m) => m.outcome === "abandoned" && m.method === "pr-closed"), "closed audit row written");
  assert(prUpdates.some((u) => u.status === "abandoned"), "row settled abandoned");
});

// PR #1791 review: a CLOSED read during nwf's own close+reopen nudge must NOT abandon the owner — the
// hand-off routes through the shared `closedPrIsGone` gate and CONTINUES the hand-off (never parks the
// merge loop on an incident that close-intent recovery would not resume).
test("a CLOSED read with an in-flight close intent is not abandoned; the hand-off continues", async () => {
  const intent = { pr_key: "acme/w#7", state: "closed-observed", head: "abc", requested_at: "t", updated_at: "t" };
  const { app, merges, prUpdates } = closedApp(intent);
  let submitted = false;
  const submit = (async () => ((submitted = true), { prKey: "acme/w#7", processKey: "999" })) as unknown as Submit;
  const live: ReadLiveness = async () => "closed";
  await makeHandler(submit, nullHead, live)({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app);
  assertEquals(submitted, true, "the hand-off proceeds instead of throwing");
  assert(!merges.some((m) => m.outcome === "abandoned"), "no abandon audit");
  assert(!prUpdates.some((u) => u.status === "abandoned"), "row not abandoned");
});

// A CLOSED first read that a fresh re-read finds reopened is not terminal either.
test("a CLOSED read that the fresh re-read finds OPEN is not abandoned", async () => {
  const { app, prUpdates } = closedApp();
  const reads: Array<"open" | "closed"> = ["closed", "open"];
  const live: ReadLiveness = async () => reads.shift() ?? "open";
  let submitted = false;
  const submit = (async () => ((submitted = true), { prKey: "acme/w#7", processKey: "999" })) as unknown as Submit;
  await makeHandler(submit, nullHead, live)({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app);
  assertEquals(submitted, true, "a reopened PR reconverges normally");
  assert(!prUpdates.some((u) => u.status === "abandoned"), "row not abandoned");
});

// PR #1864 review: CLOSED refreshed to MERGED takes the merged exit — no replacement run.
test("a CLOSED read that the fresh re-read finds MERGED settles merged, never reconverges", async () => {
  const { app, prUpdates } = closedApp();
  const reads: Array<"merged" | "closed"> = ["closed", "merged"];
  const live: ReadLiveness = async () => reads.shift() ?? "merged";
  let submitted = false;
  const submit = (async () => ((submitted = true), { prKey: "acme/w#7", processKey: "999" })) as unknown as Submit;
  await makeHandler(submit, nullHead, live)({ processInstanceKey: "4242", variables: { prKey: "acme/w#7" } } as any, app);
  assertEquals(submitted, false, "no reconverge on a merged PR");
  assert(prUpdates.some((u) => u.status === "merged"), "row settled merged");
  assert(!prUpdates.some((u) => u.status === "abandoned"), "row not abandoned");
});

test("a human assessment `fix:` answer rides the hand-off as instructions (#1037)", async () => {
  const app = {
    data: {
      table: (name: string) => ({
        get: async () => (name === "pull_requests" ? { custom_instructions_text: "base" } : undefined),
        insert: async () => 1,
      }),
    },
    engine: {},
    log: noopLog(),
  } as any;
  let args: unknown[] = [];
  const submit = (async (...a: unknown[]) => {
    args = a;
    return { prKey: "acme/w#7", processKey: "999" };
  }) as unknown as Submit;
  const head = (async () => null) as unknown as FetchPrHead;
  await makeHandler(submit, head, openLive)(
    { processInstanceKey: "4242", variables: { prKey: "acme/w#7", assessmentAnswer: "fix: bound the pool" } } as any,
    app,
  );
  const text = String(args[12]);
  assertEquals(text.startsWith("base\n\n"), true);
  assertEquals(text.includes("fix: bound the pool"), true);
});

// PR #1791 review: the production liveness reader must bypass the snapshot cache on EVERY read, so
// the CLOSED re-confirmation never reuses the first CLOSED snapshot of a PR reopened in between.
test("the production liveness reader always reads fresh (uncached)", async () => {
  const seen: unknown[] = [];
  const read = makeReadLiveness((async (_r: string, _n: number, _t: string, opts?: unknown) => {
    seen.push(opts);
    return null;
  }) as never);
  await read("o/r", 1);
  await read("o/r", 1);
  assertEquals(seen.length, 2);
  for (const o of seen) assertEquals((o as { fresh?: boolean }).fresh, true);
});
