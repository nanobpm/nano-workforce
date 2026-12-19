// Issue #1059: every start door echoes `effective` — derived from the SEEDED variable map, so the
// echo always equals what the engine instance carries.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { customInstructionsWarnings, deriveEffectiveSettings, maxRoundsClampWarnings, reconcileAdoption } from "./effectiveSettings.ts";

test("deriveEffectiveSettings: reads every setting from the seeded variables", () => {
  const eff = deriveEffectiveSettings({
    converge: true,
    autoMerge: false,
    convergeOnly: true,
    maxRounds: 4,
    readinessProbes: [{ kind: "capability", target: "owner/up#1" }],
    probeTimeout: "P2D",
    probePollEvery: "PT15S",
    autoResolveEscalations: true,
    autoResolveEscalationsSource: "default",
    customInstructions: "be terse",
    baseBranch: "epic/x",
    agentSlaTimeout: "PT4H",
    agentSlaSource: "label:size:large",
    implementAgentSlaTimeout: "PT3H",
    implementAgentSlaSource: "type:senior:feature",
  });
  assertEquals(eff, {
    converge: true,
    autoMerge: false,
    convergeOnly: true,
    maxRounds: 4,
    blockedOn: ["owner/up#1"],
    readiness: { timeout: "P2D", pollEvery: "PT15S" },
    autoResolveEscalations: true,
    autoResolveEscalationsSource: "default",
    customInstructions: { present: true, length: 8 },
    baseBranch: "epic/x",
    agentSla: { timeout: "PT4H", source: "label:size:large" },
    implementAgentSla: { timeout: "PT3H", source: "type:senior:feature" },
  });
});

test("deriveEffectiveSettings: an unseeded setting is null, never a guessed default", () => {
  assertEquals(deriveEffectiveSettings({}), {
    converge: null,
    autoMerge: null,
    convergeOnly: null,
    maxRounds: null,
    blockedOn: null,
    readiness: null,
    autoResolveEscalations: false,
    autoResolveEscalationsSource: null,
    customInstructions: { present: false, length: 0 },
    baseBranch: null,
    agentSla: null,
    implementAgentSla: null,
  });
});

test("customInstructionsWarnings: blank is ignored, padding is trimmed", () => {
  assertEquals(customInstructionsWarnings("   ").length, 1);
  assertEquals(customInstructionsWarnings(" x ").length, 1);
  assertEquals(customInstructionsWarnings("x"), []);
  assertEquals(customInstructionsWarnings(undefined), []);
});

test("deriveEffectiveSettings: blockedOn redacts credential-bearing probe targets (never echoes raw secrets)", () => {
  const eff = deriveEffectiveSettings({
    readinessProbes: [
      { kind: "command", target: "curl -H 'Authorization: token s3cret' x" },
      { kind: "http", target: "https://user:s3cret@example.com/health" },
      { target: "opaque-s3cret" },
      { kind: "capability", target: "owner/up#1" },
    ],
  });
  const shown = eff.blockedOn ?? [];
  assertEquals(shown.length, 4);
  assertEquals(shown.some((t) => t.includes("s3cret")), false);
  assertEquals(shown[0], "<redacted>");
  assertEquals(shown[2], "<redacted>");
  assertEquals(shown[3], "owner/up#1");
});

test("reconcileAdoption: refused autoMerge reason names the requested direction (PR #1311)", () => {
  const snap = { autoResolveEscalations: false, maxRounds: 10, maxRoundsSource: "explicit" as const, hasCustomInstructions: false, customInstructionsLength: 0 };
  const merging = { ...snap, autoMerge: true };
  const reviewOnly = { ...snap, autoMerge: false };
  const narrow = reconcileAdoption({ autoMerge: false }, { before: merging, after: merging, dependsOnBefore: [], dependsOnAfter: [] });
  assertEquals(narrow.ignored.length, 1);
  assertEquals(/no longer be narrowed/.test(narrow.ignored[0]?.reason ?? ""), true);
  const widen = reconcileAdoption({ autoMerge: true }, { before: reviewOnly, after: reviewOnly, dependsOnBefore: [], dependsOnAfter: [] });
  assertEquals(/enable auto-merge/.test(widen.ignored[0]?.reason ?? ""), true);
});

test("reconcileAdoption: a repeated maxRounds equal to the live budget is unchanged, a differing one is ignored with its origin (PR #1311)", () => {
  const base = { autoMerge: true, autoResolveEscalations: false, hasCustomInstructions: false, customInstructionsLength: 0 };
  const legacy = { ...base, maxRounds: 20, maxRoundsSource: "legacy-default" as const };
  const same = reconcileAdoption({ maxRounds: 20 }, { before: legacy, after: legacy, dependsOnBefore: [], dependsOnAfter: [] });
  assertEquals(same.unchanged, ["maxRounds"]);
  assertEquals(same.ignored, []);
  const diff = reconcileAdoption({ maxRounds: 7 }, { before: legacy, after: legacy, dependsOnBefore: [], dependsOnAfter: [] });
  assertEquals(diff.ignored.map((i) => i.field), ["maxRounds"]);
  assertEquals(/\(20, the legacy default\)/.test(diff.ignored[0]?.reason ?? ""), true);
  const explicit = { ...base, maxRounds: 5, maxRoundsSource: "explicit" as const };
  const ex = reconcileAdoption({ maxRounds: 9 }, { before: explicit, after: explicit, dependsOnBefore: [], dependsOnAfter: [] });
  assertEquals(/\(5, explicitly set\)/.test(ex.ignored[0]?.reason ?? ""), true);
  assertEquals(reconcileAdoption({ maxRounds: 5 }, { before: explicit, after: explicit, dependsOnBefore: [], dependsOnAfter: [] }).unchanged, ["maxRounds"]);
});

test("reconcileAdoption: an unreadable live budget is never unchanged — the requested maxRounds fails clearly (PR #1311)", () => {
  const unknown = {
    autoMerge: true,
    autoResolveEscalations: false,
    hasCustomInstructions: false,
    customInstructionsLength: 0,
    maxRounds: null,
    maxRoundsSource: "unknown" as const,
    maxRoundsError: "engine down",
  };
  const r = reconcileAdoption({ maxRounds: 20 }, { before: unknown, after: unknown, dependsOnBefore: [], dependsOnAfter: [] });
  assertEquals(r.unchanged, []);
  assertEquals(r.applied, []);
  assertEquals(r.ignored.map((i) => i.field), ["maxRounds"]);
  assertEquals(/could not be read: engine down/.test(r.ignored[0]?.reason ?? ""), true);
});

test("reconcileAdoption: discarded dependency references are ignored with a reason, not unchanged (issue #1328)", () => {
  const snap = { autoMerge: true, autoResolveEscalations: false, maxRounds: 10, maxRoundsSource: "explicit" as const, hasCustomInstructions: false, customInstructionsLength: 0 };
  const r = reconcileAdoption(
    { dependsOn: ["garbage"] },
    { before: snap, after: snap, dependsOnBefore: [], dependsOnAfter: [], dependsOnDiscarded: [{ ref: "garbage", reason: "not a PR reference" }] },
  );
  assertEquals(r.unchanged, []);
  assertEquals(r.ignored.length, 1);
  assertEquals(r.ignored[0]?.field, "dependsOn");
  assertEquals(/garbage.*not a PR reference/.test(r.ignored[0]?.reason ?? ""), true);
  const mixed = reconcileAdoption(
    { dependsOn: ["o/r#2", "o/r#1"] },
    { before: snap, after: snap, dependsOnBefore: [], dependsOnAfter: ["o/r#2"], dependsOnDiscarded: [{ ref: "o/r#1", reason: "a PR cannot depend on itself" }] },
  );
  assertEquals(mixed.applied.map((a) => a.field), ["dependsOn"]);
  assertEquals(mixed.ignored.map((a) => a.field), ["dependsOn"]);
  const none = reconcileAdoption({ dependsOn: [] }, { before: snap, after: snap, dependsOnBefore: [], dependsOnAfter: [] });
  assertEquals(none.unchanged, ["dependsOn"]);
});

test("reconcileAdoption: a clamped maxRounds is reported as ignored with the clamp, never folded into unchanged (issue #1426)", () => {
  const base = { autoMerge: true, autoResolveEscalations: false, hasCustomInstructions: false, customInstructionsLength: 0 };
  const live = { ...base, maxRounds: 100, maxRoundsSource: "explicit" as const };
  const r = reconcileAdoption({ maxRounds: 100, maxRoundsRequested: 500 }, { before: live, after: live, dependsOnBefore: [], dependsOnAfter: [] });
  assertEquals(r.unchanged, []);
  assertEquals(r.ignored.map((i) => i.field), ["maxRounds"]);
  assertEquals(/requested 500 was clamped to 100/.test(r.ignored[0]?.reason ?? ""), true);
  assertEquals(maxRoundsClampWarnings(500, 100), ["maxRounds 500 was clamped to 100"]);
  assertEquals(maxRoundsClampWarnings(5, 5), []);
  assertEquals(maxRoundsClampWarnings(undefined, 20), []);
});

test("reconcileAdoption: discarded dependency references are listed as ignored with their reasons (issue #1426)", () => {
  const s = { autoMerge: true, autoResolveEscalations: false, hasCustomInstructions: false, customInstructionsLength: 0, maxRounds: 20, maxRoundsSource: "explicit" as const };
  const r = reconcileAdoption(
    { dependsOn: ["junk", "o/r#2"] },
    { before: s, after: s, dependsOnBefore: [], dependsOnAfter: ["o/r#2"], dependsOnDiscarded: [{ ref: "junk", reason: "not a PR reference" }] },
  );
  assertEquals(r.applied.map((a) => a.field), ["dependsOn"]);
  assertEquals(r.ignored, [{ field: "dependsOn", reason: 'discarded "junk" (not a PR reference)' }]);
});
