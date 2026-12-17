// The Nano Workforce agent *skills* served by GET /app/api/agent/skill (operationId
// `getAgentSkill`, issue #1310). Two variants, one operation:
//
//   - `bootstrap` (default) — `skills/nano-workforce/SKILL.md`: install c8ctl, add a profile, add
//     the generated `c8ctl nwf` extension from THIS instance's OpenAPI spec, then fetch the driver.
//   - `driver` (`?variant=driver`) — `skills/nano-workforce-driver/SKILL.md`: the generic
//     `c8ctl nwf …` driving playbook. No machine-specific details (test-guarded), and every
//     `c8ctl nwf <command>` it names is checked against `openapi.yaml` (the drift guard).
//
// The skills are plain markdown kept OUT of `resources/` (not deployables, ADR 0062) and read from
// the checkout at module load — same approach as agentGuide.ts / version.ts. Placeholders are
// substituted per request from the ONE canonical derivation, `skillPaths(apiBase)`, so both the
// console app-view prefix and a standalone deploy render correctly (no hard-coded root paths, #1271).
//
// Reading is best-effort: a missing file yields a short built-in fallback rather than throwing.
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** The served skill variants. `bootstrap` is the default. */
export const SKILL_VARIANTS = ["bootstrap", "driver"] as const;
export type SkillVariant = (typeof SKILL_VARIANTS)[number];

export const SKILL_FILES: Record<SkillVariant, string> = {
  bootstrap: join(REPO_ROOT, "skills", "nano-workforce", "SKILL.md"),
  driver: join(REPO_ROOT, "skills", "nano-workforce-driver", "SKILL.md"),
};

/** Read a skill file; on failure return a fallback whose frontmatter `name` is the skill's own
 *  directory name, so loaders that require name == directory still accept it. Exported for tests. */
export function readSkill(path: string): string {
  const name = basename(dirname(path));
  try {
    return readFileSync(path, "utf8");
  } catch {
    return [
      "---",
      `name: ${name}`,
      "description: Drive and debug a running Nano Workforce instance.",
      "---",
      "",
      "# Nano Workforce operator skill",
      "",
      "This skill could not be read from this deployment. Fetch the live operator guide and follow",
      "it instead — it is the authoritative, version-matched playbook:",
      "",
      "    curl -sS __BASE__/agent",
      "",
      "If the instance is secured with a shared secret (NANO_PR_WEBHOOK_SECRET), add its value as an",
      "`x-hook-secret` header. Confirm which instance you are driving before any side-effecting call.",
      "",
    ].join("\n");
  }
}

// Read the raw skills once, at module load. Frozen for the life of the process.
const RAW: Record<SkillVariant, string> = {
  bootstrap: readSkill(SKILL_FILES.bootstrap),
  driver: readSkill(SKILL_FILES.driver),
};

/** Parse a `variant` query value; `undefined` when it is not a known variant. Blank → bootstrap. */
export function parseSkillVariant(raw: unknown): SkillVariant | undefined {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (v === "") return "bootstrap";
  return SKILL_VARIANTS.find((k) => k === v);
}

/** The instance-specific paths a skill renders, derived from the control-API base
 *  (e.g. "https://host/console/app-view/Workforce/app/api"). The ONE derivation: the spec lives at
 *  `<app>/api-docs/openapi.json` and MCP at `<app>/mcp`, siblings of `<app>/api`. */
export function skillPaths(apiBase: string): {
  base: string;
  apiPath: string;
  specUrl: string;
  specPath: string;
  mcpUrl: string;
} {
  const base = apiBase.replace(/\/+$/, "");
  const appRoot = base.replace(/\/api$/, "");
  const specUrl = `${appRoot}/api-docs/openapi.json`;
  const pathOf = (u: string) => {
    try {
      return new URL(u).pathname;
    } catch {
      return u;
    }
  };
  return { base, apiPath: pathOf(base), specUrl, specPath: pathOf(specUrl), mcpUrl: `${appRoot}/mcp` };
}

/**
 * Render a skill for a given app control-API base (e.g. "https://host/app/api"), substituting every
 * placeholder so the examples target THIS instance.
 */
export function renderAgentSkill(apiBase: string, variant: SkillVariant = "bootstrap"): string {
  const p = skillPaths(apiBase);
  return RAW[variant]
    .replaceAll("__SPEC_URL__", p.specUrl)
    .replaceAll("__SPEC_PATH__", p.specPath)
    .replaceAll("__API_PATH__", p.apiPath)
    .replaceAll("__MCP_URL__", p.mcpUrl)
    .replaceAll("__BASE__", p.base);
}
