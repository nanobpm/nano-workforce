// Issue #1140: a draft a PERSON converted to draft is a merge hold; a born-draft (the app's own
// recovered PR, #967) is not. Pins the pure classifier and the adoption warning's honesty.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { adoptedConvergenceWarning } from "./effectiveSettings.ts";
import { classifyDraftHold, isRecoveredDraftBody, RECOVERED_DRAFT_MARKER } from "./github.ts";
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
