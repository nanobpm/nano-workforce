// Shipped agent skills (skills/*/SKILL.md, issue #905). Every skill must have valid frontmatter
// whose `name` matches its directory, so agent runtimes (Copilot CLI, Claude, nano-coder) can load
// it. The c8ctl driver skill must only name commands the spec generates (#1310).
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { collectOperations, parseSpec } from "@nanobpm/urban/toolkit";
import { assert, assertEquals } from "#test-assert";

const SKILLS = join(dirname(dirname(fileURLToPath(import.meta.url))), "skills");

function frontmatter(md: string): Record<string, string> {
  const m = md.match(/^---\n([\s\S]*?)\n---\n/);
  assert(m, "SKILL.md starts with a --- frontmatter block");
  const out: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^([a-z_-]+):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2];
  }
  return out;
}

const dirs = readdirSync(SKILLS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

test("every shipped skill has frontmatter whose name matches its directory", () => {
  assert(dirs.includes("nano-workforce") && dirs.includes("nano-workforce-driver"));
  for (const dir of dirs) {
    const fm = frontmatter(readFileSync(join(SKILLS, dir, "SKILL.md"), "utf8"));
    assertEquals(fm.name, dir);
    assert(fm.description && fm.description.length > 40, `${dir} has a useful description`);
  }
});

// Drift guard (issue #1310): every `c8ctl nwf <command…>` the driver/bootstrap skills name must be
// a command the extension generates from openapi.yaml's x-cli (operator-audience ones included).
const SPEC = collectOperations(parseSpec(readFileSync(join(dirname(SKILLS), "openapi.yaml"), "utf8")));
const COMMANDS = new Set(SPEC.filter((op) => op.cli && op.cli.exclude !== true).map((op) => op.cli?.command.join(" ")));

// Command paths are read only from code (inline `…` spans and fenced blocks), where the path ends
// at the first non-word token (a flag, `<arg>`, `|`, `…`, or the end of the span). Each path must
// then equal a generated command EXACTLY, so a typo beneath a real parent (`guide skilll`) fails.
function codeText(md: string): string[] {
  const fenced = [...md.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const rest = md.replace(/```[^\n]*\n[\s\S]*?```/g, "");
  const inline = [...rest.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
  return [...fenced.flatMap((b) => b.split("\n")), ...inline];
}

function nwfCommands(md: string): string[] {
  return codeText(md).flatMap((t) => [...t.matchAll(/c8ctl nwf ((?:[a-z][a-z0-9-]*)(?: [a-z][a-z0-9-]*)*)(?=$|[\s|;,)])/g)].map((m) => m[1]));
}

test("every c8ctl nwf command in the shipped skills maps to a spec operation", () => {
  for (const dir of ["nano-workforce", "nano-workforce-driver"]) {
    const found = nwfCommands(readFileSync(join(SKILLS, dir, "SKILL.md"), "utf8"));
    assert(found.length > 0, `${dir} names c8ctl nwf commands`);
    for (const words of found) assert(COMMANDS.has(words), `${dir}: \`c8ctl nwf ${words}\` is not a generated command`);
  }
});

test("the drift guard rejects an unknown command, including a typo beneath a real parent", () => {
  for (const bad of ["run `c8ctl nwf frobnicate all`", "`c8ctl nwf guide skilll --variant driver`", "```bash\nc8ctl nwf graph shw x\n```"]) {
    const found = nwfCommands(bad);
    assertEquals(found.length, 1, bad);
    assert(!COMMANDS.has(found[0]), `accepted ${bad}`);
  }
  assertEquals(nwfCommands("`c8ctl nwf guide skill --variant driver --profile p`"), ["guide skill"]);
});

test("the driver skill keeps the structure that works", () => {
  const md = readFileSync(join(SKILLS, "nano-workforce-driver", "SKILL.md"), "utf8");
  for (const h of ["Setup and conventions", "Orient first", "Submit work", "Answer escalations", "Change, cancel and inspect", "When to intervene", "Traps", "Hot-reload a worker host"]) {
    assert(md.includes(h), `driver covers ${h}`);
  }
  for (const s of ["--fields", "--compact", "--dry-run", "--help", "customInstructions", "autoResolveEscalations", "blockedOn", "maxRounds", "c8ctl extension update nwf", "may have been applied", "c8ctl nwf ack done", "supervisor upgrade", "supervisor reload", "supervisor install", "successor daemon died", "TMPDIR", "c8ctl nano update --check", "#hot-code-reload-supervisor-reload--workforce-reload", "#rolling-daemon-hot-upgrade-supervisor-upgrade", "Never use these to adopt new code on a busy host"]) {
    assert(md.includes(s), `driver mentions ${s}`);
  }
  for (const leak of ["agents-vm", "58081", "omarchy", "merlin", "d8ctl"]) assert(!md.toLowerCase().includes(leak), `leak: ${leak}`);
  for (const re of [/\.local\b/, /ts\.net/, /\b\d{1,3}(\.\d{1,3}){3}\b/, /\/Users\//, /\/home\//]) assert(!re.test(md), `leak: ${re}`);
});

test("the curl operator skill is retired (issue #1310)", () => {
  assert(!dirs.includes("nano-workforce-http"));
});

test("the writing-quality and triaging-issues seed skills ship (issue #659)", () => {
  assert(dirs.includes("writing-quality") && dirs.includes("triaging-issues"));
  const wq = readFileSync(join(SKILLS, "writing-quality", "SKILL.md"), "utf8");
  assert(wq.includes("## AI tells to avoid") && wq.includes("## Plain-English alternatives"));
  assert(/PR description/.test(frontmatter(wq).description), "routes on PR descriptions");
  const tr = readFileSync(join(SKILLS, "triaging-issues", "SKILL.md"), "utf8");
  assert(tr.includes("Never create or invent a\nlabel"), "never invent labels");
  assert(tr.includes("gh label list"), "reads the repo's existing label vocabulary");
  assert(tr.includes("--state closed"), "dedupes against closed issues too");
  // Every repo-scoped gh command must name its repo, or it acts on the cwd checkout.
  for (const cmd of tr.match(/gh (?:issue|label) [a-z]+[^`\n]*/g) ?? []) {
    if (/^gh label create/.test(cmd)) continue; // only mentioned as forbidden
    assert(/ -R /.test(cmd), `missing -R <owner/repo>: ${cmd}`);
  }
});

test("missing-skill fallback names itself after its directory (loader name == directory)", async () => {
  const { readSkill } = await import("../app/agentSkill.ts");
  for (const dir of ["nano-workforce", "nano-workforce-driver"]) {
    const md = readSkill(join("/nonexistent-skill-root", dir, "SKILL.md"));
    assertEquals(frontmatter(md).name, dir);
  }
});
