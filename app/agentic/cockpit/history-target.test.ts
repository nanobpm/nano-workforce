// Exact-run selection for the Cockpit's auto-opened history (PR review: a regression back to the
// newest session must be caught).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { chooseAgentHistoryTarget } from "../../../pages/cockpit/mount.js";

const sessions = [{ agentInstanceKey: "A-new" }, { agentInstanceKey: "A-old" }];

test("a route-named run wins over the newest session", () => {
  assertEquals(chooseAgentHistoryTarget("A-old", sessions), "A-old");
});

test("a route-named run absent from the session list is still read by key", () => {
  assertEquals(chooseAgentHistoryTarget("A-old", [{ agentInstanceKey: "A-new" }]), "A-old");
  assertEquals(chooseAgentHistoryTarget("A-old", []), "A-old");
});

test("with the preference dropped (focus change) the newest session is used", () => {
  assertEquals(chooseAgentHistoryTarget(undefined, sessions), "A-new");
  assertEquals(chooseAgentHistoryTarget(undefined, []), undefined);
});
