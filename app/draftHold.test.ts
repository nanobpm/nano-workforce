// Issue #1140: a draft a PERSON converted to draft is a merge hold; a born-draft (the app's own
// recovered PR, #967) is not. Pins the pure classifier and the adoption warning's honesty.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { adoptedConvergenceWarning } from "./effectiveSettings.ts";
import { classifyDraftHold, FIRST_PUSH_DRAFT_MARKER, isRecoveredDraftBody, RECOVERED_DRAFT_MARKER, shouldPromoteFirstPushDraft } from "./github.ts";
import { recoveredPrBody } from "./implementReconcile.ts";

test("classifyDraftHold: the latest draft transition decides; unreadable stays unknown (#1140)", () => {
  assertEquals(classifyDraftHold([], true), false, "a verified recovered born draft is the app's own");
  assertEquals(classifyDraftHold([]), true, "an unverified born draft (a human opened it as draft) is a hold");
  assertEquals(classifyDraftHold([{ type: "ConvertToDraftEvent" }]), true);
  assertEquals(classifyDraftHold([{ type: "ConvertToDraftEvent" }, { type: "ReadyForReviewEvent" }]), false);
  assertEquals(classifyDraftHold([{ type: "ReadyForReviewEvent" }, { type: "ConvertToDraftEvent" }]), true);
  assertEquals(classifyDraftHold(null), null);
});

test("adoptedConvergenceWarning names only what the request asked for (#1140)", () => {
  const plain = adoptedConvergenceWarning({ autoMerge: false, autoResolveEscalations: false });
  assertEquals(plain.includes("autoResolveEscalations=true"), false, "never claims an unrequested steward opt-in");
  assertEquals(plain.includes("autoMerge=false"), true);
  assertEquals(adoptedConvergenceWarning({ autoMerge: undefined, autoResolveEscalations: true }).includes("autoResolveEscalations=true"), true);
});

test("recovered-draft provenance: only the app's recovered body is exempt (#1140)", () => {
  const body = recoveredPrBody("o/r#1", "feat/x");
  assertEquals(body.includes(RECOVERED_DRAFT_MARKER), true);
  assertEquals(isRecoveredDraftBody(body), true);
  assertEquals(isRecoveredDraftBody(body.replace(RECOVERED_DRAFT_MARKER, "")), true, "legacy recovered body stays recognised");
  assertEquals(isRecoveredDraftBody("WIP: my own draft"), false);
  assertEquals(isRecoveredDraftBody(null), false);
});

// PR #1314 review: BOTH nwf recovery builders mark their drafts as the app's own — the feature-run
// blocked reconcile (`reconcilePrBody`) too, including legacy pre-marker bodies on existing PRs.
test("isRecoveredDraftBody recognises feature-reconcile drafts, new and legacy (#1140)", async () => {
  const { reconcilePrBody } = await import("./featureReconcile.ts");
  const body = reconcilePrBody("o/r#5", "feat/x");
  assertEquals(isRecoveredDraftBody(body), true, "a fresh feature-reconcile body carries the marker");
  assertEquals(isRecoveredDraftBody(body.replace(RECOVERED_DRAFT_MARKER, "")), true, "the legacy body is recognised");
  assertEquals(isRecoveredDraftBody("Opened as draft, please review."), false, "a human draft is not");
});

test("parseDraftTimelineNodes: null or unrecognised nodes are unreadable, never 'no hold' (PR #1314 review)", async () => {
  const { parseDraftTimelineNodes } = await import("./github.ts");
  assertEquals(parseDraftTimelineNodes([null]), null);
  assertEquals(parseDraftTimelineNodes([{ __typename: "Other" }]), null);
  assertEquals(parseDraftTimelineNodes([{ __typename: "ConvertToDraftEvent" }, {}]), null);
  assertEquals(classifyDraftHold(parseDraftTimelineNodes([null])), null);
  assertEquals(parseDraftTimelineNodes([{ __typename: "ReadyForReviewEvent" }]), [{ type: "ReadyForReviewEvent" }]);
});

test("first-push draft (#846): the marker is nwf provenance, so a born first-push draft is never a human hold", () => {
  const body = `Implements X.\n\n${FIRST_PUSH_DRAFT_MARKER}`;
  assertEquals(isRecoveredDraftBody(body), true);
  assertEquals(classifyDraftHold([], isRecoveredDraftBody(body)), false);
});

test("shouldPromoteFirstPushDraft (#846): only an unheld first-push draft is promoted", () => {
  const body = `Implements X.\n\n${FIRST_PUSH_DRAFT_MARKER}`;
  assertEquals(shouldPromoteFirstPushDraft(true, body, []), true, "born first-push draft");
  assertEquals(shouldPromoteFirstPushDraft(false, body, []), false, "already ready");
  assertEquals(shouldPromoteFirstPushDraft(true, "WIP: my own draft", []), false, "a human draft");
  assertEquals(shouldPromoteFirstPushDraft(true, `x ${RECOVERED_DRAFT_MARKER}`, []), false, "a recovered draft waits for merge-stage validation");
  assertEquals(shouldPromoteFirstPushDraft(true, body, [{ type: "ReadyForReviewEvent" }, { type: "ConvertToDraftEvent" }]), false, "a person re-drafted it: a hold");
  assertEquals(shouldPromoteFirstPushDraft(true, body, null), false, "unreadable timeline fails closed");
  assertEquals(shouldPromoteFirstPushDraft(true, null, []), false);
});

test("promoteFirstPushDraft (#846 review): ownership is re-checked before the mutation, and the ready request is deadline-bounded", async () => {
  const { promoteFirstPushDraft } = await import("./github.ts");
  const prevTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevFetch = globalThis.fetch;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  const seen: string[] = [];
  const body = `x\n${FIRST_PUSH_DRAFT_MARKER}`;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const q = String(JSON.parse(String(init?.body ?? "{}")).query ?? "");
    if (q.includes("isDraft body")) {
      seen.push("read");
      return new Response(JSON.stringify({ data: { repository: { pullRequest: { isDraft: true, body, timelineItems: { nodes: [] } } } } }));
    }
    seen.push(q.includes("mutation") ? "mutation" : "id");
    // A stalled ready request: only the caller's abort signal can end it.
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  }) as typeof fetch;
  try {
    assertEquals(await promoteFirstPushDraft("o/r", 1, "t", 200, async () => false), "not-applicable", "lost ownership: never mutate");
    assertEquals(seen, ["read"]);
    seen.length = 0;
    assertEquals(await promoteFirstPushDraft("o/r", 1, "t", 200, async () => true), "failed", "a stalled ready request times out");
    assertEquals(seen[0], "read");
    assertEquals(seen.includes("id"), true);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevTransport;
  }
});
