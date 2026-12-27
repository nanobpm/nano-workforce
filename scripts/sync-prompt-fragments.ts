// Materialise shared agent-prompt fragments into every `resources/prompts/*.md` (issue #1101).
//
// The friction-notes paragraph is authored ONCE in app/frictionNotes.ts (and the #1193 push contract
// ONCE in app/pushContract.ts, the #1948 review-guide block ONCE in app/reviewGuide.ts, the #1950 result
// mechanism, comment attribution, follow-up provenance and closing-keyword rules ONCE in
// app/promptFragments.ts) and written between its
// markers into each prompt (the deployed prompts are standalone linked resources, so the text must be
// IN each file). `scripts/sync-prompt-fragments.test.ts` (under `npm test`) is the drift guard.
//
//   node --experimental-strip-types scripts/sync-prompt-fragments.ts          # write prompts
//   node --experimental-strip-types scripts/sync-prompt-fragments.ts --check  # verify (CI)
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { withFrictionNotes } from "../app/frictionNotes.ts";
import { applyPromptFragments } from "../app/promptFragments.ts";
import { withPublicArtefactHygiene } from "../app/publicArtefactHygiene.ts";
import { applyPushContract } from "../app/pushContract.ts";
import { applyReviewGuideBlock } from "../app/reviewGuide.ts";
import { applyStopGatePrompt } from "../app/stopGate.ts";
import { applyWorkspaceContract } from "../app/workspaceContract.ts";
import { isEntryPoint } from "./entryPoint.ts";

const ROOT = decodeURIComponent(new URL("../", import.meta.url).pathname);
export const PROMPTS_DIR = `${ROOT}resources/prompts`;

/** Every prompt file whose materialised text differs from its current text. */
export function staleFragmentFiles(): { file: string; next: string }[] {
  const out: { file: string; next: string }[] = [];
  for (const name of readdirSync(PROMPTS_DIR).filter((f) => f.endsWith(".md")).sort()) {
    const file = `${PROMPTS_DIR}/${name}`;
    const cur = readFileSync(file, "utf8");
    const next = withPublicArtefactHygiene(
      withFrictionNotes(applyPromptFragments(name, applyStopGatePrompt(name, applyPushContract(name, applyReviewGuideBlock(name, applyWorkspaceContract(name, cur)))))),
    );
    if (next !== cur) out.push({ file, next });
  }
  return out;
}

if (isEntryPoint(import.meta)) {
  const stale = staleFragmentFiles();
  if (process.argv.includes("--check")) {
    if (stale.length > 0) {
      console.error(`prompt fragments out of date (run \`npm run sync:prompt-fragments\`):\n${stale.map((s) => `  ${s.file}`).join("\n")}`);
      process.exit(1);
    }
    console.log("prompt fragments: in sync");
  } else {
    for (const s of stale) writeFileSync(s.file, s.next);
    console.log(`prompt fragments: updated ${stale.length} file(s)`);
  }
}
