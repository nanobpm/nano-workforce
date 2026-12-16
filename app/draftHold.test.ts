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
