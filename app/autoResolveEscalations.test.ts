// Issue #1357: the project-level default for the escalation-steward opt-in.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
  adoptsAutoResolveEscalations,
  autoResolveEscalationsDefault,
  explicitAutoResolveEscalations,
  inheritExplicitAutoResolveEscalations,
  promotesAutoResolveEscalationsSource,
  repositoryAutoResolveDefaults,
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

// Issue #1703: repository-scoped defaults.
test("resolveAutoResolveEscalations: repository default applies per repo; explicit (incl. false) wins; project default is the fallback", () => {
  const env = { NANO_AUTO_RESOLVE_ESCALATIONS_REPOS: "acme/one, Acme/Two=false", NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT: "false" };
  assertEquals(resolveAutoResolveEscalations(undefined, env, "acme/one"), { value: true, source: "default" });
  assertEquals(resolveAutoResolveEscalations(undefined, env, "ACME/ONE"), { value: true, source: "default" });
  assertEquals(resolveAutoResolveEscalations(undefined, env, "https://github.com/acme/one.git"), { value: true, source: "default" });
  assertEquals(resolveAutoResolveEscalations(undefined, env, "https://github.com/acme/one.git/"), { value: true, source: "default" });
  assertEquals(resolveAutoResolveEscalations(undefined, env, "https://github.com/acme/one/"), { value: true, source: "default" });
  assertEquals(resolveAutoResolveEscalations(undefined, env, "acme/two"), { value: false, source: "default" });
  assertEquals(resolveAutoResolveEscalations(undefined, env, "acme/other"), { value: false, source: "default" });
  assertEquals(resolveAutoResolveEscalations(false, env, "acme/one"), { value: false, source: "explicit" });
  assertEquals(resolveAutoResolveEscalations(true, env, "acme/two"), { value: true, source: "explicit" });
  // A repository opt-out beats an enabled project default; unlisted repos keep the project default.
  const on = { ...env, NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT: "true" };
  assertEquals(resolveAutoResolveEscalations(undefined, on, "acme/two").value, false);
  assertEquals(resolveAutoResolveEscalations(undefined, on, "acme/other").value, true);
  // Nothing is enabled by default, and no repo argument means the project default only.
  assertEquals(resolveAutoResolveEscalations(undefined, {}, "acme/one").value, false);
  assertEquals(resolveAutoResolveEscalations(undefined, env).value, false);
});

test("repositoryAutoResolveDefaults: ignores malformed entries; malformed values fail closed", () => {
  const m = repositoryAutoResolveDefaults({ NANO_AUTO_RESOLVE_ESCALATIONS_REPOS: "notarepo, a/b=maybe, c/d=on" });
  assertEquals([...m.entries()], [["a/b", false], ["c/d", true]]);
});

test("a repository default never overrides a recorded explicit opt-out on retry", () => {
  const env = { NANO_AUTO_RESOLVE_ESCALATIONS_REPOS: "acme/one" };
  const incoming = resolveAutoResolveEscalations(undefined, env, "acme/one");
  assertEquals(inheritExplicitAutoResolveEscalations(incoming, { flag: 0, source: "explicit" }), { value: false, source: "explicit" });
  assertEquals(adoptsAutoResolveEscalations(incoming, { flag: 0, source: "explicit" }), false);
  assertEquals(adoptsAutoResolveEscalations(incoming, { flag: 0, source: "default" }), true);
});
