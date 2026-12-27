// Unit coverage for the compiled delivery-graph cell's post-push PR create/adopt (issue #1201).
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { changedReconcileFields, type DeliveryPrIo, deliveryPrBody, reconcileDeliveryPr, shouldReconcileDeliveryPr } from "./deliveryPrReconcile.ts";
import { type HeadPr, isRecoveredDraftBody } from "./github.ts";

const BASE = { repo: "owner/repo", base: "main", branch: "feat/open-abc", nodeId: "open", status: "opened", question: null, pr: null };

function io(opts: { prs?: HeadPr[] | null; head?: string | null; aheadBy?: number; listThrows?: boolean; created?: number }): DeliveryPrIo & { creates: { draft: boolean; head: string; base: string }[] } {
  const creates: { draft: boolean; head: string; base: string }[] = [];
  return {
    creates,
    listPrs: async () => {
      if (opts.listThrows) throw new Error("API rate limit exceeded");
      return opts.prs === undefined ? [] : opts.prs;
    },
    branch: async () => (opts.head === undefined ? "sha1" : opts.head),
    compare: async () => ({ status: "ahead", aheadBy: opts.aheadBy ?? 2, behindBy: 0, commitMessages: ["feat: x"] }),
    createPr: async (_repo, head, base, _t, _b, draft) => {
      creates.push({ draft, head, base });
      return { number: opts.created ?? 9, url: "u" };
    },
  };
}

test("adopts the single open PR on the cell branch into its base", async () => {
  const r = await reconcileDeliveryPr(BASE, io({ prs: [{ number: 5, url: "u", state: "open", baseRef: "main" }] }), "t");
  assertEquals(r.reconciled, true);
  assertEquals(r.pr, "owner/repo#5");
  assertEquals(r.status, "opened");
});

test("opens a READY PR from the supervisor-pushed branch when the agent reported a terminal success", async () => {
  const x = io({});
  const r = await reconcileDeliveryPr(BASE, x, "t");
  assertEquals(r.pr, "owner/repo#9");
  assertEquals(x.creates, [{ draft: false, head: "feat/open-abc", base: "main" }]);
});

test("a false auth escalation (the sandbox could not push) reconciles into a DRAFT PR and clears the question", async () => {
  const x = io({});
  const r = await reconcileDeliveryPr({ ...BASE, status: "escalated", question: "git push failed: could not read Username for 'https://github.com'", supervisorPushed: true }, x, "t");
  assertEquals(r.reconciled, true);
  assertEquals(r.question, null);
  assertEquals(x.creates[0]?.draft, true);
});

test("passes through: existing pr, genuine question, non-completion, unpushed branch, not ahead, ambiguous, missing inputs", async () => {
  assertEquals(shouldReconcileDeliveryPr("opened", null, "owner/repo#1"), false);
  assertEquals(shouldReconcileDeliveryPr("escalated", "Should getUser() throw or return null?", null), false);
  assertEquals(shouldReconcileDeliveryPr("blocked", null, null), false);
  assertEquals((await reconcileDeliveryPr(BASE, io({ head: null }), "t")).reconciled, false);
  assertEquals((await reconcileDeliveryPr(BASE, io({ aheadBy: 0 }), "t")).reconciled, false);
  const two = [{ number: 1, url: "u", state: "open", baseRef: "main" }, { number: 2, url: "u", state: "open", baseRef: "main" }];
  const amb = await reconcileDeliveryPr(BASE, io({ prs: two }), "t");
  assertEquals(amb.reconciled, false);
  assert(amb.evidence?.startsWith("ambiguous"), "ambiguity is reported");
  const none = await reconcileDeliveryPr({ ...BASE, repo: "" }, io({}), "t");
  assertEquals(none.reconciled, false);
  assertEquals(none.pr, null);
});

test("a thrown GitHub read is surfaced for classification and never reconciles", async () => {
  const r = await reconcileDeliveryPr(BASE, io({ listThrows: true }), "t");
  assertEquals(r.reconciled, false);
  assert(r.lookupError instanceof Error, "the failure is handed to the worker to classify");
});

test("a thrown compare or create is surfaced for retry classification, never swallowed into an escalation", async () => {
  const cmpThrows: DeliveryPrIo = { ...io({}), compare: async () => { throw new Error("HTTP 502"); } };
  const a = await reconcileDeliveryPr(BASE, cmpThrows, "t");
  assertEquals(a.reconciled, false);
  assert(a.lookupError instanceof Error, "compare failure reaches the worker");
  const createThrows: DeliveryPrIo = { ...io({}), createPr: async () => { throw new Error("API rate limit exceeded"); } };
  const b = await reconcileDeliveryPr(BASE, createThrows, "t");
  assertEquals(b.reconciled, false);
  assert(b.lookupError instanceof Error, "create failure reaches the worker");
});

test("an omitted base resolves the repository default branch before adopting/creating", async () => {
  const x = { ...io({}), defaultBranch: async () => "trunk" };
  const r = await reconcileDeliveryPr({ ...BASE, base: "" }, x, "t");
  assertEquals(r.pr, "owner/repo#9");
  assertEquals(x.creates, [{ draft: false, head: "feat/open-abc", base: "trunk" }]);
  const unresolved = await reconcileDeliveryPr({ ...BASE, base: "" }, { ...io({}), defaultBranch: async () => null }, "t");
  assertEquals(unresolved.reconciled, false);
  const thrown = await reconcileDeliveryPr({ ...BASE, base: "" }, { ...io({}), defaultBranch: async () => { throw new Error("ETIMEDOUT"); } }, "t");
  assert(thrown.lookupError instanceof Error, "default-branch failure reaches the worker");
});

test("an auth-only escalation is NOT overridden unless the supervisor's CURRENT push succeeded", async () => {
  const q = "git push failed: could not read Username for 'https://github.com'";
  const prs = [{ number: 3, url: "u", state: "open", baseRef: "main" }];
  for (const supervisorPushed of [undefined, false]) {
    const r = await reconcileDeliveryPr({ ...BASE, status: "escalated", question: q, supervisorPushed }, io({ prs }), "t");
    assertEquals(r.reconciled, false);
    assertEquals(r.question, q);
  }
});

test("a rejected non-string status (false / 0) is preserved verbatim and never reconciled", async () => {
  const prs = [{ number: 3, url: "u", state: "open", baseRef: "main" }];
  for (const status of [false, 0]) {
    const r = await reconcileDeliveryPr({ ...BASE, status }, io({ prs }), "t");
    assertEquals(r.reconciled, false);
    assertEquals(r.status, status);
  }
});

test("a skipped producer is never reconciled into an adopted/opened PR from the reused branch", async () => {
  assertEquals(shouldReconcileDeliveryPr("skipped", null, null), false);
  assertEquals(shouldReconcileDeliveryPr("skipped", "git push failed: could not read Username for 'https://github.com'", null, true), false);
  const x = io({ prs: [{ number: 5, url: "u", state: "open", baseRef: "main" }] });
  const r = await reconcileDeliveryPr({ ...BASE, status: "skipped" }, x, "t");
  assertEquals(r.reconciled, false);
  assertEquals(r.status, "skipped");
  assertEquals(r.pr, null);
  assertEquals(x.creates.length, 0);
});

test("the opened recovery PR body carries the shared recovered-draft marker (never classified as a human hold)", () => {
  assert(isRecoveredDraftBody(deliveryPrBody("open", "feat/open-abc")), "the body is recognised as an nwf recovery draft");
});

test("#1201 review: changedReconcileFields returns only the fields the reconcile changed", () => {
  // Reconciled `{opened, null, null}` → only `pr` changes; the unchanged status/question must NOT be
  // re-written (an equal-value write escapes the node-local seed toward the shared root).
  assertEquals(changedReconcileFields({ status: "opened", pr: null, question: null }, { status: "opened", pr: "o/r#7", question: null }), { pr: "o/r#7" });
  // An unreconciled result (incl. one that already carries a pr) writes nothing at all.
  assertEquals(changedReconcileFields({ status: "opened", pr: "o/r#3", question: null }, { status: "opened", pr: "o/r#3", question: null }), {});
  assertEquals(changedReconcileFields({ status: "done" }, { status: "done", pr: null, question: null }), {});
  // An auth-fault escalation that reconciles clears its question and adopts a success status.
  assertEquals(changedReconcileFields({ status: "needs_input", pr: null, question: "fix auth" }, { status: "opened", pr: "o/r#9", question: null }), { pr: "o/r#9", status: "opened", question: null });
});

test("issue #1201 review: an operator Continue on a blocked result adopts the existing remote PR, but never opens one", async () => {
  const blocked = { ...BASE, status: "blocked" };
  const adopt = io({ prs: [{ number: 7, url: "u", state: "open", baseRef: "main" }] });
  const r = await reconcileDeliveryPr({ ...blocked, continued: true }, adopt, "t");
  assertEquals(r.reconciled, true);
  assertEquals(r.pr, "owner/repo#7");
  assertEquals((await reconcileDeliveryPr(blocked, adopt, "t")).reconciled, false, "without Continue a blocked result passes through");
  const none = io({});
  const n = await reconcileDeliveryPr({ ...blocked, continued: true }, none, "t");
  assertEquals(n.reconciled, false);
  assertEquals(none.creates.length, 0, "a Continue never opens a PR");
  assertEquals((await reconcileDeliveryPr({ ...BASE, status: "skipped", continued: true }, adopt, "t")).reconciled, false);
});

test("issue #1201 review: a Continue on a SUCCESS status with no existing PR stays adopt-only (never opens one)", async () => {
  const none = io({});
  const r = await reconcileDeliveryPr({ ...BASE, status: "opened", continued: true }, none, "t");
  assertEquals(r.reconciled, false);
  assertEquals(none.creates.length, 0, "a Continue never opens a PR, whatever the status");
});

test("issue #1189 review: an agent-reported PR outside the cell's repository is dropped, never enrolled", async () => {
  const foreign = await reconcileDeliveryPr({ ...BASE, pr: "other/repo#4" }, io({}), "t");
  assertEquals(foreign.pr, null);
  assert(foreign.evidence?.includes("not in the cell's repository"));
  assertEquals((await reconcileDeliveryPr({ ...BASE, pr: "garbage" }, io({}), "t")).pr, null);
  assertEquals((await reconcileDeliveryPr({ ...BASE, pr: "Owner/Repo#4" }, io({}), "t")).pr, "Owner/Repo#4");
});
