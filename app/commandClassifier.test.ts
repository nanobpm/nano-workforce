// Fixture tests for the bounded shell-command classifier (issue #1554).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
  CLASSIFY_REASONS,
  COMMAND_FAMILIES,
  COMMAND_KINDS,
  COMMAND_SCOPES,
  classifyCommand,
  MAX_COMMAND_LENGTH,
  MAX_SEGMENTS,
} from "./commandClassifier.ts";

const c = (cmd: unknown) => {
  const r = classifyCommand(cmd);
  return `${r.family}/${r.kind}/${r.scope}/${r.reason}`;
};

const FIXTURES: Array<[string, string]> = [
  ["cargo test", "cargo/test/workspace/ok"],
  ["cargo test --workspace", "cargo/test/workspace/ok"],
  ["cargo test -p engine-core", "cargo/test/package/ok"],
  ["cargo test parse_feel", "cargo/test/targeted/ok"],
  ["cargo +nightly clippy --all", "cargo/lint/workspace/ok"],
  ["cargo -C sub build --package=foo", "cargo/build/package/ok"],
  ["npm ci --no-audit", "npm/install/workspace/ok"],
  ["npm test", "npm/test/workspace/ok"],
  ["npm run lint", "npm/lint/workspace/ok"],
  ["npm run typecheck", "npm/check/workspace/ok"],
  ["npm -w packages/a test", "npm/test/package/ok"],
  ["npm run my-secret-script", "npm/other/unknown/ok"],
  ["pnpm --filter web build", "npm/build/package/ok"],
  ["node --experimental-strip-types --test app/x.test.ts", "node/test/targeted/ok"],
  ["node --test", "node/test/workspace/ok"],
  ["node scripts/run.ts", "node/run/targeted/ok"],
  ["tsc --noEmit", "typescript/check/workspace/ok"],
  ["npx tsc -p tsconfig.json", "typescript/check/package/ok"],
  ["./mvnw install -Dquickly -T1C", "jvm/test/workspace/ok"],
  ["./mvnw -Dquickly -o -pl zeebe/engine test-compile", "jvm/build/package/ok"],
  ["mvn test -Dtest=FooTest", "jvm/test/targeted/ok"],
  ["./gradlew :core:test", "jvm/test/package/ok"],
  ["./gradlew build", "jvm/build/workspace/ok"],
  ["dub test", "d/test/workspace/ok"],
  ["ldc2 -unittest src/a.d", "d/test/targeted/ok"],
  ["npx biome check .", "verification/lint/workspace/ok"],
  ["eslint src/a.ts", "verification/lint/targeted/ok"],
  ["git status", "git/vcs-read/workspace/ok"],
  ["git -C repo commit -s -m 'x y'", "git/vcs-write/workspace/ok"],
  ["git diff app/a.ts", "git/vcs-read/targeted/ok"],
  ["gh pr view 12 --json title", "gh/query/unknown/ok"],
  ["gh pr create --draft --title 'feat: x'", "gh/vcs-write/unknown/ok"],
  ["gh api repos/o/r/issues -f body=hi", "gh/vcs-write/unknown/ok"],
  // directory / env prefixes
  ["cd engine && cargo test -p a", "cargo/test/package/ok"],
  ["RUST_LOG=debug CARGO_TERM_COLOR=never cargo build", "cargo/build/workspace/ok"],
  ["env -u NODE_OPTIONS FOO=1 npm test", "npm/test/workspace/ok"],
  ["timeout 600 cargo test", "cargo/test/workspace/ok"],
  // pipelines with trivial helpers are charged to the one workload
  ["cargo test 2>&1 | tail -50", "cargo/test/workspace/ok"],
  ["npm test 2>&1 | grep -E 'fail|pass' | head", "npm/test/workspace/ok"],
  // compound workloads are not charged to each component
  ["cargo build && cargo test", "compound/compound/unknown/compound"],
  ["npm run lint; npm run typecheck", "compound/compound/unknown/compound"],
  ["git add -A && git commit -s -m wip && git push", "compound/compound/unknown/compound"],
  // fallbacks
  ["ls -la", "other/other/unknown/ok"],
  ["python3 x.py", "other/other/unknown/ok"],
  ["", "unknown/unknown/unknown/empty"],
  ["   \n ", "unknown/unknown/unknown/empty"],
  ["echo 'unterminated", "unknown/unknown/unknown/malformed"],
  ["echo $(cargo test)", "unknown/unknown/unknown/malformed"],
  ["(cd a; cargo test)", "unknown/unknown/unknown/malformed"],
  ["# only a comment", "unknown/unknown/unknown/empty"],
];

for (const [cmd, want] of FIXTURES) {
  test(`classifies ${JSON.stringify(cmd)}`, () => assertEquals(c(cmd), want));
}

test("non-string input is malformed, never throws", () => {
  assertEquals(c(undefined), "unknown/unknown/unknown/malformed");
  assertEquals(c(42), "unknown/unknown/unknown/malformed");
});

test("very long input is rejected without parsing", () => {
  assertEquals(c(`cargo test ${"a".repeat(MAX_COMMAND_LENGTH)}`), "unknown/unknown/unknown/too-long");
});

test("too many commands are bounded", () => {
  assertEquals(c(Array(MAX_SEGMENTS + 2).fill("true").join(";")), "unknown/unknown/unknown/too-many-commands");
});

test("output contains only enum literals — never raw arguments, paths, env or labels", () => {
  const secret = "ghp_SECRETTOKEN123";
  const cmds = [
    `GITHUB_TOKEN=${secret} cargo test -p ${secret}`,
    `npm run ${secret}`,
    `cd /home/${secret} && node /home/${secret}/x.js --key=${secret}`,
    `gh api -H "Authorization: token ${secret}" /user`,
    `"${secret}" --flag`,
    `git commit -m "${secret}"`,
  ];
  for (const cmd of cmds) {
    const r = classifyCommand(cmd);
    assertEquals(Object.keys(r).sort(), ["family", "kind", "reason", "scope"]);
    assertEquals(COMMAND_FAMILIES.includes(r.family), true);
    assertEquals(COMMAND_KINDS.includes(r.kind), true);
    assertEquals(COMMAND_SCOPES.includes(r.scope), true);
    assertEquals(CLASSIFY_REASONS.includes(r.reason), true);
    assertEquals(JSON.stringify(r).includes("SECRET"), false);
  }
});

test("deterministic over random inputs", () => {
  let seed = 7;
  const chars = "ab -|&;'\"\\$()`\n=c/";
  for (let n = 0; n < 500; n++) {
    let s = "";
    for (let i = 0; i < 40; i++) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      s += chars[seed % chars.length];
    }
    assertEquals(c(s), c(s));
  }
});
