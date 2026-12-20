// Issue #1350: the readiness escalation question names the real blocker, never claims the upstream
// is "now-published", and spells out what acknowledge / abandon do.
import assert from "node:assert/strict";
import { test } from "node:test";
import { displaySafeCapabilityToken, readinessWaitLabel } from "./feature.ts";
import { readFileSync } from "node:fs";
import { issueStateCommand, parseProbe, type ReadinessProbe } from "./readiness.ts";
import { READINESS_ACK_RECHECK_CAP, readinessEscalationQuestion } from "./userTasks.ts";

const blockedOn = (repo: string, n: number): ReadinessProbe => parseProbe({ kind: "command", target: issueStateCommand(repo, n), onTimeout: "escalate" });

test("readinessWaitLabel: a blockedOn dispatch names each blocker without asserting its state", () => {
  const label = readinessWaitLabel([blockedOn("nanobpm/nano-workforce", 1345)]);
  assert.equal(label, "waiting on nanobpm/nano-workforce#1345");
});

test("readinessWaitLabel: a capability probe names the awaited capability ref and package", () => {
  const cap = (ref: string, pkg: string): ReadinessProbe =>
    parseProbe({ kind: "capability", target: "github-releases:nanobpm/nano-ide", match: { capabilityRef: ref, package: pkg } });
  const label = readinessWaitLabel([cap("nanobpm/nano-ide#1", "@nanobpm/urban"), cap("nanobpm/nano-ide#2", "@nanobpm/urban")]);
  assert.ok(label?.includes("capability nanobpm/nano-ide#1 in @nanobpm/urban"), label ?? "");
  assert.ok(label?.includes("capability nanobpm/nano-ide#2 in @nanobpm/urban"), label ?? "");
});

test("readinessWaitLabel: an unsafe capability token is dropped, not echoed", () => {
  const label = readinessWaitLabel([{ kind: "capability", target: "github-releases:o/r", match: { capabilityRef: "x y\u001b[31m", package: "p" } }]);
  assert.ok(label !== null && !label.includes("\u001b") && !label.includes("x y"), label ?? "");
});

test("readinessWaitLabel: an ungated run has no label", () => {
  assert.equal(readinessWaitLabel(null), null);
  assert.equal(readinessWaitLabel([]), null);
});

test("readinessEscalationQuestion: a blockedOn timeout names the blocker and never says now-published", () => {
  const q = readinessEscalationQuestion(readinessWaitLabel([blockedOn("nanobpm/nano-coder", 490)]));
  assert.match(q, /nanobpm\/nano-coder#490/);
  assert.doesNotMatch(q, /still open/);
  assert.match(q, /not verified/);
  assert.doesNotMatch(q, /now-published|published/i);
  assert.match(q, /Acknowledge = keep waiting/);
  assert.match(q, /Abandon = end the run/);
  assert.ok(q.includes(READINESS_ACK_RECHECK_CAP));
});

test("readinessEscalationQuestion: the fallback does not claim publication", () => {
  for (const label of [null, undefined, "", "   "]) {
    const q = readinessEscalationQuestion(label);
    assert.doesNotMatch(q, /published/i);
    assert.doesNotMatch(q, /not ready yet/);
    assert.match(q, /timed out without confirming that the upstream is ready/);
    assert.match(q, /Abandon = end the run/);
  }
});

test("readinessEscalationQuestion: a plan wait-gate label is wrapped, not replaced", () => {
  const q = readinessEscalationQuestion("waiting on @scope/upstream@1.2.0 · re-checks every 30s");
  assert.match(q, /\(waiting on @scope\/upstream@1\.2\.0/);
});

test("the acknowledge re-check cap in feature.bpmn matches READINESS_ACK_RECHECK_CAP (no drift)", () => {
  const bpmn = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
  assert.ok(
    bpmn.includes(`=if readinessResolution = "acknowledge" then (if `) &&
      bpmn.includes(`&gt; duration("${READINESS_ACK_RECHECK_CAP}") then `) &&
      bpmn.includes(`else duration("${READINESS_ACK_RECHECK_CAP}")) else `),
    "be_pf_probe_timeout must use max(the acknowledged re-check cap, the probe's own timeout) (issue #1393)",
  );
});

test("readinessEscalationQuestion: a plan readiness-escalation promises neither a bypass nor a quiet re-check", () => {
  const q = readinessEscalationQuestion(null, "readiness-gate");
  assert.doesNotMatch(q, /published|keep waiting|Acknowledge = proceed/i);
  assert.match(q, /capability readiness-gate keeps waiting/);
});

test("readinessEscalationQuestion: the quiet window never promises less than a longer configured timeout (#1393)", () => {
  assert.match(readinessEscalationQuestion(null), new RegExp(`after ${READINESS_ACK_RECHECK_CAP} or its own configured timeout, whichever is longer`));
});

test("readinessEscalationQuestion: the feature preflight states the quiet window applies to current runs only", () => {
  assert.match(readinessEscalationQuestion(null), /runs started on an older definition keep that definition.s timing/);
});

test("displaySafeCapabilityToken: only issue refs and npm package names are displayed (no credential-bearing URLs)", () => {
  for (const ok of ["nanobpm/nano-ide#12", "#7", "@nanobpm/urban", "left-pad", "a.b_c"]) assert.equal(displaySafeCapabilityToken(ok), ok);
  for (const bad of [
    "https://user:secret@example.com/x",
    "git+https://tok@example.com/o/r.git",
    "user:token@example.com",
    "@scope/pkg@https://x:y@example.com",
    "o/r#1?token=abc",
    "x y",
    "",
  ])
    assert.equal(displaySafeCapabilityToken(bad), null, bad);
});

test("readinessWaitLabel: a credential-bearing capabilityRef or package is never echoed", () => {
  const secret = "https://user:s3cret@example.com/o/r";
  for (const match of [{ capabilityRef: secret, package: "@o/p" }, { capabilityRef: "o/r#1", package: secret }]) {
    const label = readinessWaitLabel([{ kind: "capability", target: "github-releases:o/r", match }]);
    assert.ok(label !== null && !label.includes("s3cret"), label ?? "");
  }
});

test("readinessWaitLabel: configured mode names prerequisites, not current blockers", () => {
  const label = readinessWaitLabel([blockedOn("o/r", 1), blockedOn("o/r", 2)], "configured");
  assert.equal(label, "configured prerequisites: o/r#1, o/r#2");
  assert.doesNotMatch(readinessEscalationQuestion(label), /waiting: configured/);
});

test("readinessWaitLabel: a repo-only capability ref (repo#N) is kept, so same-repo siblings stay distinct", () => {
  assert.equal(displaySafeCapabilityToken("nano-ide#274"), "nano-ide#274");
  assert.equal(displaySafeCapabilityToken("https://x.example/nano-ide#274"), null);
  assert.equal(displaySafeCapabilityToken("user:tok@host/repo#1"), null);
  const label = readinessWaitLabel([
    { kind: "capability", target: "t", match: { capabilityRef: "nano-ide#1", package: "@nanobpm/urban" } },
    { kind: "capability", target: "t", match: { capabilityRef: "nano-ide#2", package: "@nanobpm/urban" } },
  ]);
  assert.match(String(label), /capability nano-ide#1 in @nanobpm\/urban/);
  assert.match(String(label), /capability nano-ide#2 in @nanobpm\/urban/);
});

test("READINESS_ESCALATION_CHOICES: acknowledge is scoped to one prerequisite and the run waits for all", () => {
  const q = readinessEscalationQuestion("waiting on o/r#1", "feature-preflight");
  assert.match(q, /THIS prerequisite only/);
  assert.match(q, /proceeds only once ALL prerequisites are ready/);
});

test("readinessWaitLabel: github-check probes on one ref name their check, so siblings stay distinct", () => {
  const ck = (checkName: string) => ({ kind: "github-check", target: "o/r@main", match: { checkName } });
  const label = readinessWaitLabel([ck("build"), ck("e2e (linux)"), ck("typecheck + test (Node)")]) ?? "";
  assert.match(label, /check typecheck \+ test \(Node\)/);
  assert.match(label, /check build/);
  assert.match(label, /check e2e \(linux\)/);
  const unsafe = readinessWaitLabel([ck("https://user:tok@example.com/x")]) ?? "";
  assert.doesNotMatch(unsafe, /tok|example\.com/);
});

test("readinessEscalationQuestion: a plan readiness-gate keeps the projected status intact and uses gate wording", () => {
  const status = "escalated · still waiting on #12 @ pkg after 24h";
  const q = readinessEscalationQuestion(status, "readiness-gate");
  assert.match(q, /^The readiness gate timed out/);
  assert.ok(q.includes(`(gate status: ${status})`));
  assert.doesNotMatch(q, /preflight|waiting: escalated/);
});

test("readinessWaitLabel: pr probes on one PR name the awaited condition, so siblings stay distinct", () => {
  const pr = (prState: string) => ({ kind: "pr", target: "o/r#5", match: { prState } });
  const label = readinessWaitLabel([pr("merged"), pr("checks-green")]) ?? "";
  assert.match(label, /awaiting merged/);
  assert.match(label, /awaiting checks-green/);
  assert.doesNotMatch(readinessWaitLabel([pr("https://user:tok@example.com")]) ?? "", /tok|example/);
});

test("readinessWaitLabel: issue probes on one issue name the awaited condition, so siblings stay distinct", () => {
  const is = (issueState: string) => ({ kind: "issue", target: "o/r#7", match: { issueState } });
  const label = readinessWaitLabel([is("closed"), is("closed-by-pr-merged")]) ?? "";
  assert.match(label, /awaiting closed\)/);
  assert.match(label, /awaiting closed-by-pr-merged/);
  assert.doesNotMatch(readinessWaitLabel([is("https://user:tok@example.com")]) ?? "", /tok|example/);
});

test("readinessWaitLabel: workflow-qualified check names (`CI / build`) are kept; bare slashes and URLs are not", () => {
  const ck = (checkName: string) => ({ kind: "github-check", target: "o/r@main", match: { checkName } });
  const label = readinessWaitLabel([ck("CI / build"), ck("CI / test")]) ?? "";
  assert.match(label, /check CI \/ build/);
  assert.match(label, /check CI \/ test/);
  for (const bad of ["a/b", "x / https://user:tok@example.com", "CI /  build", "CI / "]) {
    assert.doesNotMatch(readinessWaitLabel([ck(bad)]) ?? "", /\(check /, bad);
  }
});

test("readinessWaitLabel: an http target is parsed as a URL; credentials, query and fragment never shown", () => {
  const ok = readinessWaitLabel([{ kind: "http", target: "https://user:pw@example.com/health?token=s3cr3t#frag" }]) ?? "";
  assert.equal(ok, "waiting on https://example.com");
  const pathSecret = readinessWaitLabel([{ kind: "http", target: "https://example.com/hooks/s3cr3tpath/health" }]) ?? "";
  assert.equal(pathSecret, "waiting on https://example.com", "a path segment (may carry a credential) is never shown");
  for (const target of ["example.com/x?token=s3cr3t", "ftp://user:pw@example.com/x", "user:pw@example.com"]) {
    const l = readinessWaitLabel([{ kind: "http", target }]) ?? "";
    assert.ok(!l.includes("s3cr3t") && !l.includes("pw"), l);
    assert.equal(l, "waiting on <redacted>");
  }
});

test("readinessWaitLabel: two http probes on one origin are distinguished by position and expected status", () => {
  const l = readinessWaitLabel([
    { kind: "http", target: "https://example.com/a/secret1" },
    { kind: "http", target: "https://example.com/b/secret2", match: { status: 204 } },
    { kind: "http", target: "https://example.com/c", match: { status: "x" } },
  ]);
  assert.equal(l, "waiting on https://example.com (probe #1), https://example.com (probe #2, status 204), https://example.com (probe #3)");
});

test("readinessWaitLabel: a lone http probe names its known configured position, omits an unknown one", () => {
  const p = { kind: "http", target: "https://example.com/secret", match: { status: 200 } };
  assert.equal(readinessWaitLabel([p], "blocker", 3), "waiting on https://example.com (probe #3, status 200)");
  assert.equal(readinessWaitLabel([p]), "waiting on https://example.com (status 200)");
  for (const bad of [0, -1, 1.5, Number.NaN, null]) assert.equal(readinessWaitLabel([p], "blocker", bad), "waiting on https://example.com (status 200)");
});

test("readinessWaitLabel: pr `released` names the awaited package so two packages on one PR differ", () => {
  const rel = (pkg: string) => ({ kind: "pr", target: "o/r#5", match: { prState: "released", package: pkg } });
  assert.equal(readinessWaitLabel([rel("@scope/a"), rel("b")]), "waiting on o/r#5 (awaiting released of @scope/a), o/r#5 (awaiting released of b)");
  assert.equal(readinessWaitLabel([rel("https://user:tok@example.com")]), "waiting on o/r#5 (awaiting released)");
});

test("readinessWaitLabel: two npm probes on one tag requiring different exact versions differ", () => {
  const a = readinessWaitLabel([{ kind: "npm", target: "@scope/pkg@next", match: { version: "1.2.3" } }]);
  const b = readinessWaitLabel([{ kind: "npm", target: "@scope/pkg@next", match: { version: "1.3.0-rc.1" } }]);
  assert.notEqual(a, b);
  assert.match(a ?? "", /\(version 1\.2\.3\)/);
  const c = readinessWaitLabel([{ kind: "npm", target: "@scope/pkg@next", match: { version: "1.2.3-rc.1+build.5" } }]) ?? "";
  const d = readinessWaitLabel([{ kind: "npm", target: "@scope/pkg@next", match: { version: "1.2.3-rc.1+build.6" } }]) ?? "";
  assert.match(c, /\(version 1\.2\.3-rc\.1\+build\.5\)/);
  assert.notEqual(c, d);
  const bad = readinessWaitLabel([{ kind: "npm", target: "@scope/pkg@next", match: { version: "https://u:p@x" } }]) ?? "";
  assert.ok(!bad.includes("version"), bad);
});

test("readinessWaitLabel: github-check probes on one check differing only in expected conclusion differ", () => {
  const a = readinessWaitLabel([{ kind: "github-check", target: "o/r@main", match: { checkName: "build" } }]);
  const b = readinessWaitLabel([{ kind: "github-check", target: "o/r@main", match: { checkName: "build", conclusion: "neutral" } }]);
  const s = readinessWaitLabel([{ kind: "github-check", target: "o/r@main", match: { checkName: "build", conclusion: "success" } }]);
  const x = readinessWaitLabel([{ kind: "github-check", target: "o/r@main", match: { checkName: "build", conclusion: "evil//u:p@h" } }]);
  assert.notEqual(a, b);
  assert.match(b ?? "", /\(awaiting neutral\)/);
  assert.equal(s, a);
  assert.equal(x, a);
});

test("readinessWaitLabel: a non-http URL target is never echoed (npm/capability/github-check paths can carry secrets)", () => {
  for (const kind of ["npm", "github-check", "capability"]) {
    const label = readinessWaitLabel([{ kind, target: "https://registry.example.com/tok-secret/pkg" }]) ?? "";
    assert.equal(label.includes("secret"), false, `${kind}: ${label}`);
    assert.equal(label.startsWith("waiting on <redacted>"), true, `${kind}: ${label}`);
  }
  // Validated forms still show; a PR URL shows as its canonical ref.
  assert.equal(readinessWaitLabel([{ kind: "npm", target: "@scope/pkg@next" }]), "waiting on @scope/pkg@next");
  assert.equal(readinessWaitLabel([{ kind: "pr", target: "https://github.com/o/r/pull/7" }])?.startsWith("waiting on o/r#7"), true);
});

test("readinessWaitLabel: an issue URL shows as its canonical ref; a malformed parsed ref fails closed", () => {
  assert.equal(readinessWaitLabel([{ kind: "issue", target: "https://github.com/o/r/issues/9" }])?.startsWith("waiting on o/r#9"), true);
  for (const kind of ["pr", "issue", "epic"]) {
    const l = readinessWaitLabel([{ kind, target: "tok:s3cr3t@x/r#5" }]) ?? "";
    assert.equal(l.includes("s3cr3t"), false, `${kind}: ${l}`);
  }
  const u = readinessWaitLabel([{ kind: "issue", target: "https://github.com/tok:s3cr3t/r/issues/5" }]) ?? "";
  assert.equal(u.includes("s3cr3t"), false, u);
});

test("readinessWaitLabel: an issue and an epic probe on one issue are distinguished by position", () => {
  const issue = { kind: "issue", target: "o/r#7" };
  const epic = { kind: "epic", target: "o/r#7" };
  const both = readinessWaitLabel([issue, epic]) ?? "";
  assert.match(both, /probe #1/);
  assert.match(both, /probe #2/);
  assert.match(readinessWaitLabel([epic], "blocker", 2) ?? "", /o\/r#7 \(probe #2\)/);
  assert.doesNotMatch(readinessWaitLabel([epic]) ?? "", /probe #/);
});

test("readinessEscalationQuestion (issue #1603): the no-blockedOn fallback still explains acknowledge, its quiet re-check cap, and abandon", () => {
  for (const label of [null, readinessWaitLabel(null), readinessWaitLabel([])]) {
    const q = readinessEscalationQuestion(label, "feature-preflight");
    assert.match(q, /timed out without confirming that the upstream is ready/);
    assert.doesNotMatch(q, /ready \(/, "no blocker label parenthetical on the fallback");
    assert.match(q, /Acknowledge = keep waiting/);
    assert.ok(q.includes(READINESS_ACK_RECHECK_CAP), q);
    assert.match(q, /Abandon = end the run/);
  }
});
