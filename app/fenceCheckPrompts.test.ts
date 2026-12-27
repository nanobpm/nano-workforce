// Issue #1170: workers put no `fence-check` binary on PATH (only `$NANO_FENCE_CHECK`, a `.mjs`
// path). Every prompt and the appended cancel brief must name the fence check through the ONE
// canonical command (`FENCE_CHECK_COMMAND`) — never a bare `fence-check` an agent would try to run.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { FENCE_CHECK_COMMAND, renderAbandonBrief } from "./abandon.ts";

const PROMPTS_DIR = join(import.meta.dirname, "..", "resources", "prompts");
const BARE = /fence-check/;

function promptFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? promptFiles(join(dir, e.name)) : e.name.endsWith(".md") ? [join(dir, e.name)] : [],
  );
}

test("no prompt names a bare fence-check command (issue #1170)", () => {
  const offenders = promptFiles(PROMPTS_DIR).filter((f) => BARE.test(readFileSync(f, "utf8")));
  assertEquals(offenders, []);
});

test("prompts that mention $NANO_FENCE_CHECK use the one exact command and say unset is not a cancel (issue #1170)", () => {
  // Issue #1950: the cancel protocol is appended at runtime (renderAbandonBrief), so prompts may carry none.
  const files = promptFiles(PROMPTS_DIR).filter((f) => readFileSync(f, "utf8").includes("NANO_FENCE_CHECK"));
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    assertEquals(text.includes(`\`${FENCE_CHECK_COMMAND}\``), true, `${f} uses FENCE_CHECK_COMMAND`);
    assertEquals(/unset `\$NANO_FENCE_CHECK` is \*\*not\*\* a\s+cancellation/.test(text), true, `${f} says unset is not a cancel`);
  }
});

test("the cancel brief gives one exact fence command and never a bare fence-check (issue #1170)", () => {
  const brief = renderAbandonBrief("https://host/app/api/hooks/abandon?token=t");
  assertEquals(brief.includes(`       ${FENCE_CHECK_COMMAND}\n`), true);
  assertEquals(BARE.test(brief), false);
  assertEquals(brief.includes("c8 nano"), false);
  assertEquals(/unset[\s\S]{0,80}\*\*unavailable\*\*, which\s+is \*\*not\*\* a cancellation/.test(brief), true);
});

// Issue #1950: the cancel protocol is appended at runtime by renderAbandonBrief; a hand-copied section in a
// linked prompt drifts from it (and claimed a brief that some rounds never receive).
test("no prompt hand-copies the runtime-appended cancel protocol (issue #1950)", () => {
  const offenders = promptFiles(PROMPTS_DIR).filter((f) => readFileSync(f, "utf8").includes("## Abort if the run was cancelled"));
  assertEquals(offenders, []);
});
