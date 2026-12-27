// Tests for app/prProjection.ts — split out of app/service.test.ts (issue #1473).

import { memDataFor } from "../test/worldDb.ts";
import { DurableResumeRegistry } from "./durableResume.ts";
import { trackingTargetFor } from "./instanceTracking.ts";
import { isPrSettled, worldRestoreSha } from "./prProjection.ts";
import { WorldStore } from "./world/index.ts";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { test } from "node:test";


test("isPrSettled reads the derived tracking view — an out-of-band-abandoned PR (base row still converging) is settled", async () => {
  // The base `pull_requests` row still reads `converging`, but the ADR-0065 derived tracking VIEW
  // folds the reconciler's out-of-band terminal edge into `derived_status: "abandoned"`. Terminal-edge
  // classification must read `derived_status`, not the stale base `status`, or a crash-window RESUME
  // of the delivery-connector enrollment action re-runs `submitPr` against a PR that has actually
  // already settled (and the ledger detail falsely claims it enrolled).
  const PR_KEY = "owner/repo#7";
  const view = trackingTargetFor("pull_requests").view;
  const base = { pr_key: PR_KEY, status: "converging" };
  function make(derived: string) {
    return {
      table(name: string) {
        if (name === "pull_requests") return { get: async (k: string) => (k === PR_KEY ? { ...base } : null) };
        if (name === view) return { get: async (k: string) => (k === PR_KEY ? { ...base, derived_status: derived } : null) };
        throw new Error(`unexpected table ${name}`);
      },
    } as any as DataLayer;
  }
  assertEquals(await isPrSettled(make("abandoned"), PR_KEY), true, "out-of-band-abandoned PR is settled via derived_status");
  assertEquals(await isPrSettled(make("converging"), PR_KEY), false, "a genuinely live PR is not settled");
  const empty = { table: () => ({ get: async () => null }) } as any as DataLayer;
  assertEquals(await isPrSettled(empty, PR_KEY), false, "an absent PR row is not settled");
});

// `submitPr`/`startMerge` thread into `repoEnvelopeVars` — hands the harness the last push-checkpoint
// ONLY when the enrolled fleet advertises `durable-resume`. With no participant it degrades to null,
// so the round redrives from scratch (exactly as today). Proven against a REAL in-memory SQLite db
// with the world (049) + enrolment (052) schemas applied.
test("worldRestoreSha is gated on the durable-resume enrolment: participant → SHA, none → null", async () => {
  const { data } = memDataFor(["049_world_checkpoint.sql", "052_worker_durable_resume.sql", "115_world_checkpoint_process_key.sql"]);
  const PR = "owner/repo#7";
  const sha = "77ee0993cc6ad4493da0f7551212ef16722135db";
  await new WorldStore(data).recordCheckpoint({ prKey: PR, roundNo: 1, commitSha: sha });

  // No participant enrolled yet — graceful degradation: no resume marker even though a checkpoint exists.
  assertEquals(await worldRestoreSha(data, PR), null, "no participant → redrive from scratch");

  // A non-participant enrolment still does not open the gate (a fleet of only non-participants).
  await new DurableResumeRegistry(data).recordEnrolment("legacy-1", false);
  assertEquals(await worldRestoreSha(data, PR), null, "only non-participants → still scratch");

  // One participant makes the mixed fleet resume-capable: the checkpoint SHA is now emitted.
  await new DurableResumeRegistry(data).recordEnrolment("modern-1", true);
  assertEquals(await worldRestoreSha(data, PR), sha, "a participant → resume at the checkpoint SHA");
});

test("worldRestoreSha is null when a participant is enrolled but the PR has no checkpoint yet", async () => {
  const { data } = memDataFor(["049_world_checkpoint.sql", "052_worker_durable_resume.sql", "115_world_checkpoint_process_key.sql"]);
  await new DurableResumeRegistry(data).recordEnrolment("modern-1", true);
  assertEquals(await worldRestoreSha(data, "owner/repo#8"), null, "nothing to reconstruct on a first activation");
});
