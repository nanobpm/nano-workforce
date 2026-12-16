// Issue #1140: a draft a PERSON converted to draft is a merge hold; a born-draft (the app's own
// recovered PR, #967) is not. Pins the pure classifier and the adoption warning's honesty.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { adoptedConvergenceWarning } from "./effectiveSettings.ts";
import { classifyDraftHold } from "./github.ts";

test("classifyDraftHold: the latest draft transition decides; unreadable stays unknown (#1140)", () => {
  assertEquals(classifyDraftHold([]), false, "born draft (no convert event) is the app's own recovered draft");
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
