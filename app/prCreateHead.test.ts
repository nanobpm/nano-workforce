// Guard (issue #1175): every `gh pr create` instruction we hand an agent passes `--head <branch>`.
// Without it `gh` infers the head from local state and — when an earlier run's branch of the same
// name lingers on the remote — reports the branch as not pushed. The app's own PR creation
// (`createPullRequest`, app/github.ts) passes `--head` too.
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { assert } from "#test-assert";
import { renderBaseBranchBrief } from "./plan.ts";
import { retryNudgeFor } from "./implementReconcile.ts";

function createInvocations(text: string): string[] {
  // The checkpoint list only NAMES the moment ("immediately before `gh pr create`"), it is not an
  // invocation — and it is a synced block, so it is excluded here.
  const stripped = text.replace(/<!-- checkpoints:begin -->[\s\S]*?<!-- checkpoints:end -->/g, "");
  return stripped.match(/`gh pr create[^`]*`/g) ?? [];
}

test("every `gh pr create` in an agent prompt passes --head (#1175)", () => {
  const dir = new URL("../resources/prompts/", import.meta.url);
  const sources: [string, string][] = readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => [f, readFileSync(new URL(f, dir), "utf8")]);
  sources.push(["plan.ts baseBranchBrief", renderBaseBranchBrief("epic/x")]);
  sources.push(["implementReconcile retryNudgeFor", retryNudgeFor("done")]);
  let seen = 0;
  for (const [name, text] of sources) {
    for (const inv of createInvocations(text)) {
      seen++;
      assert(inv.includes("--head"), `${name}: ${inv} must pass --head`);
    }
  }
  assert(seen > 0, "expected at least one gh pr create instruction");
});

test("the app's own createPullRequest passes --head to gh pr create (#1175)", () => {
  const src = readFileSync(new URL("./github.ts", import.meta.url), "utf8");
  const start = src.indexOf("export async function createPullRequest(");
  const body = src.slice(start, src.indexOf("\n}\n", start));
  assert(body.includes('"--head"'), "createPullRequest must pass --head");
});

test("every `gh pr create` the implement agent is handed opens a first-push draft with the marker (#846)", async () => {
  const { FIRST_PUSH_DRAFT_MARKER } = await import("./github.ts");
  // implement-cell appends the base-branch brief and the retry nudge AFTER feature.md, so a
  // ready-PR recipe in either would let Copilot review the head before the adversarial pass.
  const sources: [string, string][] = [
    ["feature.md", readFileSync(new URL("../resources/prompts/feature.md", import.meta.url), "utf8")],
    ["plan.ts baseBranchBrief", renderBaseBranchBrief("epic/x")],
    ["implementReconcile retryNudgeFor", retryNudgeFor("done")],
  ];
  for (const [name, text] of sources) {
    const invs = createInvocations(text);
    assert(invs.length > 0, `${name}: expected a gh pr create instruction`);
    for (const inv of invs) assert(inv.includes("--draft"), `${name}: ${inv} must pass --draft`);
    assert(text.includes(FIRST_PUSH_DRAFT_MARKER), `${name}: must name the first-push draft marker`);
  }
});
