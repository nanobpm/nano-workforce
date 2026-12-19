import { test } from "node:test";
import assert from "node:assert/strict";
import { isGeneratedPath, minorFindingsNote, triageAdversarialFindings } from "./adversarialTriage.ts";

test("triage: a minor-only result yields NO blocking findings (does not re-dispatch)", () => {
  const t = triageAdversarialFindings("src/a.ts:3: rename for clarity (minor)\nsrc/b.ts:9: tiny doc gap (low)");
  assert.equal(t.blocking.length, 0);
  assert.equal(t.minor.length, 2);
});

test("triage: blocking-tagged and untagged findings block (fail closed)", () => {
  const t = triageAdversarialFindings("src/a.ts:3: fail-open on null (blocking)\nsrc/b.ts:9: missing await\nsrc/c.ts:1: nit (minor)");
  assert.deepEqual(
    t.blocking.map((f) => f.path),
    ["src/a.ts", "src/b.ts"],
  );
  assert.equal(t.minor.length, 1);
});

test("triage: findings on generated files are excluded", () => {
  const t = triageAdversarialFindings(
    "nano-generated/operations.ts:4: wrong type (blocking)\nsrc/runtime.gen.ts:700: regex bypass (high)\nsrc/real.ts:1: bug (blocking)",
  );
  assert.equal(t.generated.length, 2);
  assert.deepEqual(
    t.blocking.map((f) => f.path),
    ["src/real.ts"],
  );
});

test("triage: JSON-object findings carry their severity and path", () => {
  const t = triageAdversarialFindings('{"path":"src/x.ts","severity":"minor","text":"nit"}\n{"path":"a.gen.ts","severity":"blocking"}');
  assert.equal(t.minor.length, 1);
  assert.equal(t.generated.length, 1);
  assert.equal(t.blocking.length, 0);
});

test("triage: the explicit minor channel is always minor", () => {
  const t = triageAdversarialFindings("", "src/a.ts:1: something (blocking)");
  assert.equal(t.blocking.length, 0);
  assert.equal(t.minor.length, 1);
});

test("triage: blank input is clean", () => {
  const t = triageAdversarialFindings("  \n", null);
  assert.equal(t.blocking.length + t.minor.length + t.generated.length, 0);
});

test("isGeneratedPath", () => {
  assert.equal(isGeneratedPath("app/runtime.gen.ts"), true);
  assert.equal(isGeneratedPath("x/foo.generated.go"), true);
  assert.equal(isGeneratedPath("nano-generated/a.ts"), true);
  assert.equal(isGeneratedPath("app/deliveryGraph.ts"), false);
  assert.equal(isGeneratedPath("app/general.ts"), false);
});

test("minorFindingsNote: null when empty, attributed when not", () => {
  assert.equal(minorFindingsNote(1, []), null);
  const note = minorFindingsNote(2, triageAdversarialFindings("a.ts:1: x (minor)").minor) ?? "";
  assert.match(note, /round 2/);
  assert.match(note, /- a\.ts:1: x \(minor\)/);
  assert.match(note, /<!-- nano-agent -->/);
});

test("triage: every recognised leading severity marker is stripped before path extraction", () => {
  for (const line of [
    "blocking: nano-generated/operations.ts:4: wrong type",
    "[blocking] nano-generated/operations.ts:4: wrong type",
    "(high) nano-generated/operations.ts:4: wrong type",
    "critical: src/x.gen.ts:1: bypass",
  ]) {
    const t = triageAdversarialFindings(line);
    assert.equal(t.blocking.length, 0, line);
    assert.equal(t.generated.length, 1, line);
  }
  const real = triageAdversarialFindings("blocking: src/real.ts:1: bug");
  assert.equal(real.blocking[0]?.path, "src/real.ts");
});

test("path matcher accepts [ ] ( ) segments (Next.js-style routes)", () => {
  const t = triageAdversarialFindings("src/app/[id]/view.gen.ts:7: bad (blocking)\nsrc/app/(group)/page.ts:3: bug (blocking)");
  assert.equal(t.generated.length, 1);
  assert.equal(t.generated[0]?.path, "src/app/[id]/view.gen.ts");
  assert.equal(t.blocking.length, 1);
  assert.equal(t.blocking[0]?.path, "src/app/(group)/page.ts");
});
