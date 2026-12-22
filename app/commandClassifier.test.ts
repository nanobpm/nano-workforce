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
  ["cargo +nightly -Z unstable-options test", "cargo/test/workspace/ok"],
  ["cargo -Z unstable-options +nightly test", "cargo/test/workspace/ok"],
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
  ["npx tsc -p tsconfig.json", "typescript/build/package/ok"],
  ["npx tsc -p tsconfig.json --noEmit", "typescript/check/package/ok"],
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
  ["gh pr -R owner/repo merge 12", "gh/vcs-write/unknown/ok"],
  ["gh --repo owner/repo pr close 3", "gh/vcs-write/unknown/ok"],
  ["gh pr --hostname example.com view 3", "gh/query/unknown/ok"],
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
  // review round 2: inherited-property lookups never leak non-enum values
  ["cargo constructor", "cargo/other/unknown/ok"],
  ["npm run constructor", "npm/other/unknown/ok"],
  ["npm __proto__", "npm/other/unknown/ok"],
  ["dub __proto__", "d/other/unknown/ok"],
  ["dub toString", "d/other/unknown/ok"],
  // redirections drop both operator and operand
  ["cargo test > results.log", "cargo/test/workspace/ok"],
  ["> results.log cargo test", "cargo/test/workspace/ok"],
  ["cargo test>results.log", "cargo/test/workspace/ok"],
  ["cargo test 2> err.log < in.txt", "cargo/test/workspace/ok"],
  ["cargo test &> all.log", "cargo/test/workspace/ok"],
  ["cargo test >> out.log 2>&1", "cargo/test/workspace/ok"],
  ["echo '>' && cargo test", "cargo/test/workspace/ok"],
  // wrapper-specific option values
  ["sudo -n cargo test", "cargo/test/workspace/ok"],
  ["sudo -u bob cargo test", "cargo/test/workspace/ok"],
  ["timeout --signal KILL 60 cargo test", "cargo/test/workspace/ok"],
  ["timeout -s KILL -k 5 60 cargo test", "cargo/test/workspace/ok"],
  ["nice -n 5 cargo build", "cargo/build/workspace/ok"],
  ["stdbuf -o L cargo build", "cargo/build/workspace/ok"],
  // option values are not targets
  ["node --test --test-reporter spec", "node/test/workspace/ok"],
  ["node --test --test-reporter=spec app/a.test.ts", "node/test/targeted/ok"],
  ["tsc --noEmit --target ES2022", "typescript/check/workspace/ok"],
  ["npm test --loglevel verbose", "npm/test/workspace/ok"],
  // package-manager options before the script name
  ["npm run --silent test", "npm/test/workspace/ok"],
  ["npm run --workspace web test", "npm/test/package/ok"],
  ["npm run-script --if-present lint", "npm/lint/workspace/ok"],
  // tool subcommands
  ["vitest run", "verification/test/workspace/ok"],
  ["vitest run src/a.test.ts", "verification/test/targeted/ok"],
  ["ruff check .", "verification/lint/workspace/ok"],
  ["ruff format", "verification/format/workspace/ok"],
  ["ruff format src/a.py", "verification/format/targeted/ok"],
  // git mixed-mode commands
  ["git branch", "git/vcs-read/workspace/ok"],
  ["git branch --show-current", "git/vcs-read/workspace/ok"],
  ["git branch feature", "git/vcs-write/workspace/ok"],
  ["git branch -D feature", "git/vcs-write/workspace/ok"],
  ["git tag", "git/vcs-read/workspace/ok"],
  ["git tag v1", "git/vcs-write/workspace/ok"],
  ["git tag -a v1 -m rel", "git/vcs-write/workspace/ok"],
  ["git branch -a", "git/vcs-read/workspace/ok"],
  ["git tag --list v*", "git/vcs-read/workspace/ok"],
  ["git worktree list", "git/vcs-read/workspace/ok"],
  ["git worktree add ../x", "git/vcs-write/workspace/ok"],
  ["git stash list", "git/vcs-read/workspace/ok"],
  ["git stash push", "git/vcs-write/workspace/ok"],
  ["git stash", "git/vcs-write/workspace/ok"],
  ["git config user.name", "git/vcs-read/workspace/ok"],
  ["git config --get user.name", "git/vcs-read/workspace/ok"],
  ["git config user.name bob", "git/vcs-write/workspace/ok"],
  ["git remote -v", "git/vcs-read/workspace/ok"],
  ["git remote add up https://example.com/r.git", "git/vcs-write/workspace/ok"],
  // git read scope from paths/revisions, not argv length
  ["git status --short", "git/vcs-read/workspace/ok"],
  ["git diff --stat", "git/vcs-read/workspace/ok"],
  ["git log -n 5 --oneline", "git/vcs-read/workspace/ok"],
  ["git log main..HEAD", "git/vcs-read/targeted/ok"],
  // gh api explicit methods
  ["gh api repos/o/r -X GET", "gh/query/unknown/ok"],
  ["gh api repos/o/r --method=GET", "gh/query/unknown/ok"],
  ["gh api repos/o/r --method HEAD", "gh/query/unknown/ok"],
  ["gh api repos/o/r -XGET -f per_page=100", "gh/query/unknown/ok"],
  ["gh api repos/o/r -X POST", "gh/vcs-write/unknown/ok"],
  ["gh api repos/o/r --method=DELETE", "gh/vcs-write/unknown/ok"],
  // npx option prefix
  ["npx --yes", "npm/run/unknown/ok"],
  ["npx -y", "npm/run/unknown/ok"],
  ["npx --yes --quiet tsc --noEmit", "typescript/check/workspace/ok"],
  ["npx -p typescript tsc --noEmit", "typescript/check/workspace/ok"],
  ["npx -y -- vitest run", "verification/test/workspace/ok"],
  // review round 3: Bash double-quote escapes (only $ ` " \ newline are escapable)
  ['cargo "te\\st"', "cargo/other/unknown/ok"],
  ['cargo "te\\\nst"', "cargo/test/workspace/ok"],
  // heredocs are unsupported: never parse their body as commands
  ["cat <<'tail'\ncargo test\ntail", "unknown/unknown/unknown/malformed"],
  ["cat <<EOF\ncargo test\nEOF", "unknown/unknown/unknown/malformed"],
  // incomplete redirections / operators are malformed; trailing ; and newline are fine
  ["cargo test >", "unknown/unknown/unknown/malformed"],
  ["cargo test 2>", "unknown/unknown/unknown/malformed"],
  ["cargo test &&", "unknown/unknown/unknown/malformed"],
  ["cargo test ||", "unknown/unknown/unknown/malformed"],
  ["cargo test |", "unknown/unknown/unknown/malformed"],
  ["cargo test && ; npm test", "unknown/unknown/unknown/malformed"],
  ["cargo test;", "cargo/test/workspace/ok"],
  ["cargo test |& tail", "cargo/test/workspace/ok"],
  ["cargo test\n", "cargo/test/workspace/ok"],
  ["cargo build &&\ncargo test", "compound/compound/unknown/compound"],
  // cargo option values and the nextest subcommand are not test selectors
  ["cargo test --jobs 4", "cargo/test/workspace/ok"],
  ["cargo test -j 4 --features x", "cargo/test/workspace/ok"],
  ["cargo nextest run", "cargo/test/workspace/ok"],
  ["cargo nextest run parse_feel", "cargo/test/targeted/ok"],
  ["cargo test --test integration", "cargo/test/targeted/ok"],
  // node: only executable options select the test runner
  ["node script.js --test", "node/run/targeted/ok"],
  ["node -e '--test'", "node/run/unknown/ok"],
  ["node --import tsx --test", "node/test/workspace/ok"],
  // maven / gradle option values are not goals/tasks
  ["mvn -P test compile", "jvm/build/workspace/ok"],
  ["mvn -s settings.xml -T 4 test-compile", "jvm/build/workspace/ok"],
  ["gradle assemble -x test", "jvm/build/workspace/ok"],
  ["gradle build --exclude-task :core:test", "jvm/build/workspace/ok"],
  // verification-tool option values are not targets
  ["jest --maxWorkers 2", "verification/test/workspace/ok"],
  ["eslint --config eslint.config.js .", "verification/lint/workspace/ok"],
  ["vitest run -c vitest.config.ts", "verification/test/workspace/ok"],
  ["jest -t parses", "verification/test/targeted/ok"],
  // a shard selector runs only a subset of the suite
  ["vitest run --shard 1/2", "verification/test/targeted/ok"],
  ["jest --shard=1/2", "verification/test/targeted/ok"],
  ["prettier -c .", "verification/format/workspace/ok"],
  // mutating gh operations are writes
  ["gh pr checkout 12", "gh/vcs-write/unknown/ok"],
  ["gh repo clone o/r", "gh/vcs-write/unknown/ok"],
  ["gh repo fork o/r", "gh/vcs-write/unknown/ok"],
  // npx options only in npx's own prefix
  ["npx vitest run -c vitest.config.ts", "verification/test/workspace/ok"],
  ["npx -c 'vitest run'", "npm/run/unknown/ok"],
  ["npx --yes -p tsx tsx a.ts", "node/run/targeted/ok"],
  // fallbacks
  ["ls -la", "other/other/unknown/ok"],
  ["python3 x.py", "other/other/unknown/ok"],
  ["", "unknown/unknown/unknown/empty"],
  ["   \n ", "unknown/unknown/unknown/empty"],
  ["echo 'unterminated", "unknown/unknown/unknown/malformed"],
  ["echo $(cargo test)", "unknown/unknown/unknown/malformed"],
  ["(cd a; cargo test)", "unknown/unknown/unknown/malformed"],
  ["# only a comment", "unknown/unknown/unknown/empty"],
  // issue #1706: wrapped single-workload test invocations (exit-status plumbing, timing/scheduling
  // wrappers, passive output filters) keep their family/kind/scope; real mixes stay compound.
  ["npm test; exit $?", "npm/test/workspace/ok"],
  ["cargo test -p a 2>&1 | tail -50; exit ${PIPESTATUS[0]}", "cargo/test/package/ok"],
  ["npm test; rc=$?; echo done; exit $rc", "npm/test/workspace/ok"],
  ["npm test || exit 1", "npm/test/workspace/ok"],
  ["ulimit -n 4096 && cargo test parse_feel", "cargo/test/targeted/ok"],
  ["unset CI; npm -w packages/a test", "npm/test/package/ok"],
  ["[[ -d node_modules ]] && node --test", "node/test/workspace/ok"],
  ["npm test & wait", "npm/test/workspace/ok"],
  ["ionice -c 3 cargo test --workspace", "cargo/test/workspace/ok"],
  ["nice -n 5 ionice -c2 -n7 cargo test", "cargo/test/workspace/ok"],
  ["taskset -c 0-3 cargo test -p a", "cargo/test/package/ok"],
  ["taskset 0x3 node --test a.test.ts", "node/test/targeted/ok"],
  ["npm test 2>&1 | ts | nl", "npm/test/workspace/ok"],
  ["cargo test 2>&1 | strip-ansi | fold -w 120", "cargo/test/workspace/ok"],
  ["TZ=UTC /usr/bin/time -v npm run test:unit > out.log 2>&1; exit $?", "npm/test/workspace/ok"],
  // quoting: an operator inside quotes is data, not a second workload
  ["cargo test -- 'a && b'; exit $?", "cargo/test/targeted/ok"],
  ['npm test -- --grep "x | y"', "npm/test/targeted/ok"],
  // negative: genuinely mixed or dynamic stays conservative
  ["npm test && cargo test; exit $?", "compound/compound/unknown/compound"],
  ["npm run build && npm test | tail", "compound/compound/unknown/compound"],
  ["source ./env.sh && npm test", "compound/compound/unknown/compound"],
  ["npm test 2>&1 | xargs echo", "compound/compound/unknown/compound"],
  ["taskset -p 0x3 1234", "other/other/unknown/ok"],
  ["ionice -p 1234 && npm test", "compound/compound/unknown/compound"],
  ["exit $?", "other/other/unknown/ok"],
  ["[[ -d node_modules && -f package.json ]] && npm test", "npm/test/workspace/ok"],
  ["[[ -d a || -d b ]] && cargo test", "cargo/test/workspace/ok"],
  ["ionice --pid=1234 && npm test", "compound/compound/unknown/compound"],
  ["ionice --pgid=1234 && npm test", "compound/compound/unknown/compound"],
  ["ionice --uid=1000 && npm test", "compound/compound/unknown/compound"],
  ["ionice -P1234 && npm test", "compound/compound/unknown/compound"],
  ["ionice -u1000 && npm test", "compound/compound/unknown/compound"],
  ["taskset -ap 0x3 1234 && npm test", "compound/compound/unknown/compound"],
  // malformed stays unknown
  ["npm test; exit $(cat rc)", "unknown/unknown/unknown/malformed"],
  ["npm test | ts |", "unknown/unknown/unknown/malformed"],
  ["npm test; exit 'rc", "unknown/unknown/unknown/malformed"],
  ["[[ -d node_modules && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ -d a | npm test ]]", "unknown/unknown/unknown/malformed"],
  // A quoted `]]` is an operand, never the closing delimiter.
  ['[[ "$x" == "]]" && -d node_modules ]] && npm test', "npm/test/workspace/ok"],
  ['[[ a == \\]] && -d b ]] && npm test', "npm/test/workspace/ok"],
  ['[[ a == "]]" && npm test', "unknown/unknown/unknown/malformed"],
  // A newline inside the conditional is whitespace.
  ["[[ -d node_modules\n && -f package.json ]] && npm test", "npm/test/workspace/ok"],
  ["[[ -d node_modules\n]] && npm test", "npm/test/workspace/ok"],
  // Dangling / consecutive logical operators and empty conditionals are Bash syntax errors.
  ["[[ -d node_modules && ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ -d a || ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ && -d a ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ -d a && || -d b ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ ]] && npm test", "unknown/unknown/unknown/malformed"],
  // issue #1735: each term must be a well-formed unary/binary/string test.
  ["[[ -d ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ -d a && -f ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ ! ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ a == ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ -d x \"npm test\" ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ -d x \\npm test ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ npm test ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ a b c d ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ a -zz b ]] && npm test", "unknown/unknown/unknown/malformed"],
  // well-formed shapes still pass through to the workload
  ["[[ ! -d a ]] && npm test", "npm/test/workspace/ok"],
  ["[[ \"$CI\" ]] && npm test", "npm/test/workspace/ok"],
  ["[[ $x -eq 1 && \"$y\" != b ]] && npm test", "npm/test/workspace/ok"],
  ["[[ \"-d\" ]] && npm test", "npm/test/workspace/ok"],
  ["[[ a =~ ^x ]] && npm test", "npm/test/workspace/ok"],
  // a leading unary operator is not a left operand; `<`/`>` are comparisons, not redirections
  ["[[ -d == x ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ -z != x ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ a < b == c ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ a > b c ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ a < ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ < a ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ a > b ]] && npm test", "npm/test/workspace/ok"],
  ["[[ a<b ]] && npm test", "npm/test/workspace/ok"],
  // a bare `<`/`>` is never an operand; quoted it is a literal
  ["[[ -d > ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ a == > ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ a > > ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ > ]] && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ a == \">\" ]] && npm test", "npm/test/workspace/ok"],
  ["[[ -n '<' ]] && npm test", "npm/test/workspace/ok"],
  // `>` right after the closing `]]` is a redirection again and needs its operand
  ["[[ -d x ]]> && npm test", "unknown/unknown/unknown/malformed"],
  ["[[ -d x ]]>out.log && npm test", "npm/test/workspace/ok"],
  ["[[ \"-d\" == x ]] && npm test", "npm/test/workspace/ok"],
  // Edge cases widened per issue #1588: nested wrappers, unusual quoting, sharded/filtered runners.
  ["env FOO=1 timeout 600 nice -n 5 cargo test -p x", "cargo/test/package/ok"],
  ["sudo -u bob env -i npm test", "npm/test/workspace/ok"],
  ["timeout --signal=KILL 10m cargo test", "cargo/test/workspace/ok"],
  ["time -p cargo build", "cargo/build/workspace/ok"],
  ["stdbuf -oL npm test 2>&1 | tee log", "npm/test/workspace/ok"],
  ["FOO='a b' npm test", "npm/test/workspace/ok"],
  ["cd x && CI=1 npm test 2>&1 | tail -50", "npm/test/workspace/ok"],
  ["npm test; echo exit=$?", "npm/test/workspace/ok"],
  ["npm test -- --test-name-pattern foo", "npm/test/targeted/ok"],
  ["npm run test -- app/x.test.ts", "npm/test/targeted/ok"],
  ["yarn workspace web test", "npm/test/package/ok"],
  ["yarn workspace web run build", "npm/build/package/ok"],
  ["pnpm workspace web build", "npm/other/unknown/ok"],
  ["npm workspace web test", "npm/other/unknown/ok"],
  ["bun workspace web build", "npm/other/unknown/ok"],
  ["node --test --test-shard 1/4", "node/test/targeted/ok"],
  ["node --experimental-strip-types --test app/x.test.ts", "node/test/targeted/ok"],
  ["npx vitest run --shard=1/3", "verification/test/targeted/ok"],
  ["npx jest --shard 1/3", "verification/test/targeted/ok"],
  ["npx playwright test --grep @smoke", "verification/test/targeted/ok"],
  ["cargo nextest run --partition count:1/4", "cargo/test/targeted/ok"],
  ["cargo nextest run -E 'test(foo)'", "cargo/test/targeted/ok"],
  ["cargo test -- --skip slow", "cargo/test/targeted/ok"],
  ["cargo test --features x", "cargo/test/workspace/ok"],
  ["./mvnw -Dquickly -o -pl mod test-compile", "jvm/build/package/ok"],
  ["git -c core.pager=cat log -n 5", "git/vcs-read/workspace/ok"],
  ["GIT_PAGER=cat git diff -- a.ts", "git/vcs-read/targeted/ok"],
  // `command -v` only looks a name up; it never runs the named tool.
  ["command -v cargo", "other/other/unknown/ok"],
  ["command -V npm && npm test", "npm/test/workspace/ok"],
  ["command cargo test", "cargo/test/workspace/ok"],
  ["command cargo test -v", "cargo/test/workspace/ok"],
  // A nested shell string is not parsed: attributed to no toolchain.
  ["bash -c 'npm test'", "other/other/unknown/ok"],
  ["env -S 'cargo test'", "other/other/unknown/ok"],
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
