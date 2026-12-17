// Unit tests for the tier-3a trainer (app/decisionTrain.ts): it learns a separable decision, is
// byte-for-byte deterministic (the "no flaky tests" invariant for a shipped model artifact), and its
// evaluate() reports the coverage / covered-accuracy calibration numbers that decide tier promotion.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { evaluate, type Sample, trainDecisionModel } from "./decisionTrain.ts";
import { scoreChoices } from "./scoreChoices.ts";

// A small but linearly-separable "round status" toy set: distinct vocabulary per class.
const samples: Sample[] = [
  { text: "reviewer approved, all comments resolved, clean lgtm", label: "converged" },
  { text: "approved with no further changes, everything looks good", label: "converged" },
  { text: "lgtm approved ship it, nothing actionable remains", label: "converged" },
  { text: "all threads resolved and approved by the reviewer", label: "converged" },
  { text: "pushed a fix addressing the review comments", label: "addressed" },
  { text: "updated the code and pushed changes for the feedback", label: "addressed" },
  { text: "addressed the comment, committed and pushed the fix", label: "addressed" },
  { text: "made the requested changes and pushed a new commit", label: "addressed" },
  { text: "merge conflict and failing checks block progress", label: "blocked" },
  { text: "cannot proceed, tests failing and conflict on main", label: "blocked" },
  { text: "blocked by a failing pipeline and unresolved conflict", label: "blocked" },
  { text: "checks are red, blocked until the conflict is resolved", label: "blocked" },
];

test("trainDecisionModel learns a separable decision", () => {
  const model = trainDecisionModel(samples, { name: "round-status", epochs: 400 });
  assertEquals(model.labels, ["addressed", "blocked", "converged"]);
  const report = evaluate(model, samples);
  assert(report.accuracy >= 0.9, `training accuracy ${report.accuracy}`);
  // A held-out-style phrase using class vocabulary should land on the right class.
  const d = scoreChoices("reviewer approved and all threads resolved", model);
  assertEquals(d.top.label, "converged");
});

test("training is deterministic (identical weights across runs)", () => {
  const a = trainDecisionModel(samples, { name: "x", epochs: 120 });
  const b = trainDecisionModel(samples, { name: "x", epochs: 120 });
  assertEquals(JSON.stringify(a), JSON.stringify(b));
});

test("evaluate reports coverage and covered accuracy", () => {
  const model = trainDecisionModel(samples, { name: "x", epochs: 400 });
  const report = evaluate(model, samples);
  assert(report.coverage > 0, "some samples cleared the confidence bar");
  assert(report.coveredAccuracy >= report.accuracy - 1e-9, "covered accuracy ≥ overall (confidence helps)");
  // Confusion rows sum to the per-label sample counts.
  const converged = report.confusion.converged;
  const rowSum = Object.values(converged).reduce((s, v) => s + v, 0);
  assertEquals(rowSum, 4);
});

test("a restricted (allow) score can force a two-way choice on the trained model", () => {
  const model = trainDecisionModel(samples, { name: "x", epochs: 400 });
  const d = scoreChoices("pushed a commit that resolves the failing checks", model, {
    allow: ["addressed", "blocked"],
  });
  assertEquals(
    d.scores.map((s) => s.label).sort(),
    ["addressed", "blocked"],
  );
  assert(Math.abs(d.scores.reduce((a, s) => a + s.p, 0) - 1) < 1e-9);
});

test("trainDecisionModel rejects invalid hyperparameters instead of emitting an unusable model", () => {
  for (const bad of [{ dim: 0 }, { dim: -1 }, { dim: 1.5 }, { dim: Number.NaN }, { epochs: -1 }, { epochs: 2.5 }, { lr: 0 }, { lr: Number.POSITIVE_INFINITY }, { l2: -1 }, { l2: Number.NaN }]) {
    let threw = false;
    try {
      trainDecisionModel(samples, { name: "bad", ...bad });
    } catch {
      threw = true;
    }
    assert(threw, `expected rejection for ${JSON.stringify(bad)}`);
  }
});

test("evaluate counts errors for holdout labels unseen in training and reports them", () => {
  const model = trainDecisionModel(samples, { name: "x", epochs: 400 });
  const holdout: Sample[] = [
    ...samples,
    { text: "needs a human decision on the api shape", label: "needs_input" },
    { text: "waiting on the reviewer to respond", label: "waiting" },
  ];
  const report = evaluate(model, holdout);
  assertEquals(report.unseenLabels, ["needs_input", "waiting"]);
  for (const label of ["needs_input", "waiting"]) {
    const row = report.confusion[label];
    assert(row !== undefined, `confusion row for unseen label ${label}`);
    assertEquals(Object.values(row).reduce((s, v) => s + v, 0), 1);
    assertEquals(row[label], 0);
    // Every label (seen or unseen) is a column in every row.
    for (const r of Object.values(report.confusion)) assert(label in r, `column ${label}`);
  }
  // Matrix totals equal n: no sample is silently dropped.
  const total = Object.values(report.confusion)
    .flatMap((r) => Object.values(r))
    .reduce((s, v) => s + v, 0);
  assertEquals(total, report.n);
  assertEquals(report.n, holdout.length);
  // Unseen-label samples are always wrong, so they count against accuracy.
  assert(report.accuracy <= (holdout.length - 2) / holdout.length + 1e-9, `accuracy ${report.accuracy}`);
});

test("evaluate reports no unseen labels when the holdout matches training", () => {
  const model = trainDecisionModel(samples, { name: "x", epochs: 400 });
  assertEquals(evaluate(model, samples).unseenLabels, []);
});

test("evaluate: confusion rows sum to per-label totals and the matrix sums to n for every label (#1231)", () => {
  // Labels include Object.prototype names: a plain `{}` matrix aliases `__proto__` to the prototype,
  // silently dropping that label's row and breaking the per-label/total invariant.
  const odd: Sample[] = [
    { text: "approved lgtm clean", label: "converged" },
    { text: "approved lgtm ship", label: "converged" },
    { text: "proto weird token alpha", label: "__proto__" },
    { text: "proto weird token beta", label: "__proto__" },
    { text: "ctor odd gamma", label: "constructor" },
    { text: "ctor odd delta", label: "constructor" },
  ];
  const model = trainDecisionModel(odd, { name: "odd", epochs: 50 });
  const holdout: Sample[] = [...odd, { text: "never seen", label: "toString" }];
  const report = evaluate(model, holdout);
  const labels = [...new Set([...model.labels, ...report.unseenLabels])].sort();
  assertEquals(Object.keys(report.confusion).sort(), labels);
  let total = 0;
  for (const actual of labels) {
    const row = report.confusion[actual];
    assertEquals(Object.keys(row).sort(), labels);
    const rowSum = Object.values(row).reduce((x, y) => x + y, 0);
    assertEquals(rowSum, holdout.filter((s) => s.label === actual).length, `row ${actual}`);
    total += rowSum;
  }
  assertEquals(total, report.n);
  let colTotal = 0;
  for (const p of labels) for (const a of labels) colTotal += report.confusion[a][p];
  assertEquals(colTotal, report.n);
});
