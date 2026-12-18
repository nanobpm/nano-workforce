import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkPrTitle, isConventionalPrTitle, normalizePrTitle, PR_TITLE_MAX_LENGTH, PR_TITLE_TYPES } from "./prTitle.ts";
import { healPrTitle } from "./prTitleHeal.ts";

test("regression #363: the `S5 · …` slice-prefix title is rejected and healed", () => {
  const bad = "S5 · port nwf models to defineFlow — part 2";
  assert.equal(isConventionalPrTitle(bad), false);
  const healed = normalizePrTitle(bad);
  assert.equal(healed, "feat: port nwf models to defineFlow — part 2 (S5)");
  assert.equal(isConventionalPrTitle(healed), true);
});

test("checkPrTitle accepts conventional headers and rejects the rest", () => {
  for (const ok of ["feat: add x", "fix(api): y", "refactor!: z", "chore(deps): bump"]) assert.ok(checkPrTitle(ok).ok, ok);
  for (const bad of ["Add x", "feat: Add x", "feature: x", "feat:x", "S5: x", ""]) assert.equal(checkPrTitle(bad).ok, false, bad);
});

test("normalizePrTitle heals common shapes and is idempotent", () => {
  const cases: Array<[string, string]> = [
    ["feat: add x", "feat: add x"],
    ["Feat: Add x", "feat: add x"],
    ["FIX(ui) : Broken button", "fix(ui): broken button"],
    ["Fix crash on boot", "fix: crash on boot"],
    ["[S3] Docs for the poller", "docs: for the poller (S3)"],
    ["Port models", "feat: port models"],
    ["API cleanup", "feat: update API cleanup"],
  ];
  for (const [input, want] of cases) {
    const got = normalizePrTitle(input);
    assert.equal(got, want, input);
    assert.ok(isConventionalPrTitle(got), got);
    assert.equal(normalizePrTitle(got), got);
  }
});

test("drift guard: PR_TITLE_TYPES covers every .releaserc type", () => {
  const rc = JSON.parse(readFileSync(new URL("../.releaserc.json", import.meta.url), "utf8")) as {
    plugins: unknown[];
  };
  const types = new Set<string>();
  for (const m of JSON.stringify(rc).matchAll(/"type":"([a-z]+)"/g)) types.add(m[1] ?? "");
  assert.ok(types.size > 0);
  for (const t of types) assert.ok((PR_TITLE_TYPES as readonly string[]).includes(t), t);
});

test("drift guard: the CI workflow derives the grammar from app/prTitle.ts, not its own copy", () => {
  const wf = readFileSync(new URL("../.github/workflows/pr-title-lint.yml", import.meta.url), "utf8");
  assert.match(wf, /scripts\/check-pr-title\.ts/);
  assert.doesNotMatch(wf, /action-semantic-pull-request/);
  assert.doesNotMatch(wf, /^\s*types:\s*\|/m);
  assert.doesNotMatch(wf, /subjectPattern/);
  const script = readFileSync(new URL("../scripts/check-pr-title.ts", import.meta.url), "utf8");
  assert.match(script, /from "\.\.\/app\/prTitle\.ts"/);
});

test("healPrTitle rewrites a non-conventional title and leaves a good one alone", async () => {
  const writes: string[] = [];
  const w = async (_r: string, _n: number, t: string) => {
    writes.push(t);
  };
  assert.equal(await healPrTitle("o/r", 1, "feat: ok", "", w), "feat: ok");
  assert.equal(await healPrTitle("o/r", 1, null, "", w), null);
  assert.deepEqual(writes, []);
  assert.equal(await healPrTitle("o/r", 353, "S5 · port x", "", w), "feat: port x (S5)");
  assert.deepEqual(writes, ["feat: port x (S5)"]);
  const failing = async () => {
    throw new Error("boom");
  };
  assert.equal(await healPrTitle("o/r", 2, "S5 · port x", "", failing), "S5 · port x");
});

test("healPrTitle bounds a stalled title write and falls back to the original title", async () => {
  let seenTimeout: number | undefined;
  const stalled = (_r: string, _n: number, _t: string, _tok: string, ms: number) => {
    seenTimeout = ms;
    return new Promise<never>(() => {});
  };
  assert.equal(await healPrTitle("o/r", 3, "S5 · port x", "", stalled, 20), "S5 · port x");
  assert.equal(seenTimeout, 20, "the timeout is threaded through to the writer");
});

test("normalizePrTitle never exceeds GitHub's title limit on any rewrite path", () => {
  const long = "a".repeat(250);
  for (const input of [`S5 · ${long}`, `Feat: ${long}`, `[S12] Feat(scope)!: ${long}`, `Fix ${long}`, `Add ${long}`]) {
    const got = normalizePrTitle(input);
    assert.ok(Array.from(got).length <= PR_TITLE_MAX_LENGTH, `${input.length} -> ${got.length}`);
    assert.ok(checkPrTitle(got).ok, got);
    assert.equal(normalizePrTitle(got), got);
  }
  assert.ok(normalizePrTitle(`S5 · ${long}`).endsWith("… (S5)"));
});
