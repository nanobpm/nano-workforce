// Deterministic, bounded, non-executing classifier for foreground Bash invocations (issue #1554,
// part of the compute-cost epic #1551).
//
// Input: the raw command string an agent ran. Output: three FIXED enums (family, kind, scope) plus
// a closed-set `reason`. The classifier never executes anything, never consults the filesystem or
// environment, and never returns any substring of its input — every output value is a literal drawn
// from the enums below, so a classification is safe to store, log or put into a prompt. Raw
// arguments, paths, environment values and tool output must NOT be persisted alongside it.
//
// Mixed pipelines/compound workloads: trivial helpers (`cd`, `grep`, `head`, `tee`, …) are ignored;
// if more than one substantive command remains the whole invocation is `compound`, so its cost is
// never charged in full to each component.

export const COMMAND_FAMILIES = [
  "cargo",
  "npm",
  "node",
  "typescript",
  "jvm",
  "d",
  "verification",
  "git",
  "gh",
  "other",
  "compound",
  "unknown",
] as const;
export type CommandFamily = (typeof COMMAND_FAMILIES)[number];

export const COMMAND_KINDS = [
  "build",
  "test",
  "check",
  "lint",
  "format",
  "install",
  "run",
  "vcs-read",
  "vcs-write",
  "query",
  "other",
  "compound",
  "unknown",
] as const;
export type CommandKind = (typeof COMMAND_KINDS)[number];

export const COMMAND_SCOPES = ["workspace", "package", "targeted", "unknown"] as const;
export type CommandScope = (typeof COMMAND_SCOPES)[number];

export const CLASSIFY_REASONS = ["ok", "empty", "too-long", "malformed", "too-many-commands", "compound"] as const;
export type ClassifyReason = (typeof CLASSIFY_REASONS)[number];

export interface CommandClassification {
  family: CommandFamily;
  kind: CommandKind;
  scope: CommandScope;
  reason: ClassifyReason;
}

/** Inputs longer than this are not parsed at all. */
export const MAX_COMMAND_LENGTH = 8192;
/** Max number of simple commands (pipeline/list members) considered. */
export const MAX_SEGMENTS = 32;
/** Max tokens per simple command considered. */
export const MAX_TOKENS = 256;

function result(
  family: CommandFamily,
  kind: CommandKind,
  scope: CommandScope,
  reason: ClassifyReason,
): CommandClassification {
  return { family, kind, scope, reason };
}

const UNKNOWN = (reason: ClassifyReason): CommandClassification => result("unknown", "unknown", "unknown", reason);

/** A word inside `[[ … ]]`; `q` marks a quoted/escaped word (never an operator). */
interface CondWord {
  w: string;
  q: boolean;
}
const COND_UNARY = new Set(["-a", "-b", "-c", "-d", "-e", "-f", "-g", "-h", "-k", "-p", "-r", "-s", "-t", "-u", "-w", "-x", "-G", "-L", "-N", "-O", "-S", "-o", "-v", "-R", "-z", "-n"]);
const COND_BINARY = new Set(["==", "=", "!=", "=~", "<", ">", "-eq", "-ne", "-lt", "-le", "-gt", "-ge", "-ef", "-nt", "-ot"]);
/**
 * One `[[ … ]]` term (issue #1735): optional unquoted `!` negations, then exactly one of
 * `operand`, `unary-op operand` or `operand binary-op operand`. Anything else (a unary test with
 * no operand, extra words that spell a command) is a Bash syntax error → malformed.
 */
function validCondTerm(words: CondWord[]): boolean {
  let i = 0;
  while (i < words.length && !words[i].q && words[i].w === "!") i++;
  const t = words.slice(i);
  const op = (x: CondWord, set: ReadonlySet<string>): boolean => !x.q && set.has(x.w);
  // An unquoted `<`/`>` is always a comparison operator, never an operand (`[[ a == > ]]`).
  const operand = (x: CondWord): boolean => x.q || (x.w !== "<" && x.w !== ">");
  if (t.length === 1) return operand(t[0]) && !op(t[0], COND_UNARY); // `[[ -d ]]`: no operand
  if (t.length === 2) return op(t[0], COND_UNARY) && operand(t[1]);
  // `[[ -d == x ]]`: Bash parses a leading unquoted unary operator as the operator, not an operand.
  if (t.length === 3) return operand(t[0]) && !op(t[0], COND_UNARY) && op(t[1], COND_BINARY) && operand(t[2]);
  return false;
}

/**
 * Split a command line into simple commands (tokens arrays), honouring single/double quotes and
 * backslash escapes. Returns null when malformed (unterminated quote, subshell/substitution) or
 * when a bound is exceeded ("too-many").
 */
function tokenize(input: string): string[][] | "malformed" | "too-many" {
  const segments: string[][] = [];
  let cur: string[] = [];
  let tok = "";
  let inTok = false;
  let quote: "'" | '"' | null = null;
  // A pending redirection operand (`> file`, `< in`): the next completed word is dropped.
  let dropNext = false;
  // After `|`, `&&` or `||` Bash requires another command before the list ends.
  let needCmd = false;
  // Inside a `[[ … ]]` conditional, `&&`/`||` are operands of the expression, not list operators.
  let inCond = false;
  // Inside `[[ … ]]`: an operand is still owed (right after `[[`, `&&` or `||`), so `]]` or a
  // second logical operator there is a Bash syntax error.
  let condNeedOperand = false;
  // The current word contained a quote or escape: `"]]"` / `\[[` are literal operands, never the
  // conditional's delimiters.
  let tokQuoted = false;
  // Words of the current `[[ … ]]` term (between `[[`/`&&`/`||` and the next `&&`/`||`/`]]`).
  let condTerm: CondWord[] = [];
  const endTok = (): boolean | "malformed-cond" => {
    if (inTok) {
      needCmd = false;
      if (dropNext) {
        dropNext = false;
        tok = "";
        inTok = false;
        tokQuoted = false;
        return true;
      }
      if (!inCond && cur.length === 0 && tok === "[[" && !tokQuoted) {
        inCond = true;
        condNeedOperand = true;
        condTerm = [];
      } else if (inCond && tok === "]]" && !tokQuoted) {
        if (condNeedOperand || !validCondTerm(condTerm)) return "malformed-cond";
        inCond = false;
      } else if (inCond) {
        condNeedOperand = false;
        condTerm.push({ w: tok, q: tokQuoted });
      }
      cur.push(tok);
      tok = "";
      inTok = false;
      tokQuoted = false;
      if (cur.length > MAX_TOKENS) return false;
    }
    return true;
  };
  const endSeg = (): boolean | "malformed-cond" => {
    const ended = endTok();
    if (ended !== true) return ended;
    if (cur.length > 0) {
      segments.push(cur);
      cur = [];
      if (segments.length > MAX_SEGMENTS) return false;
    }
    return true;
  };
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else tok += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < input.length && "$`\"\\\n".includes(input[i + 1])) {
        // Bash: inside double quotes a backslash escapes only $ ` " \ and newline (a
        // backslash-newline is a line continuation, removed entirely); otherwise it is literal.
        const n = input[++i];
        if (n !== "\n") tok += n;
      }
      else if (c === "`" || (c === "$" && input[i + 1] === "(")) return "malformed";
      else tok += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inTok = true;
      tokQuoted = true;
      continue;
    }
    if (c === "\\") {
      if (i + 1 < input.length) {
        const n = input[++i];
        if (n !== "\n") {
          tok += n;
          inTok = true;
          tokQuoted = true;
        }
      }
      continue;
    }
    if (c === "`" || c === "(" || c === ")" || c === "{" || c === "}") {
      // Subshells, command substitution and brace groups are out of scope for a bounded classifier.
      if ((c === "{" || c === "}") && inTok) {
        tok += c; // e.g. a glob `{a,b}` or `${VAR}` inside a word
        continue;
      }
      return "malformed";
    }
    if (c === "<" && input[i + 1] === "<" && input[i + 2] !== "<") {
      // Heredoc: its body is data, not commands — unsupported by this line-based classifier.
      return "malformed";
    }
    if (inCond && (c === "<" || c === ">")) {
      // Inside `[[ … ]]`, `<`/`>` are string-comparison operators, not redirections: keep them as
      // words of the term so the grammar check sees them (`[[ a < b == c ]]` is malformed).
      // Flush first: the pending word may be the closing `]]` (`[[ -d x ]]> f`), after which this
      // character is a real redirection again, so recheck `inCond` before treating it as a word.
      { const e = endTok(); if (e !== true) return e === false ? "too-many" : "malformed"; }
      if (inCond) {
        if (input[i + 1] === "<" || input[i + 1] === ">" || input[i + 1] === "&" || input[i + 1] === "|") return "malformed";
        if (condNeedOperand) return "malformed";
        condTerm.push({ w: c, q: false });
        cur.push(c);
        continue;
      }
    }
    if (c === ">" || c === "<" || (c === "&" && input[i + 1] === ">")) {
      // Unquoted redirection: drop the operator, any fd-number prefix and its operand so neither
      // reaches argv (`cargo test>out.log`, `2> err.log`, `&> all.log`, `2>&1`).
      if (inTok && /^\d+$/.test(tok)) {
        tok = "";
        inTok = false;
      } else { const e = endTok(); if (e !== true) return e === false ? "too-many" : "malformed"; }
      if (dropNext) return "malformed"; // `> > f`: an operator where an operand is required
      if (c === "&") i++;
      while (i + 1 < input.length && (input[i + 1] === ">" || input[i + 1] === "<" || input[i + 1] === "|")) i++;
      if (input[i + 1] === "&") {
        // fd duplication `>&1` / `>&-`: the operand is the fd, consumed here
        i++;
        while (i + 1 < input.length && /[\d-]/.test(input[i + 1])) i++;
        continue;
      }
      dropNext = true;
      continue;
    }
    if (c === "|" || c === ";" || c === "&" || c === "\n") {
      { const e = endTok(); if (e !== true) return e === false ? "too-many" : "malformed"; }
      if (inCond && c === "\n") continue; // a newline inside `[[ … ]]` is plain whitespace
      if (inCond) {
        // Only `&&`/`||` may appear inside `[[ … ]]`; they stay part of the conditional's argv.
        const op = input[i + 1] === c ? c + c : "";
        if (op !== "&&" && op !== "||") return "malformed";
        if (condNeedOperand) return "malformed"; // `[[ && …`, `a && || b`: operand missing
        if (!validCondTerm(condTerm)) return "malformed";
        condNeedOperand = true;
        condTerm = [];
        cur.push(op);
        i++;
        continue;
      }
      if (dropNext) return "malformed"; // redirection with no operand (`cargo test > |`)
      const doubled = (c === "|" || c === "&") && input[i + 1] === c;
      if (c !== "\n") {
        // `;`/`&`/`|` right after `|`/`&&`/`||` (or with no command before a list operator).
        if (needCmd) return "malformed";
        if ((c === "|" || doubled) && cur.length === 0) return "malformed";
      }
      { const e = endSeg(); if (e !== true) return e === false ? "too-many" : "malformed"; }
      if (doubled || (c === "|" && input[i + 1] === "&")) i++; // `||`, `&&`, `|&`
      if (c === "|" || doubled) needCmd = true;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      { const e = endTok(); if (e !== true) return e === false ? "too-many" : "malformed"; }
      continue;
    }
    if (c === "#" && !inTok) {
      // comment to end of line
      while (i + 1 < input.length && input[i + 1] !== "\n") i++;
      continue;
    }
    tok += c;
    inTok = true;
  }
  if (quote !== null) return "malformed";
  { const e = endTok(); if (e !== true) return e === false ? "too-many" : "malformed"; }
  if (inCond) return "malformed"; // `[[` without its closing `]]`
  if (dropNext || needCmd) return "malformed"; // trailing `>` / `&&` / `||` / `|`
  { const e = endSeg(); if (e !== true) return e === false ? "too-many" : "malformed"; }
  return segments;
}

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
/**
 * Wrapper commands whose real command follows, mapped to the options of THAT wrapper which take a
 * separate value (`sudo -n` takes none; `nice -n 5` does), so the value is never mistaken for the
 * wrapped executable nor the executable for a value.
 */
const WRAPPERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["env", new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"])],
  ["time", new Set(["-f", "--format", "-o", "--output"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["nohup", new Set<string>()],
  ["ionice", new Set(["-c", "--class", "-n", "--classdata"])],
  ["taskset", new Set<string>()],
  ["command", new Set<string>()],
  ["exec", new Set(["-a"])],
  ["stdbuf", new Set(["-i", "--input", "-o", "--output", "-e", "--error"])],
  ["timeout", new Set(["-s", "--signal", "-k", "--kill-after"])],
  ["sudo", new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-h", "--host", "-p", "--prompt", "-U", "--other-user", "-r", "--role", "-t", "--type", "-D", "--chdir", "-T", "--command-timeout"])],
]);
/** Helper commands that carry no workload of their own in a pipeline/list. */
const TRIVIAL = new Set([
  "cd",
  "pushd",
  "popd",
  "export",
  "set",
  "true",
  "false",
  ":",
  "echo",
  "printf",
  "cat",
  "head",
  "tail",
  "grep",
  "egrep",
  "rg",
  "tee",
  "sort",
  "uniq",
  "wc",
  "sed",
  "awk",
  "tr",
  "cut",
  "less",
  "more",
  "jq",
  "column",
  "test",
  "[",
  "sleep",
  "pwd",
  "ls",
  "mkdir",
  // Exit-status plumbing and shell state: no workload of their own (`npm test; exit $?`,
  // `exit ${PIPESTATUS[0]}`, `ulimit -n 4096 && cargo test`, `[[ -d x ]] && npm test`).
  "exit",
  "return",
  "ulimit",
  "unset",
  "wait",
  "[[",
  "shopt",
  // Passive output filters: they reformat a stream, never run a workload.
  "nl",
  "ts",
  "fold",
  "strip-ansi",
  "ansi2txt",
]);

function basename(word: string): string {
  const i = word.lastIndexOf("/");
  return i >= 0 ? word.slice(i + 1) : word;
}

/** True when a wrapper's OWN option prefix (never the wrapped command's argv) selects pid mode. */
function pidMode(args: string[], valueOpts: ReadonlySet<string>): boolean {
  for (let i = 0; i < args.length && args[i].startsWith("-") && args[i] !== "--"; i++) {
    const a = args[i];
    // Separate (`-p 1`), attached (`-p1`, `-P1`, `-u1000`) and `--opt=value` forms all select pid mode.
    if (/^--(pid|pgid|uid|all-tasks)(=|$)/.test(a) || /^-[A-Za-z]*[pPua]/.test(a)) return true;
    if (valueOpts.has(args[i])) i++;
  }
  return false;
}

/** Strip env-assignment prefixes, redirections and wrappers; returns remaining argv. */
function normalize(seg: string[]): string[] {
  let argv = seg;
  for (let guard = 0; guard < 8 && argv.length > 0; guard++) {
    let i = 0;
    while (i < argv.length && ENV_ASSIGN.test(argv[i])) i++;
    argv = argv.slice(i);
    if (argv.length === 0) break;
    const head = basename(argv[0]);
    const valueOpts = WRAPPERS.get(head);
    if (valueOpts === undefined) break;
    // `ionice -p PID` / `taskset -p MASK PID` act on an existing process: there is no wrapped command.
    if ((head === "ionice" || head === "taskset") && pidMode(argv.slice(1), valueOpts)) break;
    // `command -v|-V NAME` only looks a command up; it never runs it.
    if (head === "command") {
      const own = argv.slice(1, argv.length - skipOptions(argv.slice(1), valueOpts).length);
      if (own.some((a) => /^-[a-zA-Z]*[vV]/.test(a))) return [];
    }
    let j = 1;
    // skip this wrapper's own options (and a timeout duration)
    while (j < argv.length && (argv[j].startsWith("-") || ENV_ASSIGN.test(argv[j]))) {
      if (argv[j] === "--") {
        j++;
        break;
      }
      if (valueOpts.has(argv[j]) && j + 1 < argv.length) j++;
      j++;
    }
    if (head === "timeout" && j < argv.length && /^\d/.test(argv[j])) j++;
    if (head === "taskset" && j < argv.length) j++; // the CPU mask/list operand
    argv = argv.slice(j);
  }
  return argv;
}

interface Partial {
  family: CommandFamily;
  kind: CommandKind;
  scope: CommandScope;
}

const has = (args: string[], ...flags: string[]): boolean =>
  args.some((a) => flags.some((f) => a === f || a.startsWith(`${f}=`)));
const positionals = (args: string[]): string[] => args.filter((a) => !a.startsWith("-"));

/** Own-property lookup: an input like `constructor`/`__proto__` must never resolve via the prototype. */
function lookup<V>(map: Readonly<Record<string, V>>, key: string): V | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/**
 * Positional arguments after dropping options AND the separate values of the options in
 * `valueOpts` (`--target ES2022`, `-n 5`), so an option value is never counted as a target.
 */
function operands(args: string[], valueOpts: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") continue;
    if (a.startsWith("-")) {
      if (valueOpts.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

/** Strip a leading option prefix (and the values of `valueOpts`); returns the rest. */
function skipOptions(args: string[], valueOpts: ReadonlySet<string>): string[] {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    if (args[i] === "--") return args.slice(i + 1);
    if (valueOpts.has(args[i])) i++;
    i++;
  }
  return args.slice(i);
}

/** cargo (and libtest/nextest) options that take a separate value: never test selectors. */
const CARGO_VALUE_OPTS: ReadonlySet<string> = new Set([
  "-j",
  "--jobs",
  "-F",
  "--features",
  "--target",
  "--target-dir",
  "--profile",
  "--manifest-path",
  "--config",
  "--color",
  "--message-format",
  "--exclude",
  "--test",
  "--bin",
  "--example",
  "--bench",
  "--test-threads",
  "--skip",
  "--format",
  "--partition",
  "-E",
  "--filterset",
  "-P",
]);

function cargo(args: string[]): Partial {
  const rest = [...args];
  // Toolchain selectors (`+nightly`) and leading global options may interleave in any order.
  while (rest.length > 0 && (rest[0].startsWith("-") || rest[0].startsWith("+"))) {
    const f = rest.shift() ?? "";
    if ((f === "-C" || f === "--manifest-path" || f === "--config" || f === "-Z") && rest.length > 0) rest.shift();
  }
  const sub = rest.shift() ?? "";
  // `cargo nextest run|list …`: the nextest subcommand is not a test selector.
  if (sub === "nextest" && rest.length > 0 && !rest[0].startsWith("-")) rest.shift();
  const kinds: Record<string, CommandKind> = {
    build: "build",
    b: "build",
    test: "test",
    t: "test",
    nextest: "test",
    check: "check",
    c: "check",
    clippy: "lint",
    fmt: "format",
    run: "run",
    r: "run",
    bench: "test",
    doc: "build",
    install: "install",
    fetch: "install",
    update: "install",
    metadata: "query",
    tree: "query",
  };
  const kind = lookup(kinds, sub) ?? (sub === "" ? "unknown" : "other");
  let scope: CommandScope;
  if (has(rest, "-p", "--package")) scope = "package";
  else if (has(rest, "--workspace", "--all")) scope = "workspace";
  else if (
    kind === "test" &&
    (has(rest, "--test", "--lib", "--bin", "--example", "--bench", "--partition", "-E", "--filterset", "--skip") || operands(rest, CARGO_VALUE_OPTS).length > 0))
    scope = "targeted";
  else scope = kind === "query" || kind === "other" || kind === "unknown" ? "unknown" : "workspace";
  return { family: "cargo", kind, scope };
}

/** Package-manager options that take a separate value. */
const NPM_VALUE_OPTS: ReadonlySet<string> = new Set([
  "-w",
  "--workspace",
  "--filter",
  "-F",
  "--prefix",
  "-C",
  "--dir",
  "--cwd",
  "--loglevel",
  "--registry",
  "--cache",
  "--userconfig",
  "--tag",
  "--reporter",
  "--script-shell",
]);

function npmLike(manager: string, args: string[]): Partial {
  const pkg = has(args, "-w", "--workspace", "--filter", "-F", "--prefix", "-C", "--dir", "--cwd");
  const all = has(args, "--workspaces", "-ws", "-r", "--recursive");
  let rest = skipOptions(args, NPM_VALUE_OPTS);
  let sub = rest[0] ?? "";
  rest = rest.slice(1);
  // `yarn workspace <name> <script…>`: a single-package invocation of the script. Yarn-only —
  // for npm/pnpm/bun `workspace` is just a custom script name with arguments.
  const yarnWorkspace = manager === "yarn" && sub === "workspace" && rest.length >= 2;
  if (yarnWorkspace) {
    sub = rest[1];
    rest = rest.slice(2);
  }
  if (sub === "run" || sub === "run-script") {
    rest = skipOptions(rest, NPM_VALUE_OPTS);
    sub = rest[0] ?? "";
    rest = rest.slice(1);
  }
  const direct: Record<string, CommandKind> = {
    ci: "install",
    install: "install",
    i: "install",
    add: "install",
    update: "install",
    test: "test",
    t: "test",
    ls: "query",
    list: "query",
    view: "query",
    outdated: "query",
  };
  let kind: CommandKind = lookup(direct, sub) ?? "unknown";
  if (kind === "unknown") {
    // Script names are user-derived: map by well-known prefix only, never echo the name.
    if (/^(test|e2e)(?::|$)/.test(sub)) kind = "test";
    else if (/^(build|compile|bundle)(?::|$)/.test(sub)) kind = "build";
    else if (/^(lint|biome)(?::|$)/.test(sub)) kind = "lint";
    else if (/^(typecheck|tsc|check|gen:check|layout:check)(?::|$)/.test(sub)) kind = "check";
    else if (/^(fmt|format)(?::|$)/.test(sub)) kind = "format";
    else if (/^(start|dev|serve|exec|x|dlx)$/.test(sub)) kind = "run";
    else if (sub !== "") kind = "other";
  }
  let scope: CommandScope;
  if (pkg || yarnWorkspace) scope = "package";
  else if (all) scope = "workspace";
  else if (kind === "test" && operands(rest, NPM_VALUE_OPTS).length > 0) scope = "targeted";
  else if (kind === "query" || kind === "other" || kind === "unknown") scope = "unknown";
  else scope = "workspace";
  return { family: "npm", kind, scope };
}

const NODE_VALUE_OPTS: ReadonlySet<string> = new Set([
  "--test-reporter",
  "--test-reporter-destination",
  "--test-concurrency",
  "--test-timeout",
  "--test-shard",
  "--test-name-pattern",
  "--test-skip-pattern",
  "--import",
  "--require",
  "-r",
  "--loader",
  "--experimental-loader",
  "--conditions",
  "-C",
  "--env-file",
  "--input-type",
  "--watch-path",
  "--inspect-port",
  "--stack-size",
  "--max-old-space-size",
]);

/** Node's executable-option prefix: options before the script (or `--`); the rest is argv. */
function nodePrefix(args: string[]): { opts: string[]; rest: string[] } {
  // `opts` holds option NAMES only — an option's value (`-e '--test'`) is never inspected as an option.
  const opts: string[] = [];
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    if (args[i] === "--") return { opts, rest: args.slice(i + 1) };
    opts.push(args[i]);
    if ((NODE_VALUE_OPTS.has(args[i]) || NODE_EVAL_OPTS.has(args[i])) && i + 1 < args.length) i++;
    i++;
  }
  return { opts, rest: args.slice(i) };
}
const NODE_EVAL_OPTS: ReadonlySet<string> = new Set(["-e", "--eval", "-p", "--print"]);

function node(args: string[]): Partial {
  // Only the executable options select the mode: a forwarded `script.js --test` or the code in
  // `-e '--test'` must never activate test-runner classification.
  const { opts, rest } = nodePrefix(args);
  if (has(opts, "--test")) {
    const subset = rest.length > 0 || has(opts, "--test-name-pattern", "--test-only", "--test-shard");
    return { family: "node", kind: "test", scope: subset ? "targeted" : "workspace" };
  }
  if (has(opts, ...NODE_EVAL_OPTS)) return { family: "node", kind: "run", scope: "unknown" };
  if (rest.length === 0) return { family: "node", kind: "unknown", scope: "unknown" };
  return { family: "node", kind: "run", scope: "targeted" };
}

/** tsc compiler options that take a separate value (`--target ES2022`, `-p tsconfig.json`). */
const TSC_VALUE_OPTS: ReadonlySet<string> = new Set([
  "-p",
  "--project",
  "-t",
  "--target",
  "-m",
  "--module",
  "--moduleResolution",
  "--lib",
  "--outDir",
  "--outFile",
  "--rootDir",
  "--baseUrl",
  "--jsx",
  "--types",
  "--typeRoots",
  "--declarationDir",
  "--tsBuildInfoFile",
  "--locale",
]);

function typescript(args: string[]): Partial {
  // Kind and scope are independent: `-p` selects a project, only `--noEmit` disables emission.
  const kind: CommandKind = has(args, "--noEmit") ? "check" : "build";
  if (has(args, "-p", "--project")) return { family: "typescript", kind, scope: "package" };
  if (has(args, "-b", "--build")) return { family: "typescript", kind, scope: "workspace" };
  return { family: "typescript", kind, scope: operands(args, TSC_VALUE_OPTS).length > 0 ? "targeted" : "workspace" };
}

/** Maven options that take a separate value (`-P test`, `-pl mod`, `-T 4`). */
const MVN_VALUE_OPTS: ReadonlySet<string> = new Set([
  "-P",
  "--activate-profiles",
  "-pl",
  "--projects",
  "-f",
  "--file",
  "-s",
  "--settings",
  "-gs",
  "--global-settings",
  "-t",
  "--toolchains",
  "-T",
  "--threads",
  "-rf",
  "--resume-from",
  "-l",
  "--log-file",
  "-D",
  "--define",
  "-b",
  "--builder",
]);

function maven(args: string[]): Partial {
  const goals = operands(args, MVN_VALUE_OPTS);
  const any = (re: RegExp): boolean => goals.some((goal) => re.test(goal));
  let kind: CommandKind = "other";
  if (any(/^(verify|install|integration-test|test)$/)) kind = "test";
  else if (any(/^(compile|test-compile|package)$/)) kind = "build";
  else if (any(/^(spotless|checkstyle|license)/)) kind = "lint";
  else if (any(/^dependency:/)) kind = "query";
  else if (goals.length === 0) kind = "unknown";
  let scope: CommandScope = "workspace";
  if (args.some((a) => /^-Dtest=|^-Dit\.test=/.test(a))) scope = "targeted";
  else if (has(args, "-pl", "--projects", "-f", "--file")) scope = "package";
  else if (kind === "query" || kind === "other" || kind === "unknown") scope = "unknown";
  return { family: "jvm", kind, scope };
}

/** Gradle options that take a separate value (`-x test`, `--tests Foo`, `-p dir`). */
const GRADLE_VALUE_OPTS: ReadonlySet<string> = new Set([
  "-x",
  "--exclude-task",
  "--tests",
  "-p",
  "--project-dir",
  "-c",
  "--settings-file",
  "-I",
  "--init-script",
  "-g",
  "--gradle-user-home",
  "--max-workers",
  "--console",
  "--warning-mode",
  "-D",
  "--system-prop",
  "-P",
  "--project-prop",
]);

function gradle(args: string[]): Partial {
  const tasks = operands(args, GRADLE_VALUE_OPTS);
  const names = tasks.map((t) => t.slice(t.lastIndexOf(":") + 1));
  let kind: CommandKind = tasks.length === 0 ? "unknown" : "other";
  if (names.some((n) => /^(test|check|integrationTest)$/.test(n))) kind = "test";
  else if (names.some((n) => /^(build|assemble|compile\w*|jar)$/.test(n))) kind = "build";
  else if (names.some((n) => /^spotless/.test(n))) kind = "format";
  else if (names.some((n) => /^dependencies$/.test(n))) kind = "query";
  let scope: CommandScope;
  if (has(args, "--tests")) scope = "targeted";
  else if (tasks.some((t) => t.lastIndexOf(":") > 0) || has(args, "-p", "--project-dir")) scope = "package";
  else scope = kind === "query" || kind === "other" || kind === "unknown" ? "unknown" : "workspace";
  return { family: "jvm", kind, scope };
}

function dlang(head: string, args: string[]): Partial {
  if (head === "dub") {
    const rest = positionals(args);
    const sub = rest[0] ?? "";
    const kinds: Record<string, CommandKind> = {
      build: "build",
      test: "test",
      run: "run",
      lint: "lint",
      fetch: "install",
      upgrade: "install",
      describe: "query",
    };
    const kind = lookup(kinds, sub) ?? (sub === "" ? "build" : "other");
    let scope: CommandScope = "workspace";
    if (has(args, "--root") || (rest.length > 1 && sub !== "run")) scope = "package";
    if (kind === "query" || kind === "other") scope = "unknown";
    return { family: "d", kind, scope };
  }
  // compilers: dmd / ldc2 / ldmd2 / gdc / rdmd
  const kind: CommandKind = has(args, "-unittest") ? "test" : head === "rdmd" ? "run" : "build";
  return { family: "d", kind, scope: positionals(args).length > 0 ? "targeted" : "unknown" };
}

/** Verification-tool options that take a separate value (a test-name filter included). */
const VERIFY_VALUE_OPTS: ReadonlySet<string> = new Set([
  "--config",
  "--config-path",
  "--maxWorkers",
  "-w",
  "--workers",
  "-j",
  "--jobs",
  "--reporter",
  "-f",
  "--format",
  "--formatter",
  "-o",
  "--output-file",
  "--ignore-path",
  "--rcfile",
  "--project",
  "--timeout",
  "--testTimeout",
  "--max-warnings",
  "--ext",
  "--cache-location",
  "--plugin",
  "--rule",
  "--env",
  "--parser",
  "--shard",
  "--retries",
  "--root",
  "--dir",
  "--environment",
  "--pool",
  "--log-level",
  "--severity",
  "-s",
  "--shell",
  "-t",
  "--testNamePattern",
  "-g",
  "--grep",
  "-k",
  "-m",
]);
/** Test-runner options that select a subset of tests (by name, path, or shard). */
const VERIFY_FILTER_OPTS = ["-t", "--testNamePattern", "-g", "--grep", "-k", "--testPathPattern", "--shard"];

function verification(head: string, args: string[]): Partial {
  const lint = new Set(["eslint", "biome", "clippy", "ruff", "shellcheck", "actionlint", "golangci-lint"]);
  const fmt = new Set(["prettier", "rustfmt", "gofmt", "dfmt"]);
  const test = new Set(["jest", "vitest", "mocha", "pytest", "playwright"]);
  // Tools whose first positional is a subcommand, not a target.
  const subcommands: Readonly<Record<string, ReadonlySet<string>>> = {
    biome: new Set(["check", "lint", "format", "ci"]),
    ruff: new Set(["check", "format"]),
    vitest: new Set(["run", "watch", "dev", "bench", "related"]),
    playwright: new Set(["test"]),
  };
  const subs = lookup(subcommands, head);
  const sub = subs !== undefined && args.length > 0 && subs.has(args[0]) ? args[0] : "";
  const toolArgs = sub === "" ? args : args.slice(1);
  let kind: CommandKind = "check";
  if (lint.has(head)) kind = (head === "biome" || head === "ruff") && sub === "format" ? "format" : "lint";
  else if (fmt.has(head)) kind = "format";
  else if (test.has(head)) kind = "test";
  // Option values (`--maxWorkers 2`, `--config x.js`) never narrow the workload; a name/grep filter does.
  const valueOpts = new Set(VERIFY_VALUE_OPTS);
  if (head !== "prettier") valueOpts.add("-c"); // prettier `-c` is `--check`, a flag
  const narrowed = test.has(head) && has(toolArgs, ...VERIFY_FILTER_OPTS);
  const targets = operands(toolArgs, valueOpts).filter((a) => a !== ".");
  return { family: "verification", kind, scope: narrowed || targets.length > 0 ? "targeted" : "workspace" };
}

function git(args: string[]): Partial {
  const rest = [...args];
  while (rest.length > 0 && rest[0].startsWith("-")) {
    const f = rest.shift() ?? "";
    if ((f === "-C" || f === "-c" || f === "--git-dir" || f === "--work-tree") && rest.length > 0) rest.shift();
  }
  const sub = rest[0] ?? "";
  const subArgs = rest.slice(1);
  const reads = new Set(["status", "log", "diff", "show", "ls-files", "ls-remote", "rev-parse", "blame", "grep", "describe", "shortlog", "cat-file", "merge-base"]);
  const writes = new Set(["commit", "push", "add", "rm", "mv", "checkout", "switch", "restore", "reset", "rebase", "merge", "cherry-pick", "revert", "fetch", "clone", "pull", "am", "apply", "clean", "init", "gc"]);
  let kind: CommandKind;
  if (writes.has(sub)) kind = "vcs-write";
  else if (reads.has(sub)) kind = "vcs-read";
  else if (sub === "") kind = "unknown";
  else kind = gitMixed(sub, subArgs);
  if (kind === "other" || kind === "unknown") return { family: "git", kind, scope: "unknown" };
  // Scope follows actual path/revision selection, never argv length (`git status --short` is
  // still the whole tree). Mixed-mode commands (branch/tag/…) act on refs: workspace scope.
  const selects = (reads.has(sub) || sub === "add") && operands(subArgs, GIT_VALUE_OPTS).length > 0;
  return { family: "git", kind, scope: selects ? "targeted" : "workspace" };
}

/** git sub-command options that take a separate value (`-n 5`, `--author bob`). */
const GIT_VALUE_OPTS: ReadonlySet<string> = new Set([
  "-n",
  "--max-count",
  "--skip",
  "--author",
  "--committer",
  "--since",
  "--until",
  "--after",
  "--before",
  "--grep",
  "-S",
  "-G",
  "-m",
  "-e",
  "--format",
  "--pretty",
  "--abbrev",
  "-U",
  "--unified",
  "--diff-filter",
]);

/** Commands that read OR mutate depending on their operation: decide per invocation. */
function gitMixed(sub: string, args: string[]): CommandKind {
  const pos = positionals(args);
  const op = pos[0] ?? "";
  switch (sub) {
    case "branch":
    case "tag": {
      const mutators =
        sub === "branch"
          ? ["-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy", "-u", "--set-upstream-to", "--unset-upstream", "--edit-description", "-f", "--force"]
          : ["-d", "--delete", "-a", "--annotate", "-s", "--sign", "-u", "--local-user", "-f", "--force", "-m", "--message", "-F", "--file"];
      if (has(args, ...mutators)) return "vcs-write";
      if (has(args, "-l", "--list", "--show-current", "-a", "--all", "-r", "--remotes", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "-n", "-v", "-vv"))
        return "vcs-read";
      // a bare name creates a branch/tag; no operand lists them
      return pos.length > 0 ? "vcs-write" : "vcs-read";
    }
    case "worktree":
      if (op === "list") return "vcs-read";
      if (/^(add|remove|move|prune|lock|unlock|repair)$/.test(op)) return "vcs-write";
      return "other";
    case "stash":
      return op === "list" || op === "show" ? "vcs-read" : "vcs-write";
    case "remote":
      if (op === "" || op === "show" || op === "get-url") return "vcs-read";
      if (/^(add|remove|rm|rename|set-url|set-head|set-branches|prune|update)$/.test(op)) return "vcs-write";
      return "other";
    case "config":
      if (has(args, "--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list") || op === "get" || op === "list") return "vcs-read";
      if (has(args, "--unset", "--unset-all", "--add", "--replace-all", "--rename-section", "--remove-section", "-e", "--edit") || /^(set|unset|rename-section|remove-section|edit)$/.test(op)) return "vcs-write";
      if (pos.length === 1) return "vcs-read";
      if (pos.length >= 2) return "vcs-write";
      return "other";
    case "reflog":
      return op === "expire" || op === "delete" ? "vcs-write" : "vcs-read";
    default:
      return "other";
  }
}

/** gh global/subcommand options that take a separate value: never a group or verb. */
const GH_VALUE_OPTS: ReadonlySet<string> = new Set(["-R", "--repo", "--hostname"]);

function gh(args: string[]): Partial {
  const p = operands(args, GH_VALUE_OPTS);
  const group = p[0] ?? "";
  const verb = p[1] ?? "";
  let kind: CommandKind = "query";
  if (group === "api") {
    const method = ghApiMethod(args);
    if (method !== null) kind = method === "GET" || method === "HEAD" ? "query" : "vcs-write";
    else kind = has(args, "-f", "-F", "--field", "--raw-field", "--input") ? "vcs-write" : "query";
  }
  else if (/^(create|edit|comment|merge|close|reopen|ready|review|delete|rerun|cancel|run|lock|unlock|transfer|checkout|clone|fork|sync|archive|unarchive|rename|upload|download|set|add|remove|enable|disable|develop|pin|unpin|install|upgrade)$/.test(verb)) kind = "vcs-write";
  else if (group === "") kind = "unknown";
  return { family: "gh", kind, scope: "unknown" };
}

/** The explicit `-X`/`--method` value of a `gh api` call (all forms), upper-cased; null if absent. */
function ghApiMethod(args: string[]): string | null {
  let method: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-X" || a === "--method") method = (args[++i] ?? "").toUpperCase();
    else if (a.startsWith("--method=")) method = a.slice("--method=".length).toUpperCase();
    else if (a.startsWith("-X") && a.length > 2) method = a.slice(2).replace(/^=/, "").toUpperCase();
  }
  return method;
}

/** npx/npm-exec options that take a separate value. */
const NPX_VALUE_OPTS: ReadonlySet<string> = new Set(["-p", "--package", "--cache", "--userconfig", "--registry", "--loglevel", "-w", "--workspace"]);

function npx(args: string[]): Partial {
  // `-c`/`--call` runs a shell string we do not parse.
  // Only npx's own option prefix is inspected: the wrapped tool's `-c` (e.g. vitest's config) is not npx's.
  const rest = skipOptions(args, NPX_VALUE_OPTS);
  if (has(args.slice(0, args.length - rest.length), "-c", "--call")) return { family: "npm", kind: "run", scope: "unknown" };
  // `npx tsc …` → classify the tool itself; an option-only invocation has no executable.
  return rest.length > 0 ? classifyArgv(rest) : { family: "npm", kind: "run", scope: "unknown" };
}

function classifyArgv(argv: string[]): Partial {
  const head = basename(argv[0]);
  const args = argv.slice(1);
  switch (head) {
    case "cargo":
      return cargo(args);
    case "rustc":
      return { family: "cargo", kind: "build", scope: "targeted" };
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun":
      return npmLike(head, args);
    case "npx":
      return npx(args);
    case "node":
    case "tsx":
    case "ts-node":
    case "deno":
      return node(args);
    case "tsc":
    case "vue-tsc":
      return typescript(args);
    case "mvn":
    case "mvnw":
      return maven(args);
    case "gradle":
    case "gradlew":
      return gradle(args);
    case "java":
    case "javac":
    case "kotlinc":
      return { family: "jvm", kind: head === "java" ? "run" : "build", scope: "targeted" };
    case "dub":
    case "dmd":
    case "ldc2":
    case "ldmd2":
    case "gdc":
    case "rdmd":
      return dlang(head, args);
    case "eslint":
    case "biome":
    case "prettier":
    case "rustfmt":
    case "gofmt":
    case "dfmt":
    case "ruff":
    case "shellcheck":
    case "actionlint":
    case "golangci-lint":
    case "jest":
    case "vitest":
    case "mocha":
    case "pytest":
    case "playwright":
      return verification(head, args);
    case "git":
      return git(args);
    case "gh":
      return gh(args);
    default:
      return { family: "other", kind: "other", scope: "unknown" };
  }
}

/**
 * Classify one Bash invocation. Pure, bounded (O(MAX_COMMAND_LENGTH)) and never throws; the result
 * contains only enum literals — never any part of `command`.
 */
export function classifyCommand(command: unknown): CommandClassification {
  if (typeof command !== "string") return UNKNOWN("malformed");
  if (command.length > MAX_COMMAND_LENGTH) return UNKNOWN("too-long");
  if (command.trim() === "") return UNKNOWN("empty");
  const segs = tokenize(command);
  if (segs === "malformed") return UNKNOWN("malformed");
  if (segs === "too-many") return UNKNOWN("too-many-commands");
  const substantive: Partial[] = [];
  for (const seg of segs) {
    const argv = normalize(seg);
    if (argv.length === 0) continue;
    if (TRIVIAL.has(basename(argv[0]))) continue;
    substantive.push(classifyArgv(argv));
  }
  if (substantive.length === 0) return segs.length === 0 ? UNKNOWN("empty") : result("other", "other", "unknown", "ok");
  if (substantive.length === 1) {
    const [only] = substantive;
    return result(only.family, only.kind, only.scope, "ok");
  }
  return result("compound", "compound", "unknown", "compound");
}
