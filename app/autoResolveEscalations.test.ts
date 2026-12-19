// Issue #1357: the project-level default for the escalation-steward opt-in.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
  adoptsAutoResolveEscalations,
  autoResolveEscalationsDefault,
  explicitAutoResolveEscalations,
  promotesAutoResolveEscalationsSource,
  resolveAutoResolveEscalations,
} from "./autoResolveEscalations.ts";

test("autoResolveEscalationsDefault: false unless the env key is truthy", () => {
  assertEquals(autoResolveEscalationsDefault({}), false);
  assertEquals(autoResolveEscalationsDefault({ NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT: "  " }), false);
  assertEquals(autoResolveEscalationsDefault({ NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT: "false" }), false);
  assertEquals(autoResolveEscalationsDefault({ NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT: "bogus" }), false);
  for (const v of ["true", "TRUE", "1", "yes", "on"]) {
    assertEquals(autoResolveEscalationsDefault({ NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT: v }), true);
  }
});

test("resolveAutoResolveEscalations: explicit wins (incl. false over a true default); absent takes the default", () => {
  const on = { NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT: "true" };
  assertEquals(resolveAutoResolveEscalations(undefined, on), { value: true, source: "default" });
  assertEquals(resolveAutoResolveEscalations(null, on), { value: true, source: "default" });
  assertEquals(resolveAutoResolveEscalations(false, on), { value: false, source: "explicit" });
  assertEquals(resolveAutoResolveEscalations(true, {}), { value: true, source: "explicit" });
  assertEquals(resolveAutoResolveEscalations(undefined, {}), { value: false, source: "default" });
});

test("explicitAutoResolveEscalations: only a boolean field counts as passed", () => {
  assertEquals(explicitAutoResolveEscalations({ autoResolveEscalations: true }), true);
  assertEquals(explicitAutoResolveEscalations({ autoResolveEscalations: false }), false);
  assertEquals(explicitAutoResolveEscalations({ autoResolveEscalations: "true" }), undefined);
  assertEquals(explicitAutoResolveEscalations({}), undefined);
  assertEquals(explicitAutoResolveEscalations(undefined), undefined);
});

test("adoptsAutoResolveEscalations: adoption inherits the project default exactly like a fresh submit", () => {
  const on = { NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT: "true" };
  // An omitted field on a live subject adopts the default-on opt-in, as a fresh submit would seed it.
  assertEquals(adoptsAutoResolveEscalations(resolveAutoResolveEscalations(undefined, on), { flag: 0 }), true);
  // Explicit false never widens; an already-on flag is a no-op.
  assertEquals(adoptsAutoResolveEscalations(resolveAutoResolveEscalations(false, on), { flag: 0 }), false);
  assertEquals(adoptsAutoResolveEscalations(resolveAutoResolveEscalations(true, on), { flag: 1 }), false);
});

test("promotesAutoResolveEscalationsSource: only a same-value explicit request over default provenance (PR #1371)", () => {
  const ex = (value: boolean) => ({ value, source: "explicit" as const });
  assertEquals(promotesAutoResolveEscalationsSource(ex(false), { flag: 0, source: "default" }), true);
  assertEquals(promotesAutoResolveEscalationsSource(ex(true), { flag: 1, source: "default" }), true);
  assertEquals(promotesAutoResolveEscalationsSource(ex(false), { flag: 1, source: "default" }), false);
  assertEquals(promotesAutoResolveEscalationsSource(ex(false), { flag: 0, source: "explicit" }), false);
  assertEquals(promotesAutoResolveEscalationsSource({ value: false, source: "default" }, { flag: 0, source: "default" }), false);
});
