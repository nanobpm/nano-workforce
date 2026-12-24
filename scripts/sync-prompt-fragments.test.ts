// Drift guard for the shared friction-notes paragraph (issue #1101): every agent prompt carries the
// ONE canonical block from app/frictionNotes.ts, exactly once. Run `npm run sync:prompt-fragments`.
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { FRICTION_NOTES_BEGIN, frictionNotesBlock, withFrictionNotes } from "../app/frictionNotes.ts";
import { PUBLIC_HYGIENE_BEGIN, publicArtefactHygieneBlock, withPublicArtefactHygiene } from "../app/publicArtefactHygiene.ts";
import { applyPushContract, CODE_CHANGING_PROMPTS, PUSH_CONTRACT_BEGIN, pushContractBlock, withPushContract, withoutPushContract } from "../app/pushContract.ts";
import { applyFragment, beginMarker, COMMENT_ATTRIBUTION, carriesFragment, fragmentBlock, PROMPT_FRAGMENTS, RESULT_MECHANISM } from "../app/promptFragments.ts";
import { applyWorkspaceContract, PR_WORKSPACE_PROMPTS, RUN_WORKSPACE_PROMPTS, WORKSPACE_CONTRACT_BEGIN, workspaceContractBlock } from "../app/workspaceContract.ts";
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
    const want = PR_WORKSPACE_PROMPTS.includes(name) || RUN_WORKSPACE_PROMPTS.includes(name) ? 1 : 0;
    assertEquals(md.split(WORKSPACE_CONTRACT_BEGIN).length - 1, want, name);
    if (want) assert(md.includes(workspaceContractBlock(name)), name);
    // Issue #1950: the host-mode confinement lives only in the contract, never as a hand copy.
    assert(!md.includes("## Workspace (host mode)"), `${name}: no hand-written host-mode section`);
    if (want) assert(!md.includes("check out the PR head branch yourself"), `${name} must not tell the agent to self-provision`);
  }
  const once = applyWorkspaceContract("fix-ci.md", "# P\n\nbody\n\n## Job input\n\nx\n");
  assertEquals(applyWorkspaceContract("fix-ci.md", once), once);
  assertEquals(applyWorkspaceContract("plan.md", once), "# P\n\nbody\n\n## Job input\n\nx\n");
  // The implementation round gets the confinement-only form (no PR head to require).
  const run = applyWorkspaceContract("feature.md", once);
  assert(run.includes(workspaceContractBlock("feature.md")) && !run.includes("exit\n  with a non-zero status"));
});

// Issue #1950: the result mechanism, comment attribution, follow-up provenance and closing-keyword rules
// each have ONE source (app/promptFragments.ts), materialised into exactly the prompts that need them.
test("every shared prompt fragment appears exactly once in each prompt that needs it, and nowhere else", () => {
  const names = readdirSync(PROMPTS_DIR).filter((f) => f.endsWith(".md"));
  for (const f of PROMPT_FRAGMENTS) {
    if (f.prompts !== "all") for (const n of f.prompts) assert(names.includes(n), `${f.id}: listed prompt ${n} exists`);
    for (const name of names) {
      const md = readFileSync(`${PROMPTS_DIR}/${name}`, "utf8");
      const want = carriesFragment(f, name) ? 1 : 0;
      assertEquals(md.split(beginMarker(f.id)).length - 1, want, `${f.id} in ${name}`);
      if (want) assert(md.includes(fragmentBlock(f)), `${f.id} in ${name} is current`);
    }
  }
});

test("no prompt keeps a hand-written copy of a shared block", () => {
  for (const name of readdirSync(PROMPTS_DIR).filter((f) => f.endsWith(".md"))) {
    const md = readFileSync(`${PROMPTS_DIR}/${name}`, "utf8");
    for (const heading of ["### How to return it (the wire mechanism)", "## Follow-up provenance (issue #1259)"]) {
      assertEquals(md.includes(heading), false, `${name}: hand copy of "${heading}"`);
    }
    const attribution = md.split("## Attribute every GitHub comment you post").length - 1;
    assertEquals(attribution, carriesFragment(COMMENT_ATTRIBUTION, name) ? 1 : 0, `${name}: attribution stated once`);
    assertEquals(md.split("::nano:result::").length - 1, 1, `${name}: the stdout fallback is stated once`);
  }
});

test("applyFragment appends once, refreshes in place, and strips from a prompt that does not carry it", () => {
  const once = applyFragment(RESULT_MECHANISM, "x.md", "# P\n\nbody\n");
  assert(once.endsWith(`${fragmentBlock(RESULT_MECHANISM)}\n`));
  assertEquals(applyFragment(RESULT_MECHANISM, "x.md", once), once);
  assertEquals(applyFragment(RESULT_MECHANISM, "x.md", once.replace("quoted heredoc", "OLD")), once);
  const scoped = { ...RESULT_MECHANISM, prompts: ["y.md"] };
  assertEquals(applyFragment(scoped, "x.md", once), "# P\n\nbody\n");
});

test("shared fragments are result-schema neutral: no fragment names a concrete JSON result key", () => {
  // A fragment ships into prompts with different result contracts (e.g. adversarial-review forbids
  // `summary`), so any concrete key in a shared example contradicts some prompt's contract.
  for (const f of PROMPT_FRAGMENTS) {
    assert(!/\{\s*"[A-Za-z_][\w.]*"\s*:/.test(f.body), `${f.id} names a concrete JSON result key`);
  }
});

test("the shared result block never asks for a flat object (nested plan tasks / feature delta must keep their types)", () => {
  const block = fragmentBlock(RESULT_MECHANISM);
  assert(!/\bflat\b/i.test(block), "result block must not demand a flat object");
  assert(/never stringify/.test(block), "result block must tell agents to keep nested field types");
});
