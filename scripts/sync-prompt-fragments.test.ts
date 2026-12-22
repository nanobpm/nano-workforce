// Drift guard for the shared friction-notes paragraph (issue #1101): every agent prompt carries the
// ONE canonical block from app/frictionNotes.ts, exactly once. Run `npm run sync:prompt-fragments`.
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { FRICTION_NOTES_BEGIN, frictionNotesBlock, withFrictionNotes } from "../app/frictionNotes.ts";
import { PUBLIC_HYGIENE_BEGIN, publicArtefactHygieneBlock, withPublicArtefactHygiene } from "../app/publicArtefactHygiene.ts";
import { applyPushContract, CODE_CHANGING_PROMPTS, PUSH_CONTRACT_BEGIN, pushContractBlock, withPushContract, withoutPushContract } from "../app/pushContract.ts";
import { applyWorkspaceContract, PR_WORKSPACE_PROMPTS, WORKSPACE_CONTRACT_BEGIN, workspaceContractBlock } from "../app/workspaceContract.ts";
import { PROMPTS_DIR, staleFragmentFiles } from "./sync-prompt-fragments.ts";

test("every resources/prompts/*.md carries the canonical friction-notes block exactly once", () => {
  assertEquals(staleFragmentFiles().map((s) => s.file), []);
  for (const name of readdirSync(PROMPTS_DIR).filter((f) => f.endsWith(".md"))) {
    const md = readFileSync(`${PROMPTS_DIR}/${name}`, "utf8");
    assertEquals(md.split(FRICTION_NOTES_BEGIN).length - 1, 1, name);
    assert(md.includes(frictionNotesBlock()), name);
  }
});

test("withFrictionNotes appends once, then replaces in place (idempotent)", () => {
  const once = withFrictionNotes("# P\n\nbody\n");
  assert(once.endsWith(`${frictionNotesBlock()}\n`));
  assertEquals(withFrictionNotes(once), once);
  const stale = once.replace("Empty is fine.", "OLD");
  assertEquals(withFrictionNotes(stale), once);
});

// Issue #1193: every CODE-CHANGING prompt states the commit-don't-push / brokered-gh contract; read-only
// roles must NOT carry it (it says "commit your work", contradicting "you do not edit, commit, push").
test("code-changing prompts carry the full push contract; read-only prompts the GitHub-access-only form", () => {
  const names = readdirSync(PROMPTS_DIR).filter((f) => f.endsWith(".md"));
  for (const name of CODE_CHANGING_PROMPTS) assert(names.includes(name), `allow-listed prompt ${name} exists`);
  for (const name of names.filter((n) => !CODE_CHANGING_PROMPTS.includes(n))) {
    const md = readFileSync(`${PROMPTS_DIR}/${name}`, "utf8");
    // Read-only roles carry ONLY the GitHub-access (brokered gh) form — never the commit instruction.
    assertEquals(md.split(PUSH_CONTRACT_BEGIN).length - 1, 1, name);
    assert(md.includes(pushContractBlock(true)), `read-only prompt ${name} carries the GitHub-access form`);
    assert(!md.includes("pushes your branch after the round"), `read-only prompt ${name} must not carry the commit contract`);
  }
  for (const name of CODE_CHANGING_PROMPTS) {
    const md = readFileSync(`${PROMPTS_DIR}/${name}`, "utf8");
    assertEquals(md.split(PUSH_CONTRACT_BEGIN).length - 1, 1, name);
    assert(md.includes(pushContractBlock()), name);
    assert(md.includes("pushes your branch after the round"), name);
    assert(md.includes("brokered `gh`"), name);
    assert(md.includes("policy, not an auth fault"), name);
  }
});

test("withPushContract appends once, then replaces in place (idempotent)", () => {
  const once = withPushContract("# P\n\nbody\n");
  assert(once.endsWith(`${pushContractBlock()}\n`));
  assertEquals(withPushContract(once), once);
  assertEquals(withPushContract(once.replace("Commit, don't push.", "OLD")), once);
});

test("applyPushContract swaps a read-only prompt to the GitHub-access-only form (idempotent, round-trips)", () => {
  const base = "# P\n\nbody\n";
  const withBlock = withPushContract(base);
  const readOnly = withPushContract(base, true);
  assertEquals(withoutPushContract(withBlock), base);
  assertEquals(withoutPushContract(readOnly), base);
  assertEquals(applyPushContract("adversarial-review.md", withBlock), readOnly);
  assertEquals(applyPushContract("adversarial-review.md", readOnly), readOnly);
  assertEquals(applyPushContract("adversarial-review.md", base), readOnly);
  assertEquals(applyPushContract("feature.md", readOnly), withBlock);
  assertEquals(applyPushContract("retro.md", base), withBlock);
  assert(readOnly.includes("brokered `gh`") && !readOnly.includes("pushes your branch after the round"));
});

// Issue #1347: every agent prompt forbids internal infrastructure details in public artefacts, from
// ONE canonical block (app/publicArtefactHygiene.ts), exactly once, and no hand-written copy remains.
test("every resources/prompts/*.md carries the canonical public-artefact-hygiene block exactly once", () => {
  for (const name of readdirSync(PROMPTS_DIR).filter((f) => f.endsWith(".md"))) {
    const md = readFileSync(`${PROMPTS_DIR}/${name}`, "utf8");
    assertEquals(md.split(PUBLIC_HYGIENE_BEGIN).length - 1, 1, name);
    assert(md.includes(publicArtefactHygieneBlock()), name);
    assertEquals(md.split("## Keep internal infrastructure out of public artefacts").length - 1, 1, `${name}: no hand-written copy`);
  }
});

test("withPublicArtefactHygiene appends once, then replaces in place (idempotent)", () => {
  const once = withPublicArtefactHygiene("# P\n\nbody\n");
  assert(once.endsWith(`${publicArtefactHygieneBlock()}\n`));
  assertEquals(withPublicArtefactHygiene(once), once);
  const stale = once.replace("Use `example.com`", "OLD");
  assertEquals(withPublicArtefactHygiene(stale), once);
});

// Issue #1424: every PR-workspace round carries the fail-fast no-workspace contract exactly once; no
// other prompt does (a pre-PR implementation round has no PR head to require).
test("PR-workspace prompts carry the no-workspace fail-fast contract; others do not", () => {
  for (const name of readdirSync(PROMPTS_DIR).filter((f) => f.endsWith(".md"))) {
    const md = readFileSync(`${PROMPTS_DIR}/${name}`, "utf8");
    const want = PR_WORKSPACE_PROMPTS.includes(name) ? 1 : 0;
    assertEquals(md.split(WORKSPACE_CONTRACT_BEGIN).length - 1, want, name);
    if (want) assert(md.includes(workspaceContractBlock()), name);
    if (want) assert(!md.includes("check out the PR head branch yourself"), `${name} must not tell the agent to self-provision`);
  }
  const once = applyWorkspaceContract("fix-ci.md", "# P\n\nbody\n\n## Job input\n\nx\n");
  assertEquals(applyWorkspaceContract("fix-ci.md", once), once);
  assertEquals(applyWorkspaceContract("feature.md", once), "# P\n\nbody\n\n## Job input\n\nx\n");
});
