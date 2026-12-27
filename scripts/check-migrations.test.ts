// Red/green coverage for the migration immutability gate (scripts/check-migrations.ts, issue #357).
//
// The runtime keys the migration ledger by FILENAME, so once a migration merges it must never be
// renamed (re-runs against a migrated DB and aborts boot), deleted (desyncs ledger from schema), or
// edited (silently no-ops on migrated installs). The gate diffs db/migrations against the merge-base
// with origin/main; here we drive its diff classifier directly with representative
// `git diff --find-renames --name-status` output so each violation shape is pinned.
import test from "node:test";
import { collisionErrorsFromFiles, immutabilityErrorsFromDiff, missingBaselineHint, skipImmutability } from "./check-migrations.ts";
import { assert, assertEquals } from "#test-assert";

test("a rename of a merged migration is a violation", () => {
  const errors = immutabilityErrorsFromDiff(
    "R100\tdb/migrations/043_user_tasks_subject_title.sql\tdb/migrations/046_user_tasks_subject_title.sql",
  );
  assertEquals(errors.length, 1);
  assert(/RENAMED/.test(errors[0]));
  assert(/043_user_tasks_subject_title.sql -> 046_user_tasks_subject_title.sql/.test(errors[0]));
});

test("a delete of a merged migration is a violation", () => {
  const errors = immutabilityErrorsFromDiff("D\tdb/migrations/046_user_tasks_subject_title.sql");
  assertEquals(errors.length, 1);
  assert(/DELETED/.test(errors[0]));
});

test("an edit of a merged migration is a violation", () => {
  const errors = immutabilityErrorsFromDiff("M\tdb/migrations/046_user_tasks_subject_title.sql");
  assertEquals(errors.length, 1);
  assert(/EDITED/.test(errors[0]));
});

test("adding a new migration is allowed", () => {
  assertEquals(
    immutabilityErrorsFromDiff("A\tdb/migrations/061_brand_new.sql"),
    [],
    "an addition is not a violation",
  );
});

test("a clean diff (no migration changes) yields no violations", () => {
  assertEquals(immutabilityErrorsFromDiff(""), []);
});

test("mixed changes report every violation but ignore the addition", () => {
  const errors = immutabilityErrorsFromDiff(
    [
      "A\tdb/migrations/061_new.sql",
      "M\tdb/migrations/010_old.sql",
      "D\tdb/migrations/011_gone.sql",
      "R096\tdb/migrations/012_a.sql\tdb/migrations/013_a.sql",
    ].join("\n"),
  );
  assertEquals(errors.length, 3, "the three mutations are flagged, the addition is not");
  assert(errors.some((e) => /EDITED/.test(e)));
  assert(errors.some((e) => /DELETED/.test(e)));
  assert(errors.some((e) => /RENAMED/.test(e)));
});

// Merge-skew regression coverage (issue #366).
//
// The failure class this pins: two PRs each pass `check:migrations` on their OWN head, but their
// COMBINATION on `main` after both squash-merge violates the prefix-collision invariant — because
// neither branch's green CI ever saw the other's file. The 052 collision (#351 + #355, hotfixed in
// #359) was exactly this. Driving the pure collision detector with each branch's tree AND their union
// demonstrates that only the post-merge state trips the gate, which is why the gate must re-run on
// the prospective merged commit (merge_group) / on push to `main`, not just PR heads.
test("merge skew: two individually-clean branches whose union collides IS caught", () => {
  const mainTree = ["050_capability_gates.sql", "051_merges_per_day.sql"];
  // Each branch independently picks the same "next free" prefix (060) without seeing its sibling.
  const branchA = [...mainTree, "060_plan_conformance.sql"];
  const branchB = [...mainTree, "060_worker_durable_resume.sql"];

  // On its own head, each branch is clean — this is why both PRs go green in isolation.
  assertEquals(collisionErrorsFromFiles(branchA), [], "branch A alone has no colliding prefix");
  assertEquals(collisionErrorsFromFiles(branchB), [], "branch B alone has no colliding prefix");

  // The post-merge tree on `main` (git merges both files cleanly — the names don't textually
  // conflict) now shares slot 060. The gate, re-run on that merged state, catches it.
  const mergedOnMain = [...new Set([...branchA, ...branchB])].sort();
  const errors = collisionErrorsFromFiles(mergedOnMain);
  assertEquals(errors.length, 1, "the merged tree has exactly one colliding prefix");
  assert(/prefix 060/.test(errors[0]));
  assert(/060_plan_conformance.sql/.test(errors[0]));
  assert(/060_worker_durable_resume.sql/.test(errors[0]));
});

test("collision detector flags a non-NNN shape and grandfathers historical dupes", () => {
  assert(collisionErrorsFromFiles(["nope.sql"]).some((e) => /required NNN_name.sql shape/.test(e)));
  // Grandfathered historical collisions (already applied forward-only) must stay exempt.
  assertEquals(
    collisionErrorsFromFiles(["052_plan_conformance.sql", "052_worker_durable_resume.sql"]),
    [],
    "grandfathered prefix 052 is not a new violation",
  );
  // 075 (#458 vs #460/#463) is a merged, immutable, disjoint-object collision grandfathered in #470.
  assertEquals(
    collisionErrorsFromFiles([
      "075_delivery_graph_proposals.sql",
      "075_feature_read_model_attention_from_user_tasks.sql",
    ]),
    [],
    "grandfathered prefix 075 is not a new violation",
  );
});

// The grandfather is keyed by the EXACT historical FILENAME set, not just the prefix (Copilot review,
// #472): pardoning a prefix wholesale would let any future `075_*.sql` slip in unnoticed, defeating the
// gate for that slot forever. A THIRD file taking a grandfathered prefix is a genuinely NEW collision
// and must still fail — only the specific already-merged files are exempt.
test("a NEW file joining a grandfathered prefix is still caught (exact-filename exemption)", () => {
  // The two real, pardoned 075 files alone: exempt.
  assertEquals(
    collisionErrorsFromFiles(["075_delivery_graph_proposals.sql", "075_feature_read_model_attention_from_user_tasks.sql"]),
    [],
    "the exact historical 075 pair stays exempt",
  );
  // A third file at the same grandfathered prefix is NEW → must fail, naming the offender only.
  const errors = collisionErrorsFromFiles([
    "075_delivery_graph_proposals.sql",
    "075_feature_read_model_attention_from_user_tasks.sql",
    "075_someone_elses_next_free_prefix.sql",
  ]);
  assertEquals(errors.length, 1, "a new file on a grandfathered prefix is one violation");
  assert(/prefix 075/.test(errors[0]));
  assert(/075_someone_elses_next_free_prefix.sql is NEW/.test(errors[0]), "the NEW file is named as the offender");
});

// Missing-baseline exit behaviour (issue #1949): a skipped immutability check is a silent hole in CI,
// so it fails there; locally it only warns.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const script = fileURLToPath(new URL("./check-migrations.ts", import.meta.url));
  const run = (ci: boolean) => {
    const env: NodeJS.ProcessEnv = { ...process.env, MIGRATION_BASELINE_REF: "refs/heads/nano-no-such-baseline-ref" };
    delete env.CI;
    if (ci) env.CI = "true";
    return spawnSync(process.execPath, ["--experimental-strip-types", script], { env, encoding: "utf8" });
  };

  test("a missing migration baseline fails the gate in CI", () => {
    const r = run(true);
    assertEquals(r.status, 1, r.stderr);
    assert(/MIGRATION_BASELINE_REF=.* does not resolve/.test(r.stderr), r.stderr);
    assert(/immutability check cannot run/.test(r.stderr), r.stderr);
  });

  test("a missing migration baseline only warns locally", () => {
    const r = run(false);
    assertEquals(r.status, 0, r.stderr);
    assert(/WARN — MIGRATION_BASELINE_REF=/.test(r.stderr), r.stderr);
  });
}

test("missing-baseline hint: an invalid override says unset it, not fetch", () => {
  const h = missingBaselineHint("bogus");
  assert(/does not resolve/.test(h) && /unset it/.test(h), h);
  assert(!/fetch/.test(h), "fetching cannot fix an invalid override");
});

test("missing-baseline hint: without an override it fetches origin/main explicitly", () => {
  const h = missingBaselineHint(undefined);
  assert(/refs\/heads\/main:refs\/remotes\/origin\/main/.test(h), h);
  assert(!/MIGRATION_BASELINE_REF/.test(h), h);
});

// Every skip path (missing baseline AND a resolvable baseline git cannot diff) shares one policy.
test("a failed baseline diff fails in CI and only warns locally", () => {
  const ci: string[] = [];
  skipImmutability(ci, "could not diff migrations against deadbeef", true);
  assertEquals(ci.length, 1);
  assert(/could not diff .* cannot run/.test(ci[0]), ci[0]);
  const local: string[] = [];
  const warn = console.warn;
  let warned = "";
  console.warn = (m: string) => { warned = m; };
  try { skipImmutability(local, "could not diff migrations against deadbeef", false); } finally { console.warn = warn; }
  assertEquals(local, []);
  assert(/WARN — could not diff/.test(warned), warned);
});
