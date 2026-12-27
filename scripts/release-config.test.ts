// Guards the release config against semantic-release major bumps: runs the REAL installed analyzer
// and notes generator with the options in .releaserc.json. A preset major once renamed the
// per-type `hidden: true` flag to `effect: "hidden"`; the old key was ignored without an error, so
// chore/ci/test/style commits would have leaked into every changelog.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { PR_TITLE_TYPES } from "../app/prTitle.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ANALYZER = "@semantic-release/commit-analyzer";
const NOTES = "@semantic-release/release-notes-generator";
const PATCH_TYPES = ["fix", "perf", "refactor", "build", "revert", "docs"];
const UNRELEASED_TYPES = ["chore", "ci", "test", "style"];

const rc = JSON.parse(readFileSync(`${ROOT}.releaserc.json`, "utf8"));

function options(name: string): unknown {
  const entry = rc.plugins.find((p: unknown) => Array.isArray(p) && p[0] === name);
  assert.ok(entry, `${name} must be configured in .releaserc.json`);
  return entry[1];
}

function commit(type: string) {
  return {
    message: `${type}: subject-of-${type}`,
    hash: "a".repeat(40),
    committerDate: "2026-01-01",
  };
}

const logger = { log() {} };

test("releaseRules: feat is minor, the patch types are patch, the rest cut no release", async () => {
  const { analyzeCommits } = await import(ANALYZER);
  const expected = new Map<string, string | null>([
    ["feat", "minor"],
    ...PATCH_TYPES.map((t): [string, string] => [t, "patch"]),
    ...UNRELEASED_TYPES.map((t): [string, null] => [t, null]),
  ]);
  assert.deepEqual([...expected.keys()].sort(), [...PR_TITLE_TYPES].sort(), "every allowed PR-title type is covered");
  for (const [type, release] of expected) {
    const got = await analyzeCommits(options(ANALYZER), { cwd: ROOT, logger, commits: [commit(type)] });
    assert.equal(got, release, type);
  }
});

test("release notes list every releasing type and hide the non-releasing ones", async () => {
  const { generateNotes } = await import(NOTES);
  const notes: string = await generateNotes(options(NOTES), {
    cwd: ROOT,
    logger,
    commits: PR_TITLE_TYPES.map(commit),
    lastRelease: { gitTag: "v1.0.0", gitHead: "a" },
    nextRelease: { gitTag: "v1.1.0", gitHead: "b", version: "1.1.0" },
    options: { repositoryUrl: "https://github.com/example/repo.git" },
  });
  for (const type of ["feat", ...PATCH_TYPES]) assert.ok(notes.includes(`subject-of-${type} `), `${type} missing:\n${notes}`);
  for (const type of UNRELEASED_TYPES) assert.ok(!notes.includes(`subject-of-${type} `), `${type} leaked:\n${notes}`);
  assert.match(notes, /### Features[\s\S]*### Bug Fixes[\s\S]*### Documentation/);
});

test("every workflow job that runs `npm ci` uses a Node major semantic-release supports", () => {
  const pkg = JSON.parse(readFileSync(`${ROOT}node_modules/semantic-release/package.json`, "utf8"));
  const min = Number(/^>=(\d+)/.exec(pkg.engines.node)?.[1]);
  assert.ok(min > 0, `unexpected engines range ${pkg.engines.node}`);
  const dir = `${ROOT}.github/workflows/`;
  let checked = 0;
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    const jobs: Record<string, { steps?: Array<{ run?: string; with?: Record<string, unknown> }> }> =
      parse(readFileSync(dir + file, "utf8")).jobs;
    for (const [name, job] of Object.entries(jobs)) {
      const steps = job.steps ?? [];
      if (!steps.some((s) => /\bnpm ci\b/.test(s.run ?? ""))) continue;
      const version = steps.map((s) => s.with?.["node-version"]).find((v) => v !== undefined);
      assert.ok(Number.parseInt(String(version), 10) >= min, `${file} job ${name}: node-version ${version} < ${min}`);
      checked++;
    }
  }
  assert.ok(checked > 0);
});
