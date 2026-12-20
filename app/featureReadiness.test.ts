// Unit coverage for the feature-intake readiness gate desugaring (issue #295).
//
// `parseFeatureReadiness` turns a submitted feature's optional `readiness`/`blockedOn` intake into the
// `readinessProbes` + `probeTimeout` process variables the feature.bpmn preflight runs. These tests
// pin the desugaring: full descriptors round-trip through `parseProbe`, `blockedOn` desugars to
// `capability` probes (with `consumerPackage`) or `command` state probes (fallback), the bound is
// derived, and malformed intake fails loudly at submit.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { BLOCKED_ON_DEFAULT_TIMEOUT, blockedOnWithIssueDependencies, InvalidProbeTimeoutError, parseProbeTimeoutOverride, handleOfIssueStateCommand, issueDependencyReadiness, issueStateCommand, mergeBlockedOn, parseFeatureReadiness, parseIssueDependencies } from "./featureReadiness.ts";

const ENV = { NANO_READINESS_POLL_TIMEOUT: "PT30M", NANO_READINESS_POLL_EVERY_MS: "15000" } as Record<string, string | undefined>;

test("parseFeatureReadiness: no intake ⇒ empty probes, null bound (gate skipped)", () => {
  assertEquals(parseFeatureReadiness(undefined, ENV), { probes: [], probeTimeout: null, probePollEvery: null });
  assertEquals(parseFeatureReadiness({}, ENV), { probes: [], probeTimeout: null, probePollEvery: null });
  assertEquals(parseFeatureReadiness({ readiness: [], blockedOn: [] }, ENV), { probes: [], probeTimeout: null, probePollEvery: null });
});

test("parseFeatureReadiness: blockedOn + consumerPackage ⇒ capability probes with derived bound", () => {
  const out = parseFeatureReadiness(
    { blockedOn: ["nanobpm/nano-bpm#631", "nanobpm/nano-bpm#808"], consumerPackage: "@nanobpm/engine-wasm" },
    ENV,
  );
  assertEquals(out.probes.length, 2);
  assertEquals(out.probes[0], {
    kind: "capability",
    target: "github-releases:nanobpm/nano-bpm",
    match: { package: "@nanobpm/engine-wasm", capabilityRef: "nanobpm/nano-bpm#631" },
    onTimeout: "escalate",
    poll: { timeoutMs: 3 * 86_400_000 },
  });
  assertEquals(out.probes[1].match?.capabilityRef, "nanobpm/nano-bpm#808");
  // A blockedOn handle waits on upstream WORK landing, so it gets the long default (issue #1375).
  assertEquals(out.probeTimeout, BLOCKED_ON_DEFAULT_TIMEOUT);
  assertEquals(out.probePollEvery, "PT15S");
});

test("parseFeatureReadiness: blockedOn without consumerPackage ⇒ command state probes (merged-is-enough)", () => {
  const out = parseFeatureReadiness({ blockedOn: ["octo/cat#7"] }, ENV);
  assertEquals(out.probes[0], {
    kind: "command",
    target: issueStateCommand("octo/cat", 7),
    match: { stdoutIncludes: "closed" },
    onTimeout: "escalate",
    poll: { timeoutMs: 3 * 86_400_000 },
  });
  // Issue #1375: a blockedOn dispatch without probeTimeout gets the long issue/PR default, not PT30M.
  assertEquals(out.probeTimeout, "P3D");
  assertEquals(out.probePollEvery, "PT15S");
});

test("parseFeatureReadiness: full readiness descriptors round-trip through parseProbe", () => {
  const out = parseFeatureReadiness(
    {
      readiness: [
        { kind: "http", target: "https://example.test/health", match: { status: 200 } },
        { kind: "command", target: "make ready" },
      ],
    },
    ENV,
  );
  assertEquals(out.probes.length, 2);
  assertEquals(out.probes[0].kind, "http");
  assertEquals(out.probes[0].match?.status, 200);
  assertEquals(out.probes[1].kind, "command");
});

test("parseFeatureReadiness: readiness + blockedOn concatenate", () => {
  const out = parseFeatureReadiness(
    { readiness: [{ kind: "command", target: "make ready" }], blockedOn: ["octo/cat#7"] },
    ENV,
  );
  assertEquals(out.probes.length, 2);
  assertEquals(out.probes[0].kind, "command");
  assertEquals(out.probes[1].target, issueStateCommand("octo/cat", 7));
});

test("parseFeatureReadiness: a longer per-probe budget wins the derived bound", () => {
  const out = parseFeatureReadiness(
    {
      readiness: [
        { kind: "command", target: "a", poll: { timeoutMs: 60_000 } },
        { kind: "command", target: "b", poll: { timeoutMs: 3_600_000 } },
      ],
    },
    ENV,
  );
  assertEquals(out.probeTimeout, "PT3600S");
  assertEquals(out.probePollEvery, "PT15S");
});

test("parseFeatureReadiness: a bare repo#N handle is rejected (cannot name a provenance repo)", () => {
  let threw = false;
  try {
    parseFeatureReadiness({ blockedOn: ["nano-bpm#631"], consumerPackage: "@nanobpm/engine-wasm" }, ENV);
  } catch (err) {
    threw = true;
    assertEquals((err as Error).message.includes("owner/repo#123"), true);
  }
  assertEquals(threw, true);
});

test("parseFeatureReadiness: a handle whose repo carries shell metacharacters is rejected (no injection into the command probe)", () => {
  // The `command` fallback interpolates `parsed.repo` into a shell string run via `exec`. `parseIssue`'s
  // `owner/repo#N` branch matches `[^#]+` for the slug, so a crafted handle could smuggle `;`/`$()`/backticks
  // into the readiness worker's shell. Desugaring MUST reject any repo that isn't a valid GitHub slug.
  for (const evil of [
    "octo/cat; rm -rf /#7",
    "octo/cat$(touch pwned)#7",
    "octo/`whoami`#7",
    "octo/cat rm#7",
  ]) {
    let threw = false;
    try {
      parseFeatureReadiness({ blockedOn: [evil] }, ENV);
    } catch (err) {
      threw = true;
      assertEquals((err as Error).message.includes("owner/repo"), true);
    }
    assertEquals(threw, true);
  }
});

test("parseFeatureReadiness: a non-string blockedOn entry is rejected", () => {
  let threw = false;
  try {
    parseFeatureReadiness({ blockedOn: [42] }, ENV);
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});

test("parseFeatureReadiness: a blank consumerPackage is rejected", () => {
  let threw = false;
  try {
    parseFeatureReadiness({ blockedOn: ["octo/cat#7"], consumerPackage: "   " }, ENV);
  } catch (err) {
    threw = true;
    assertEquals((err as Error).message.includes("consumerPackage"), true);
  }
  assertEquals(threw, true);
});

test("parseFeatureReadiness: a malformed readiness descriptor fails loudly (unknown kind)", () => {
  let threw = false;
  try {
    parseFeatureReadiness({ readiness: [{ kind: "bogus", target: "x" }] }, ENV);
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});

test("parseFeatureReadiness: a non-array readiness/blockedOn is rejected", () => {
  let a = false;
  let b = false;
  try {
    parseFeatureReadiness({ readiness: { kind: "command", target: "x" } }, ENV);
  } catch {
    a = true;
  }
  try {
    parseFeatureReadiness({ blockedOn: "octo/cat#7" }, ENV);
  } catch {
    b = true;
  }
  assertEquals(a, true);
  assertEquals(b, true);
});

// ── Issue #1147: prerequisites the ISSUE declares park the run ─────────────────────────────────────
test("parseIssueDependencies: extracts Depends on / Blocked by lines, resolving bare #N to the issue repo", () => {
  const body = [
    "## Problem",
    "This depends on #3 being fixed first, in prose — not a declaration.",
    "Depends on #2004",
    "- Depends-on: nanobpm/nano-bpm#2005, #2005 and other/repo#7.",
    "**Blocked by** https://github.com/o/r/pull/12",
    "Depends on #2006 (this issue itself)",
  ].join("\n");
  assertEquals(parseIssueDependencies(body, "nanobpm/nano-bpm", "nanobpm/nano-bpm#2006"), [
    "nanobpm/nano-bpm#2004",
    "nanobpm/nano-bpm#2005",
    "other/repo#7",
    "o/r#12",
  ]);
  assertEquals(parseIssueDependencies(null, "o/r"), []);
  assertEquals(parseIssueDependencies("Depends on the new API landing", "o/r"), []);
});

test("mergeBlockedOn + parseFeatureReadiness: issue-body prerequisites desugar to closed-state gate probes", () => {
  const blockedOn = mergeBlockedOn(["o/r#1"], ["o/r#1", "o/r#2"]);
  assertEquals(blockedOn, ["o/r#1", "o/r#2"]);
  const gate = parseFeatureReadiness({ blockedOn }, {});
  assertEquals(
    gate.probes.map((p) => p.target),
    [issueStateCommand("o/r", 1), issueStateCommand("o/r", 2)],
  );
  assertEquals(mergeBlockedOn(undefined, []), undefined);
  assertEquals(mergeBlockedOn("bad", ["o/r#1"]), "bad");
});

test("issue #1147: bold dependency labels parse with the colon inside or outside the bold marker", () => {
  for (const body of ["**Depends on:** #12", "- **Blocked by:** #12", "**Depends on**: #12", "* **Depends-on:** o/r#12"]) {
    assertEquals(parseIssueDependencies(body, "o/r", "o/r#1"), ["o/r#12"], body);
  }
});

test("issue #1147: blockedOnWithIssueDependencies merges the issue body's prerequisites (shared HTTP + MCP admission)", async () => {
  const issue = { repo: "o/r", number: 1, planKey: "o/r#1" };
  assertEquals(await blockedOnWithIssueDependencies(["x/y#3"], issue, "", async () => "Depends on #12"), ["x/y#3", "o/r#12"]);
  assertEquals(await blockedOnWithIssueDependencies(undefined, issue, "", async () => null), undefined);
  assertEquals(await blockedOnWithIssueDependencies(["x/y#3"], issue, "", () => Promise.reject(new Error("down"))), ["x/y#3"]);
});

// ── issue #1147: a PR dependency releases only on MERGE, never on a closed-but-unmerged PR ─────────
test("the merged-is-enough fallback distinguishes a merged PR from a closed-unmerged one", () => {
  const target = parseFeatureReadiness({ blockedOn: ["o/r#12"] }).probes[0].target;
  assert(target.includes(".pull_request.merged_at"), "probe reads the PR merge state, not just .state");
  assert(target.includes('"pending"'), "an unmerged PR prints a non-matching token");
  assertEquals(handleOfIssueStateCommand(target), "o/r#12");
  const fromUrl = parseIssueDependencies("Depends on https://github.com/o/r/pull/12", "o/r");
  assertEquals(parseFeatureReadiness({ blockedOn: fromUrl }).probes[0].target, issueStateCommand("o/r", 12));
});

// ── issue #1147: the no-intake starter (auto-accept follow-up) still gates on declared deps ───────
test("issueDependencyReadiness gates on the issue body's declared prerequisites", async () => {
  const issue = { repo: "o/r", number: 5, planKey: "o/r#5" };
  const gated = await issueDependencyReadiness(issue, "t", async () => "Depends on #3");
  assertEquals(gated.probes.map((p) => p.target), [issueStateCommand("o/r", 3)]);
  const free = await issueDependencyReadiness(issue, "t", async () => "no deps");
  assertEquals(free.probes, []);
});

test("parseIssueDependencies: a case-variant self-reference is dropped and case-variant duplicates collapse", () => {
  const body = "Depends on Owner/Repo#7, owner/repo#3, OWNER/REPO#3\nBlocked by https://github.com/Owner/Repo/issues/7";
  assertEquals(parseIssueDependencies(body, "owner/repo", "owner/repo#7"), ["owner/repo#3"]);
});

test("mergeBlockedOn: dedupes body handles against explicit ones case-insensitively", () => {
  assertEquals(mergeBlockedOn(["O/R#1"], ["o/r#1", "o/r#2"]), ["O/R#1", "o/r#2"]);
});

// ── Issue #1375: start-feature sets the readiness probe timeout ──────────────────────────────────

test("parseFeatureReadiness: probeTimeout P2D is carried by EVERY compiled probe and is the bound", () => {
  const out = parseFeatureReadiness(
    {
      probeTimeout: "P2D",
      blockedOn: ["octo/cat#7"],
      readiness: [
        { kind: "http", target: "https://example.com/health" },
        { kind: "pr", target: "octo/cat#8" },
      ],
    },
    ENV,
  );
  assertEquals(out.probes.length, 3);
  for (const p of out.probes) assertEquals(p.poll?.timeoutMs, 2 * 86_400_000);
  assertEquals(out.probeTimeout, "P2D");
});

test("parseFeatureReadiness: a probe's own poll.timeoutMs overrides the request probeTimeout", () => {
  const out = parseFeatureReadiness(
    { probeTimeout: "PT1H", readiness: [{ kind: "http", target: "https://example.com/h", poll: { timeoutMs: 7_200_000 } }] },
    ENV,
  );
  assertEquals(out.probes[0].poll?.timeoutMs, 7_200_000);
  assertEquals(out.probeTimeout, "PT7200S");
});

test("parseFeatureReadiness: short probes keep the short default; issue/pr waits get the long one", () => {
  const short = parseFeatureReadiness({ readiness: [{ kind: "http", target: "https://example.com/h" }] }, ENV);
  assertEquals(short.probeTimeout, "PT30M");
  assertEquals(short.probes[0].poll?.timeoutMs, 1_800_000);
  const long = parseFeatureReadiness({ readiness: [{ kind: "issue", target: "octo/cat#9" }] }, ENV);
  assertEquals(long.probeTimeout, "P3D");
  // Mixed: the bound is the LONGEST, so the short probe is never cut short.
  const mixed = parseFeatureReadiness({ blockedOn: ["octo/cat#7"], readiness: [{ kind: "command", target: "make ready" }] }, ENV);
  assertEquals(mixed.probeTimeout, "P3D");
  assertEquals(mixed.probes[0].poll?.timeoutMs, 1_800_000); // readiness probes precede blockedOn
});

test("parseProbeTimeoutOverride: blank/absent ⇒ undefined; valid ⇒ normalised; invalid ⇒ field error", () => {
  assertEquals(parseProbeTimeoutOverride(undefined), undefined);
  assertEquals(parseProbeTimeoutOverride(null), undefined);
  assertEquals(parseProbeTimeoutOverride("  "), undefined);
  assertEquals(parseProbeTimeoutOverride("p2d"), "P2D");
  for (const bad of ["2 days", "P", "PT0S", 5, "x".repeat(100)]) {
    let caught: unknown = null;
    try {
      parseProbeTimeoutOverride(bad);
    } catch (err) {
      caught = err;
    }
    assert(caught instanceof InvalidProbeTimeoutError, `expected InvalidProbeTimeoutError for ${String(bad)}`);
    if (caught instanceof InvalidProbeTimeoutError) assertEquals(caught.field, "probeTimeout");
  }
});

test("toDayTimeDuration: week/calendar probeTimeout normalises to a FEEL days-time duration (PR #1663)", async () => {
  const { toDayTimeDuration, parseFeatureReadiness } = await import("./featureReadiness.ts");
  assertEquals(toDayTimeDuration("P1W"), "P7D");
  assertEquals(toDayTimeDuration("P1WT12H"), "P7DT43200S");
  assertEquals(toDayTimeDuration("P1M"), "P30D");
  assertEquals(toDayTimeDuration("P3D"), "P3D");
  assertEquals(toDayTimeDuration("PT30M"), "PT30M");
  const r = parseFeatureReadiness({ blockedOn: ["acme/up#1"], consumerPackage: "@acme/x", probeTimeout: "P1W" }, {});
  assertEquals(r.probeTimeout, "P7D");
});
