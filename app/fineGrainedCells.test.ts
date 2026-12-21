// Structural guard for the ADR 0006 S4 fine-grained cells (#591).
//
// S4 introduces ONE shared, composable representation of the atomic delivery cell — implement →
// converge → merge — as standalone `callActivity`-composable processes under
// `resources/processes/`, so feature/epic (and later the S6 compiler) compose a wave from ONE token
// per cell instead of copy-pasting the inlined subProcess three ways (#464 "the duplication today").
//
// These are STRUCTURAL invariants (the cells exist, keep their engine-native task types, and wire
// escalation through the shared `human-escalation` cell) plus the live composition seam:
// `feature.bpmn` composes its converge step via a `callActivity` to the `converge-cell` (with an
// explicit `zeebe:ioMapping` carrying `ConvergeFeatureIn`), so the inlined `pr.converge-feature`
// serviceTask no longer sits on the feature path. Native callActivity execution is provided by
// urban-testkit 1.0.0 (#631) — the earlier "engine pass-through" was the testkit's callActivity
// rewrite, removed in 1.0.0. This guard pins the decomposition so the shared cells can't silently
// drift back into per-caller copies.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { readFileSync } from "node:fs";

function model(name: string): string {
  return readFileSync(`resources/processes/${name}.bpmn`, "utf8");
}
function flat(name: string): string {
  return model(name).replace(/\s+/g, " ");
}

test("the five S4 shared cells exist as standalone executable processes", () => {
  const expected: Record<string, string> = {
    "implement-cell": "implement-cell",
    "converge-cell": "converge-cell",
    "merge-cell": "merge-cell",
    "wait-gate": "wait-gate",
    "human-escalation": "human-escalation",
  };
  for (const [file, id] of Object.entries(expected)) {
    const xml = flat(file);
    assert(
      new RegExp(`<bpmn:process\\b[^>]*\\bid="${id}"[^>]*\\bisExecutable="true"`).test(xml),
      `${file}.bpmn must declare an executable process id="${id}"`,
    );
  }
});

test("implement-cell runs the senior:feature loop and delegates escalation to the human-escalation cell", () => {
  const xml = flat("implement-cell");
  assert(/<zeebe:taskDefinition\b[^>]*\btype="senior:feature"/.test(xml), "implement-cell keeps the senior:feature agent task");
  assert(
    /<zeebe:calledElement\b[^>]*\bprocessId="human-escalation"/.test(xml),
    "implement-cell escalates through the shared human-escalation cell via callActivity",
  );
  // The answer loop re-enters the implement task — the atomic cell owns its own escalation retry.
  assert(/targetRef="implement-task"/.test(xml), "implement-cell loops the answer back into implement-task");
});

test("implement-cell reconciles from GitHub before escalating (issue #801)", () => {
  const xml = flat("implement-cell");
  // The escalate arm passes through the reconcile step BEFORE the human escalation recorder, so a
  // machine-recoverable result (an open PR on the cell's branch) adopts-and-converges instead of
  // dead-ending at a person.
  assert(
    /<zeebe:taskDefinition\b[^>]*\btype="pr.reconcile-implement"/.test(xml),
    "implement-cell must reconcile via pr.reconcile-implement on the escalate arm",
  );
  assert(
    /<bpmn:exclusiveGateway\b[^>]*\bid="ic_reconcile_gw"/.test(xml),
    "implement-cell must gate the reconcile outcome (adopt vs escalate) on ic_reconcile_gw",
  );
  assert(
    /<bpmn:sequenceFlow\b[^>]*\bid="ic_reconciled"[^>]*\btargetRef="ic_end"/.test(xml),
    "a reconciled (adopted) PR routes straight to the cell's done end — no human escalation",
  );
  assert(
    /<bpmn:sequenceFlow\b[^>]*\bid="ic_toRecordEscalation"[^>]*\btargetRef="record-escalation"/.test(xml),
    "an unreconciled result still escalates through record-escalation",
  );
});

test("converge-cell and merge-cell keep their engine-native handoff task types", () => {
  assert(/<zeebe:taskDefinition\b[^>]*\btype="pr.converge-feature"/.test(flat("converge-cell")), "converge-cell hands off via pr.converge-feature");
  assert(/<zeebe:taskDefinition\b[^>]*\btype="senior:trial-merge"/.test(flat("merge-cell")), "merge-cell runs the senior:trial-merge agent");
  assert(/<zeebe:taskDefinition\b[^>]*\btype="pr.record-trial-merge"/.test(flat("merge-cell")), "merge-cell records the trial-merge result");
});

test("wait-gate is a readiness-probe cell; human-escalation parks on the shared feature-escalation form", () => {
  assert(/<zeebe:taskDefinition\b[^>]*\btype="pr.readiness-probe"/.test(flat("wait-gate")), "wait-gate probes readiness");
  const he = flat("human-escalation");
  assert(/<bpmn:userTask\b[^>]*\bid="escalation"/.test(he), "human-escalation parks on a userTask");
  assert(/<zeebe:formDefinition\b[^>]*\bformId="feature-escalation"/.test(he), "human-escalation renders the feature-escalation form");
});

test("feature.bpmn composes its converge step via callActivity to converge-cell — no inlined converge serviceTask", () => {
  // The live converge seam composes the shared `converge-cell` via a `callActivity` with an explicit
  // `zeebe:ioMapping` (mapping `ConvergeFeatureIn`'s fields into the child's process scope), rather
  // than an inlined `pr.converge-feature` serviceTask. Native callActivity execution is provided by
  // urban-testkit 1.0.0 (#631): the child process really instantiates, the `pr.converge-feature`
  // worker runs, and the feature run reaches `converging` / enrolls its PR (proven by
  // `e2e/feature-run.e2e.ts` "raise + converge"). The earlier "engine pass-through" was the testkit's
  // callActivity rewrite, removed in 1.0.0 — not an engine limitation.
  const xml = flat("feature");
  assert(
    /<bpmn:callActivity\b[^>]*\bid="converge"[\s\S]*?<zeebe:calledElement\b[^>]*\bprocessId="converge-cell"/.test(xml),
    "feature.bpmn must compose converge as a callActivity to converge-cell",
  );
  assert(
    !/<bpmn:serviceTask\b[^>]*\bid="converge"/.test(xml),
    "feature.bpmn must not keep an inlined converge serviceTask once the cell is composed",
  );
  // Pin the explicit `zeebe:ioMapping` itself: without it (or any of its inputs) the child cell
  // receives no mapped scope and the engine-wasm `propagateAll*` incompatibility this seam avoids
  // would silently return. Assert against the converge callActivity block alone so an ioMapping on
  // any other element can't satisfy the guard.
  const convergeBlock =
    xml.match(/<bpmn:callActivity\b[^>]*\bid="converge"[\s\S]*?<\/bpmn:callActivity>/)?.[0] ?? "";
  assert(
    /<zeebe:ioMapping>[\s\S]*?<\/zeebe:ioMapping>/.test(convergeBlock),
    "the converge callActivity must carry an explicit zeebe:ioMapping",
  );
  for (const field of ["featureKey", "prKey", "autoMerge", "humanApproval"]) {
    assert(
      new RegExp(`<zeebe:input\\b[^>]*\\btarget="${field}"`).test(convergeBlock),
      `the converge callActivity ioMapping must map ConvergeFeatureIn.${field} into the child scope`,
    );
  }
});

test("feature.bpmn composes its implement step via callActivity to implement-cell — no inlined implement serviceTask", () => {
  // The implement seam (deferred out of #632, tracked in #646) composes the shared `implement-cell`
  // via a `callActivity` with an explicit `zeebe:ioMapping`, rather than an inlined `senior:feature`
  // serviceTask plus a per-caller escalation loop. The atomic cell owns its own escalation retry
  // (through the shared `human-escalation` cell), so the parent no longer carries the
  // `record-feature-escalation` / `feature-escalation` / answer-loop gateways.
  const xml = flat("feature");
  assert(
    /<bpmn:callActivity\b[^>]*\bid="implement"[\s\S]*?<zeebe:calledElement\b[^>]*\bprocessId="implement-cell"/.test(xml),
    "feature.bpmn must compose implement as a callActivity to implement-cell",
  );
  assert(
    !/<bpmn:serviceTask\b[^>]*\bid="implement-task"/.test(xml),
    "feature.bpmn must not keep an inlined implement-task serviceTask once the cell is composed",
  );
  // The inlined escalation loop is relocated into the atomic cell — the parent path must not keep it.
  assert(
    !/<bpmn:serviceTask\b[^>]*\bid="record-feature-escalation"/.test(xml),
    "feature.bpmn must not keep the inlined record-feature-escalation serviceTask once the cell owns escalation",
  );
  assert(
    !/<bpmn:userTask\b[^>]*\bid="feature-escalation"/.test(xml),
    "feature.bpmn must not keep the inlined feature-escalation userTask once the cell owns escalation",
  );
  // Pin the explicit `zeebe:ioMapping` on the implement callActivity block alone (no `propagateAll*`).
  const implementBlock =
    xml.match(/<bpmn:callActivity\b[^>]*\bid="implement"[\s\S]*?<\/bpmn:callActivity>/)?.[0] ?? "";
  assert(
    /<zeebe:ioMapping>[\s\S]*?<\/zeebe:ioMapping>/.test(implementBlock),
    "the implement callActivity must carry an explicit zeebe:ioMapping",
  );
  assert(
    /<zeebe:input\b[^>]*\btarget="task"/.test(implementBlock),
    "the implement callActivity ioMapping must map the task slice into the child scope",
  );
  for (const field of ["status", "summary", "pr"]) {
    assert(
      new RegExp(`<zeebe:output\\b[^>]*\\btarget="${field}"`).test(implementBlock),
      `the implement callActivity ioMapping must map the child result field ${field} back into the parent scope`,
    );
  }
});

test("plan-fanout.bpmn composes its per-wave implement step via a callActivity to implement-cell", () => {
  // Per ADR 0006 §2 the composition "replaces the inlined segments, not the surrounding orchestration":
  // the multi-instance `implement` subProcess (one token per wave task) keeps its fan-out-specific
  // capability barrier (`caps-prepare` / `wait-caps`) as surrounding orchestration, and its inlined
  // implement/escalation SEGMENT (the per-wave `senior:feature` serviceTask, the `w_gw` "clean
  // terminal?" gateway, and the `record-wave-escalation` recorder) collapses into a `callActivity` to
  // the shared `implement-cell` — the atomic cell now owns the agent loop and its escalation through the
  // shared `human-escalation` cell ("a wave IS a callActivity", #464/#646). The MI stays on the
  // subProcess (one token per wave); the cell is invoked once per token.
  const xml = flat("plan-fanout");
  // The MI element is the `implement` subProcess (one token per wave), preserved as the caps-barrier
  // host; assert its multi-instance loop over `waveTasks`.
  const implementSub =
    xml.match(/<bpmn:subProcess\b[^>]*\bid="implement"[\s\S]*?<\/bpmn:subProcess>/)?.[0] ?? "";
  assert(implementSub.length > 0, "plan-fanout.bpmn must keep the per-wave implement subProcess (the caps-barrier host)");
  assert(
    /<bpmn:multiInstanceLoopCharacteristics>[\s\S]*?inputCollection="=waveTasks"/.test(implementSub),
    "the implement subProcess must be multi-instance — one token per wave task",
  );
  // The caps barrier stays in the wave (fan-out-specific, not part of the atomic cell).
  assert(
    /<zeebe:taskDefinition\b[^>]*\btype="pr.caps-prepare"/.test(implementSub),
    "the capability barrier (caps-prepare) stays in the wave as surrounding orchestration",
  );
  // The implement/escalation segment is replaced by a callActivity to the shared implement-cell.
  const cellCall =
    implementSub.match(/<bpmn:callActivity\b[^>]*\bid="implement-cell-call"[\s\S]*?<\/bpmn:callActivity>/)?.[0] ?? "";
  assert(
    /<zeebe:calledElement\b[^>]*\bprocessId="implement-cell"/.test(cellCall),
    "plan-fanout.bpmn must compose the per-wave implement as a callActivity to implement-cell",
  );
  assert(
    /<zeebe:ioMapping>[\s\S]*?<\/zeebe:ioMapping>/.test(cellCall),
    "the implement-cell callActivity must carry an explicit zeebe:ioMapping (no propagateAll*)",
  );
  assert(
    /<zeebe:input\b[^>]*\btarget="task"/.test(cellCall) && /<zeebe:input\b[^>]*\btarget="subjectKey"/.test(cellCall),
    "the implement-cell callActivity must map the wave task and the plan subject key into the child scope",
  );
  // The inlined per-wave agent loop + escalation recorder no longer sit on the fan-out path.
  assert(
    !/<bpmn:serviceTask\b[^>]*\bid="implement-task"/.test(implementSub),
    "plan-fanout.bpmn must not keep an inlined implement-task serviceTask once the cell is composed",
  );
  assert(
    !/type="pr.record-wave-escalation"/.test(xml),
    "plan-fanout.bpmn must not keep the inlined record-wave-escalation recorder (folded into the cell's recorder)",
  );
});

test("plan-fanout.bpmn converges each opened slice PR inside the epic via a callActivity to converge-cell (issue #1007)", () => {
  // Without this composition an epic parked at `wait-wave-merged` forever: nothing converged the slice
  // PRs (no review/fix loop, no auto-merge) unless an operator ran `nwf converge` per PR by hand.
  //
  // F3 (#1007 review): the converge-cell call is NOT in the per-slice multi-instance wave body — it is a
  // wave-scoped step AFTER `record-wave`, so every slice's `pr_key` and the wave's trial-merge decision
  // are settled before ANY slice's convergence loop can auto-merge (a fast slice can no longer merge
  // ahead of its siblings' recorded associations / the trial-merge gate).
  const xml = flat("plan-fanout");
  const implementSub =
    xml.match(/<bpmn:subProcess\b[^>]*\bid="implement"[\s\S]*?<\/bpmn:subProcess>/)?.[0] ?? "";
  // The per-slice wave body must NOT converge inline (that was the F3 gap).
  assert(
    !/<bpmn:callActivity\b[^>]*\bid="converge-cell-call"/.test(implementSub),
    "the per-slice wave body must NOT hold converge-cell-call — convergence is a wave-scoped step after record-wave (F3)",
  );
  // The wave-scoped converge-cell-call is a multi-instance over record-wave's `openedPrs`, mapping each
  // slice's taskId + prKey into the child scope. Merge policy is NARROW-ONLY mapped (round 3): the
  // trial-merge Abandon arm maps `autoMerge=false` (the operator's merge opt-out for the wave); every
  // other arm leaves the epic's durable `plans.auto_merge` governing (F1) — an input `true` can never
  // widen an opted-out epic (converge-slice ANDs the two).
  const convergeCall =
    xml.match(/<bpmn:callActivity\b[^>]*\bid="converge-cell-call"[\s\S]*?<\/bpmn:callActivity>/)?.[0] ?? "";
  assert(convergeCall.length > 0, "the wave body must hold a converge-cell-call callActivity");
  assert(
    /<zeebe:calledElement\b[^>]*\bprocessId="converge-cell"/.test(convergeCall),
    "converge-cell-call must call the shared converge-cell",
  );
  assert(
    /<zeebe:loopCharacteristics\b[^>]*\binputCollection="=openedPrs"[^>]*\binputElement="pr"/.test(convergeCall),
    "converge-cell-call is a multi-instance over record-wave's openedPrs",
  );
  for (const [source, target] of [["planKey", "planKey"], ["pr.taskId", "taskId"], ["pr.prKey", "prKey"]] as const) {
    assert(
      new RegExp(`<zeebe:input\\b[^>]*\\bsource="=${source.replace(".", "\\.")}"[^>]*\\btarget="${target}"`).test(convergeCall),
      `converge-cell-call must map ${source} into the child scope as ${target}`,
    );
  }
  // Round 3 (#1007 review): the ONLY autoMerge mapping is the narrow-only abandon signal — never a
  // bare `=autoMerge` variable forward (an agent-clobbered variable must not reach the policy). The
  // quote entity is serializer-dependent (`&quot;` vs `&#34;`), so match either.
  assert(
    /<zeebe:input\b[^>]*\bsource="=not \(trialAction = (&quot;|&#34;)abandon\1\)"[^>]*\btarget="autoMerge"/.test(convergeCall),
    "converge-cell-call maps the narrow-only abandon signal to autoMerge (round 3)",
  );
  assert(
    !/<zeebe:input\b[^>]*\bsource="=autoMerge"/.test(convergeCall),
    "the raw autoMerge variable is never forwarded — the durable plans row governs (F1)",
  );
  // It runs only when record-wave emitted opened PRs, and only after the trial-merge gate.
  const toConverge =
    xml.match(/<bpmn:sequenceFlow\b[^>]*\bid="f_toConvergeWave"[\s\S]*?<\/bpmn:sequenceFlow>/)?.[0] ?? "";
  assert(/sourceRef="gw-converge-wave"/.test(toConverge) && /targetRef="converge-cell-call"/.test(toConverge), "the converge gateway feeds the converge cell");
  assert(/count\(openedPrs\) &gt; 0/.test(toConverge), "the wave converges only when record-wave emitted opened PRs");
  for (const feeder of ["f_skipTrialMerge", "f_trialProceed", "f_trialAnswerProceed"]) {
    assert(
      new RegExp(`<bpmn:sequenceFlow\\b[^>]*\\bid="${feeder}"[^>]*\\btargetRef="gw-converge-wave"`).test(xml),
      `${feeder} routes through the trial-merge gate before convergence (F3)`,
    );
  }
  // record-wave still flows into the trial-merge decision, and the converge cell joins the more-waves gate.
  assert(/<bpmn:sequenceFlow\b[^>]*\bid="f_toTrialNeeded"[^>]*\bsourceRef="record-wave"/.test(xml), "record-wave still feeds the trial-merge gate");
  assert(/<bpmn:sequenceFlow\b[^>]*\bid="f_convergedToMore"[^>]*\bsourceRef="converge-cell-call"[^>]*\btargetRef="gw-more"/.test(xml), "the converge cell joins the more-waves gate");
  // The wave gate is unchanged — it now releases because the cell merged the PRs.
  assert(/<bpmn:intermediateCatchEvent\b[^>]*\bid="wait-wave-merged"/.test(xml), "the wave gate stays as is");
});

test("converge-cell routes an epic slice to pr.converge-slice and a feature run to pr.converge-feature (issue #1007)", () => {
  const xml = flat("converge-cell");
  assert(/<bpmn:exclusiveGateway\b[^>]*\bid="cc_gw_kind"[^>]*\bdefault="cc_toConverge"/.test(xml), "feature runs take the default arm");
  const sliceFlow = xml.match(/<bpmn:sequenceFlow\b[^>]*\bid="cc_toConvergeSlice"[\s\S]*?<\/bpmn:sequenceFlow>/)?.[0] ?? "";
  assert(/targetRef="converge-slice"/.test(sliceFlow) && /planKey != null/.test(sliceFlow), "a planKey routes to the slice arm");
  assert(/<zeebe:taskDefinition\b[^>]*\btype="pr.converge-slice"/.test(xml), "the slice arm hands off via pr.converge-slice");
});

test("implement-cell sends a keyless 'opened' to reconcile rather than straight to done (issue #1007)", () => {
  const xml = flat("implement-cell");
  const done = xml.match(/<bpmn:sequenceFlow\b[^>]*\bid="ic_done"[\s\S]*?<\/bpmn:sequenceFlow>/)?.[0] ?? "";
  assert(/status = "opened" and is defined\(pr\) and pr != null/.test(done), "ic_done requires a PR key for an opened slice");
});

// PR #1844 review: an epic's own claim (`issueClaimedByUs=true`) must not leak into a slice's per-target
// gate, or a sub-issue already assigned to us reads as acquired by this run and reconcile removes it.
test("implement-cell seeds each slice claim gate un-owned (PR #1844 review)", () => {
  const xml = flat("implement-cell");
  const claim = xml.match(/<bpmn:callActivity\b[^>]*\bid="slice-claim"[\s\S]*?<\/bpmn:callActivity>/)?.[0] ?? "";
  assert(/<zeebe:input source="=false" target="issueClaimedByUs" \/>/.test(claim), "issueClaimedByUs starts false per target");
  assert(/<zeebe:input source="=false" target="claimTakeover" \/>/.test(claim), "claimTakeover starts false per target");
});

// Issue #1067: the downstream keyless-`opened` guards (wave-gate hold, record-wave marker, finalizer
// listing) were removed because implement-cell itself never completes `opened` without a `pr`. Pin
// that invariant at the source: every arc into `ic_end` must either require a PR key for `opened`,
// come from a reconcile that adopted one, or come from the abandon arm (where reconcileImplement has
// already rewritten an unreconciled keyless `opened` to `blocked`).
test("implement-cell never completes `opened` without `pr` (issue #1067)", () => {
  const xml = flat("implement-cell");
  const arcsInto = (target: string) =>
    [...xml.matchAll(new RegExp(`<bpmn:sequenceFlow\\b[^>]*\\btargetRef="${target}"[^>]*?(?:\\/>|>[\\s\\S]*?<\\/bpmn:sequenceFlow>)`, "g"))].map((m) => m[0]);
  const idsOf = (arcs: string[]) => arcs.map((f) => f.match(/\bid="([^"]+)"/)?.[1]).sort();
  // PR #1844 review: no per-slice claim release (siblings share the plan's claim) — the plan's run-ended
  // reconcile releases slice claims, so the audited arcs reach ic_end directly.
  assert(!xml.includes("slice-claim-release"), "no per-slice claim release");
  const into = arcsInto("ic_end");
  // ic_claimSkipped (issue #1795) comes from slice-claim-skip, which sets status "skipped" and pr null.
  assertEquals(idsOf(into), ["ic_abandon", "ic_claimSkipped", "ic_done", "ic_reconciled", "ic_replan"], "only the audited arcs reach the cell's end");
  const skip = xml.match(/<bpmn:intermediateThrowEvent\b[^>]*\bid="slice-claim-skip"[\s\S]*?<\/bpmn:intermediateThrowEvent>/)?.[0] ?? "";
  assert(/source="=&#34;skipped&#34;" target="status"/.test(skip) && /source="=null" target="pr"/.test(skip), "a cancelled sub-issue claim skips the slice");
  // Issue #1419: the same-wave-sibling replan arc ends the cell only with a named sibling (status "replan").
  assert(/replanAfterTask != null/.test(into.find((f) => f.includes('id="ic_replan"')) ?? ""), "ic_replan requires a sibling");
  const done = into.find((f) => f.includes('id="ic_done"')) ?? "";
  assert(/status = "opened" and is defined\(pr\) and pr != null and string length\(trim\(string\(pr\)\)\) &gt; 0/.test(done), "ic_done needs a non-blank pr for opened");
  assert(/=reconciled = true/.test(into.find((f) => f.includes('id="ic_reconciled"')) ?? ""), "ic_reconciled requires an adoption");
  // The implement task must export `pr` (task-local otherwise — nano-bpm#1717 scope parity).
  assert(/<zeebe:output source="=if \(is defined\(pr\)\) then pr else null" target="pr" \/>/.test(xml), "implement-task maps pr out");
  // Every answer resume nulls status AND pr before re-running the agent, so a stale pr can't pair with a new opened.
  const reset = xml.match(/<bpmn:serviceTask\b[^>]*\bid="record-implementing"[\s\S]*?<\/bpmn:serviceTask>/)?.[0] ?? "";
  assert(/source="=null" target="status"/.test(reset) && /source="=null" target="pr"/.test(reset), "resume resets status and pr");
});
