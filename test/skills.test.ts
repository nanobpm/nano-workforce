// Shipped agent skills (skills/*/SKILL.md, issue #905). Every skill must have valid frontmatter
// whose `name` matches its directory, so agent runtimes (Copilot CLI, Claude, nano-coder) can load
// it. The HTTP-only operator skill must stay a bootstrap onto the live guide, and must keep the
// traps the guide doesn't cover: the cancel door outside /app/api, and changing a running job's
// settings through engine variables rather than cancel and resubmit (#904).
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
  assert(dirs.includes("nano-workforce") && dirs.includes("nano-workforce-http"));
  for (const dir of dirs) {
    const fm = frontmatter(readFileSync(join(SKILLS, dir, "SKILL.md"), "utf8"));
    assertEquals(fm.name, dir);
    assert(fm.description && fm.description.length > 40, `${dir} has a useful description`);
  }
});

test("the HTTP operator skill bootstraps onto the live guide and keeps the guide's gaps", () => {
  const md = readFileSync(join(SKILLS, "nano-workforce-http", "SKILL.md"), "utf8");
  assert(md.includes('"$BASE/agent"'), "fetches the live operator guide");
  assert(md.includes('--netrc-file "$NANO_WORKFORCE_NETRC"'), "netrc path stays one argument");
  assert(!/C="\$C /.test(md), "no string-built curl command (loses argument boundaries)");
  assert(md.includes("omits feature and plan root"), "/status coverage stated accurately");
  assert(md.includes("convergeOnly"), "active PR loop control documented");
  assert(!/"autoResolveEscalations":true/.test(md), "no engine-only PUT of the durable escalation flag");
  assert(md.includes("only while the run is active"), "idempotency boundary stated");
  assert(md.includes("localhost fallback needs explicit confirmation"), "localhost-only instance gated");
  for (const kind of ["| PR (convergence loop) |", "| Feature |", "| Epic (plan fan-out) |", "| Delivery graph |"]) {
    assert(md.includes(kind), `escalation opt-in table covers ${kind}`);
  }
  assert(!md.includes("never narrowed,\n  by a later submit"), "no blanket widen-only claim");
  assert(md.includes("only batch-admission staging widens it"), "epic widen-only scoped to batch admission");
  assert(md.includes("PRs its convergence connectors submit"), "delivery connector PR inheritance documented");
  assert(md.includes("re-admission replaces the flag with the new value"), "feature re-admission narrows the flag");
  assert(md.includes("x-hook-secret"), "covers the shared-secret guard");
  assert(md.includes("$BASE/actions/cancel"), "cancels through the documented /app/api door");
  assert(!md.includes("${BASE%/api}/actions/cancel"), "no stale outside-/app/api cancel route");
  assert(md.includes('ENGINE="${BASE%%/console/*}"'), "defines $ENGINE explicitly");
  assert(md.includes('"$BASE/agent/skill"'), "defers routes to the canonical served skill");
  assert(md.includes("/v2/element-instances/<featureProcessKey>/variables"), "changes settings in place");
  assert(!/mcp/i.test(frontmatter(md).description.replace(/no MCP|MCP gateway/gi, "")), "HTTP only");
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
