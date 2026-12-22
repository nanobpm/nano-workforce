// Unit coverage for the ReadinessProbe core (app/readiness.ts, issue #258 / ADR 0001 §2).
//
// The gate's engine model is proven end-to-end in e2e/readiness-gate.e2e.ts; these tests pin the
// pure surface: descriptor parse/validation, each kind's matcher, the injectable `probeOnce`
// dispatch (no network / subprocess), backoff, the ms→ISO timeout derivation, and log redaction.
import { test } from "node:test";
import { parsePr } from "./prParse.ts";
import { assert, assertEquals, assertRejects, assertStringIncludes, assertThrows } from "#test-assert";
import {
  ProbeUnobservableError,
  type CommandResult,
  cmpVersion,
  cmpSemver,
  DEFAULT_ATTEMPT_TIMEOUT_MS,
  issueStateCommand,
  DEFAULT_EVERY_MS,
  DEFAULT_TIMEOUT_MS,
  defaultProbeExec,
  type GithubRelease,
  type HttpResponse,
  makeCapabilityFallback,
  MAX_EVERY_MS,
  matchCapability,
  matchCommand,
  matchEpic,
  matchGithubCheck,
  matchHttp,
  matchNpm,
  matchPr,
  msToIsoDuration,
  newestPublishedVersion,
  nextDelay,
  normalizePoll,
  parseProbe,
  parsePrTarget,
  epicLineageUrl,
  type EpicObservation,
  isFactRefTarget,
  parseEpicLineage,
  parsePlanKey,
  summariseCapabilityCandidates,
  parsePrView,
  parseReleases,
  parseReleasesTarget,
  parseRepoRef,
  probeBudgetMs,
  probeOnce,
  ISSUE_CONDITIONS,
  matchIssue,
  matchIssueClosed,
  type ProbeKind,
  type ProbeExec,
  type PrObservation,
  prViewCommand,
  readinessPollEvery,
  readinessTimeout,
  readinessTimeoutMs,
  redactString,
  redactTarget,
  isUrlShaped,
} from "./readiness.ts";

// A ProbeExec stub: canned http/command responses, capturing the last command it was asked to run.
function stubExec(opts: { http?: HttpResponse; command?: CommandResult; capture?: { cmd?: string; headers?: Record<string, string> } }): ProbeExec {
  return {
    async httpGet(_url, headers) {
      if (opts.capture) opts.capture.headers = headers;
      return opts.http ?? { status: 0, body: "" };
    },
    async run(command) {
      if (opts.capture) opts.capture.cmd = command;
      return opts.command ?? { code: 0, stdout: "", stderr: "" };
    },
  };
}

// ── parseProbe ──────────────────────────────────────────────────────────────────────────────
test("parseProbe: accepts a minimal http probe and defaults onTimeout to escalate", () => {
  const p = parseProbe({ kind: "http", target: "https://x/health" });
  assertEquals(p.kind, "http");
  assertEquals(p.target, "https://x/health");
  assertEquals(p.onTimeout, "escalate");
});

test("parseProbe: rejects an unknown kind", () => {
  assertThrows(() => parseProbe({ kind: "oci", target: "img:tag" }), Error, "unknown kind");
});

test("parseProbe: rejects a blank target", () => {
  assertThrows(() => parseProbe({ kind: "command", target: "  " }), Error, "'target' is required");
});

test("parseProbe: rejects an invalid onTimeout", () => {
  assertThrows(() => parseProbe({ kind: "http", target: "x", onTimeout: "retry" }), Error, "invalid onTimeout");
});

test("parseProbe: rejects an invalid poll.backoff (a malformed probe must fail loudly, never silently default)", () => {
  assertThrows(
    () => parseProbe({ kind: "http", target: "x", poll: { backoff: "linear" } }),
    Error,
    "invalid backoff",
  );
});

test("parseProbe: rejects an undeclared credentialEnv (a probe must never inline a secret)", () => {
  assertThrows(
    () => parseProbe({ kind: "http", target: "x", credentialEnv: "MY_SECRET" }),
    Error,
    "not a declared env-contract key",
  );
});

test("parseProbe: rejects a credentialEnv on a non-http kind (a subprocess probe never consumes it)", () => {
  assertThrows(
    () => parseProbe({ kind: "github-check", target: "o/r@abc", credentialEnv: "GITHUB_TOKEN" }),
    Error,
    "only supported for the 'http' kind",
  );
});

test("parseProbe: accepts a declared credentialEnv (http) and parses nested match/poll", () => {
  const p = parseProbe({
    kind: "http",
    target: "https://x/health",
    credentialEnv: "GITHUB_TOKEN",
    match: { status: 200, checkName: "build" },
    poll: { everyMs: 1000, timeoutMs: 60000, backoff: "fixed" },
  });
  assertEquals(p.credentialEnv, "GITHUB_TOKEN");
  assertEquals(p.match?.checkName, "build");
  assertEquals(p.poll?.backoff, "fixed");
});

// ── parseProbe: capability kind (#274 — required capabilityRef + package, fail loudly on blank) ──
test("parseProbe: a capability probe with a blank capabilityRef throws (a never-resolvable edge must fail loudly)", () => {
  assertThrows(
    () => parseProbe({ kind: "capability", target: "github-releases:nanobpm/nano-ide", match: { package: "@nanobpm/urban" } }),
    Error,
    "capabilityRef' is required",
  );
});

test("parseProbe: a capability probe with a blank package throws (provenance is per-package scoped)", () => {
  assertThrows(
    () => parseProbe({ kind: "capability", target: "github-releases:nanobpm/nano-ide", match: { capabilityRef: "#274" } }),
    Error,
    "package' is required",
  );
});

test("parseProbe: a capability probe whose capabilityRef carries no numeric id throws (never resolvable)", () => {
  assertThrows(
    () =>
      parseProbe({
        kind: "capability",
        target: "github-releases:nanobpm/nano-ide",
        match: { capabilityRef: "nano-ide#", package: "@nanobpm/urban" },
      }),
    Error,
    "must carry a",
  );
});

test("parseProbe: a valid capability probe round-trips its required match fields", () => {
  const p = parseProbe({
    kind: "capability",
    target: "github-releases:nanobpm/nano-ide",
    match: { capabilityRef: "nano-ide#274", package: "@nanobpm/urban", verifyCommand: "node -e 0" },
  });
  assertEquals(p.kind, "capability");
  assertEquals(p.match?.capabilityRef, "nano-ide#274");
  assertEquals(p.match?.package, "@nanobpm/urban");
  assertEquals(p.match?.verifyCommand, "node -e 0");
  assertEquals(p.onTimeout, "escalate");
});

// ── matchCapability: the deterministic lowest-version-per-package resolver (#274 Gap A) ──────────
const rel = (tag: string, refs: number[]): GithubRelease => ({
  tag,
  body: `Automated release of \`${tag}\`.\n\n## Provenance\n${refs.map((n) => `- #${n}`).join("\n")}\n`,
});
const capMatch = { capabilityRef: "nano-ide#274", package: "@nanobpm/urban" };

test("matchCapability: a capability in exactly one release resolves that version and binds resolvedArtifact", () => {
  const res = matchCapability(capMatch, [rel("@nanobpm/urban@0.54.0", [273, 274, 275])]);
  assert(res.ready);
  assertEquals(res.bind?.resolvedArtifact, "@nanobpm/urban@0.54.0");
});

test("matchCapability: present in multiple releases resolves the LOWEST version (first-carries)", () => {
  const releases = [
    rel("@nanobpm/urban@0.60.0", [274]),
    rel("@nanobpm/urban@0.54.0", [274]),
    rel("@nanobpm/urban@0.9.0", [274]), // 0.9 < 0.54 numerically — cmpVersion, not lexicographic
  ];
  const res = matchCapability(capMatch, releases);
  assert(res.ready);
  assertEquals(res.bind?.resolvedArtifact, "@nanobpm/urban@0.9.0");
});

test("matchCapability: an absent capability is not-ready (still waiting), never throws", () => {
  const res = matchCapability(capMatch, [rel("@nanobpm/urban@0.54.0", [200, 201])]);
  assert(!res.ready);
  assertEquals(res.bind, undefined);
});

test("matchCapability: the same #C in another package resolves ONLY within the named package", () => {
  const releases = [
    rel("@nanobpm/other@1.0.0", [274]), // same #274, wrong package — must be ignored
    rel("@nanobpm/urban@0.55.0", [274]),
  ];
  const res = matchCapability(capMatch, releases);
  assert(res.ready);
  assertEquals(res.bind?.resolvedArtifact, "@nanobpm/urban@0.55.0");
});

test("matchCapability: a prefix ref (#27) never spuriously satisfies #274", () => {
  assert(!matchCapability(capMatch, [rel("@nanobpm/urban@0.54.0", [27])]).ready);
});

test("matchCapability: a malformed/empty releases list is not-ready and never throws", () => {
  assert(!matchCapability(capMatch, []).ready);
  // biome-ignore lint/suspicious/noExplicitAny: deliberately malformed rows exercise the tolerant guard.
  assert(!matchCapability(capMatch, [{ tag: 123, body: null } as any, null as any]).ready);
});

test("matchCapability: the bare '#274' ref form resolves identically to 'nano-ide#274'", () => {
  const res = matchCapability({ capabilityRef: "#274", package: "@nanobpm/urban" }, [rel("@nanobpm/urban@1.2.3", [274])]);
  assert(res.ready);
  assertEquals(res.bind?.resolvedArtifact, "@nanobpm/urban@1.2.3");
});

// ── #764: single-package repos tag releases `v<version>` / bare `<version>` (semantic-release default) ──

const c8Match = { capabilityRef: "c8ctl-plugin-nano#206", package: "c8ctl-plugin-nano" };

test("#764 matchCapability: a `v<version>` release (body refs the cap) resolves in a single-package repo", () => {
  // Red before the fix: `v1.58.0` never matched versionForPackage(tag, 'c8ctl-plugin-nano'),
  // so the gate reported 'not published yet' though the npm package WAS published.
  const res = matchCapability(c8Match, [rel("v1.58.0", [206])]);
  assert(res.ready);
  assertEquals(res.bind?.resolvedArtifact, "c8ctl-plugin-nano@1.58.0");
});

test("#764 matchCapability: a bare `<version>` release resolves the same way in a single-package repo", () => {
  const res = matchCapability(c8Match, [rel("1.58.0", [206])]);
  assert(res.ready);
  assertEquals(res.bind?.resolvedArtifact, "c8ctl-plugin-nano@1.58.0");
});

test("#764 monorepo guard: a stray `v2.0.0` alongside package-scoped tags is NOT attributed to another package", () => {
  // The repo emits package-scoped tags → it is a monorepo → bare `v` tags are ignored, so the stray
  // v2.0.0 can never leak into @nanobpm/other's resolution.
  const releases = [rel("@nanobpm/other@1.0.0", [200]), rel("v2.0.0", [274])];
  const res = matchCapability({ capabilityRef: "nano-ide#274", package: "@nanobpm/other" }, releases);
  assert(!res.ready, "the stray v2.0.0 must not resolve #274 for @nanobpm/other");
});

test("#764 summariseCapabilityCandidates: shows the extended `v`-tag candidate in a single-package repo", () => {
  const summary = summariseCapabilityCandidates(c8Match, [rel("v1.58.0", [206]), rel("v1.57.0", [200])]);
  assertStringIncludes(summary, "2 c8ctl-plugin-nano release(s) observed");
  assertStringIncludes(summary, "c8ctl-plugin-nano@1.58.0 refs #206");
  assertStringIncludes(summary, "c8ctl-plugin-nano@1.57.0 no #206");
});

test("#764 summariseCapabilityCandidates: in a monorepo a stray `v` tag is not summarised as another package's candidate", () => {
  const summary = summariseCapabilityCandidates({ capabilityRef: "nano-ide#274", package: "@nanobpm/other" }, [
    rel("@nanobpm/other@1.0.0", [200]),
    rel("v2.0.0", [274]),
  ]);
  assertStringIncludes(summary, "1 @nanobpm/other release(s) observed");
  assert(!summary.includes("2.0.0"), "the stray monorepo v2.0.0 is not a candidate for @nanobpm/other");
});

test("#764 newestPublishedVersion: resolves from `v`-tags under the single-package condition", () => {
  assertEquals(newestPublishedVersion("c8ctl-plugin-nano", [rel("v1.57.0", []), rel("v1.58.0", [])]), "1.58.0");
});

test("#764 newestPublishedVersion: a stray `v` tag in a monorepo is ignored for a scoped package", () => {
  const releases = [rel("@nanobpm/urban@0.9.0", []), rel("v9.9.9", [])];
  assertEquals(newestPublishedVersion("@nanobpm/urban", releases), "0.9.0");
});

// ── #1586: monorepo detection is prerelease-opt-in-INDEPENDENT ─────────────────────────────────
// A repo whose only package-scoped tags are prereleases (`pkg@1.2.0-beta.1`) still follows the
// package-scoped convention, so it is a monorepo and its `v` tags are ignored — whatever the probe's
// includePrereleases policy. The tag's SHAPE reveals the repo's convention; the opt-in only decides
// which versions are eligible. This fails closed (the gate waits/escalates rather than resolving a
// `v` tag that may belong to another package).

test("#1586 prerelease-only package-scoped tags mark the repo a monorepo: v-tags ignored with the opt-in OFF", () => {
  const releases = [rel("@nanobpm/other@1.2.0-beta.1", [274]), rel("v2.0.0", [274])];
  const res = matchCapability({ capabilityRef: "nano-ide#274", package: "c8ctl-plugin-nano" }, releases);
  assert(!res.ready, "the v2.0.0 tag must not be attributed to c8ctl-plugin-nano in a monorepo");
  assertEquals(newestPublishedVersion("c8ctl-plugin-nano", releases), undefined);
  assertEquals(newestPublishedVersion("@nanobpm/other", releases), undefined, "prerelease not eligible without opt-in");
});

test("#1586 prerelease-only package-scoped tags mark the repo a monorepo: v-tags ignored with the opt-in ON too", () => {
  const releases = [rel("@nanobpm/other@1.2.0-beta.1", [274]), rel("v2.0.0", [274])];
  const res = matchCapability({ capabilityRef: "nano-ide#274", package: "c8ctl-plugin-nano", includePrereleases: true }, releases);
  assert(!res.ready, "detection does not depend on includePrereleases");
  assertEquals(newestPublishedVersion("c8ctl-plugin-nano", releases, true), undefined);
  assertEquals(newestPublishedVersion("@nanobpm/other", releases, true), "1.2.0-beta.1");
});

test("#1586 control: v-tags alone (no package-scoped tag of any kind) stay single-package", () => {
  assertEquals(newestPublishedVersion("c8ctl-plugin-nano", [rel("v2.0.0", []), rel("v2.1.0-beta.1", [])]), "2.0.0");
});

// ── #514 Defect A: the capability gate is self-diagnosing on escalation ──────────────────────────

test("#514 Defect A summariseCapabilityCandidates: lists candidate releases (newest first) and whether each references the ref", () => {
  const summary = summariseCapabilityCandidates(capMatch, [
    rel("@nanobpm/urban@0.9.0", [200]),
    rel("@nanobpm/urban@0.82.0", [274]),
    rel("@nanobpm/other@1.0.0", [274]), // wrong package — excluded from the per-package summary
  ]);
  assertStringIncludes(summary, "2 @nanobpm/urban release(s) observed");
  assertStringIncludes(summary, "1 referencing #274");
  // Newest candidate first, and the ref-flag per candidate.
  assertStringIncludes(summary, "@nanobpm/urban@0.82.0 refs #274");
  assertStringIncludes(summary, "@nanobpm/urban@0.9.0 no #274");
  assert(!summary.includes("@nanobpm/other"), "a sibling package never leaks into the per-package summary");
});

test("#514 Defect A summariseCapabilityCandidates: no matching releases yields a plain observed note (never throws)", () => {
  assertEquals(summariseCapabilityCandidates(capMatch, []), "no @nanobpm/urban releases observed");
  assertEquals(summariseCapabilityCandidates(capMatch, [rel("@nanobpm/other@1.0.0", [274])]), "no @nanobpm/urban releases observed");
});

test("#514 Defect A summariseCapabilityCandidates: an unparseable capabilityRef is labelled distinctly and omits the meaningless per-candidate refs/no flags", () => {
  const badRef = { ...capMatch, capabilityRef: "not-a-number" };
  const summary = summariseCapabilityCandidates(badRef, [rel("@nanobpm/urban@0.82.0", [274])]);
  assertStringIncludes(summary, "1 @nanobpm/urban release(s) observed (unparseable ref)");
  assertStringIncludes(summary, "@nanobpm/urban@0.82.0");
  assert(!summary.includes("(no ref configured)"), "a configured-but-unparseable ref is NOT reported as missing");
  assert(!summary.includes("no #") && !summary.includes("refs #"), "no meaningless per-candidate ref flags when there is no parseable number");
  assert(!summary.includes("referencing"), "no aggregate referencing count when there is no parseable number");
});

test("#514 Defect A summariseCapabilityCandidates: a genuinely absent ref is labelled '(no ref configured)'", () => {
  const noRef = { ...capMatch, capabilityRef: undefined };
  const summary = summariseCapabilityCandidates(noRef, [rel("@nanobpm/urban@0.82.0", [274])]);
  assertStringIncludes(summary, "1 @nanobpm/urban release(s) observed (no ref configured)");
  assert(!summary.includes("unparseable"), "a missing ref is not reported as unparseable");
});

test("#514 Defect A summariseCapabilityCandidates: caps the newest 8 candidates so a >100-release repo cannot bloat the form/log", () => {
  const many: GithubRelease[] = [];
  for (let i = 1; i <= 20; i++) many.push(rel(`@nanobpm/urban@0.${i}.0`, [200]));
  const summary = summariseCapabilityCandidates(capMatch, many);
  assertStringIncludes(summary, "20 @nanobpm/urban release(s) observed");
  assertStringIncludes(summary, "(+12 more)");
  assertStringIncludes(summary, "@nanobpm/urban@0.20.0 no #274"); // newest is shown
  assert(!summary.includes("@nanobpm/urban@0.1.0 "), "the oldest is trimmed by the cap");
});

test("#514 Defect A matchCapability surfaces `observed` on the not-ready path — a false-negative is diagnosable, not contextless", () => {
  // Red before the fix: matchCapability returned only {ready, detail} with no observed-release context,
  // so an escalation could not tell a genuine 'not published yet' from a transient false-negative.
  const notReady = matchCapability(capMatch, [rel("@nanobpm/urban@0.82.0", [200])]);
  assert(!notReady.ready);
  assertStringIncludes(notReady.observed ?? "", "@nanobpm/urban@0.82.0 no #274");
});

test("#514 Defect A matchCapability surfaces `observed` on the ready path too (the resolving release shows as referencing the ref)", () => {
  const ready = matchCapability(capMatch, [rel("@nanobpm/urban@0.82.0", [274])]);
  assert(ready.ready);
  assertStringIncludes(ready.observed ?? "", "@nanobpm/urban@0.82.0 refs #274");
});

test("cmpVersion: numeric dotted compare (0.9 < 0.54 < 0.60), matching nano-ide publish.mjs", () => {
  assert(cmpVersion("0.9.0", "0.54.0") < 0);
  assert(cmpVersion("0.54.0", "0.60.0") < 0);
  assertEquals(cmpVersion("1.2", "1.2.0"), 0);
});

test("cmpVersion/cmpSemver: core components above 2^53 compare exactly (#1617)", () => {
  // Number() collapses both to 9007199254740992 — a lossy compare would call them equal.
  assert(cmpVersion("9007199254740992.0.0", "9007199254740993.0.0") < 0);
  assert(cmpVersion("1.9007199254740993.0", "1.9007199254740992.0") > 0);
  assert(cmpVersion("1.0.9007199254740993", "1.0.9007199254740992") > 0);
  assertEquals(cmpVersion("9007199254740993.0", "9007199254740993"), 0);
  assert(cmpSemver("9007199254740993.0.0-beta.1", "9007199254740992.0.0") > 0);
});

test("newestPublishedVersion: picks the highest version of the named package only", () => {
  const releases = [rel("@nanobpm/urban@0.9.0", []), rel("@nanobpm/urban@0.54.0", []), rel("@nanobpm/other@9.9.9", [])];
  assertEquals(newestPublishedVersion("@nanobpm/urban", releases), "0.54.0");
  assertEquals(newestPublishedVersion("@nanobpm/missing", releases), undefined);
});

test("parseReleases: reduces a gh api payload to {tag, body}; non-array input yields []", () => {
  const parsed = parseReleases([{ tag_name: "@nanobpm/urban@0.54.0", body: "## Provenance\n- #274" }, { nope: 1 }]);
  assertEquals(parsed[0]?.tag, "@nanobpm/urban@0.54.0");
  assertEquals(parseReleases("not-an-array").length, 0);
  assertEquals(parseReleases(null).length, 0);
});

test("parseReleases: flattens the --paginate --slurp array-of-pages shape (>100 releases are seen)", () => {
  const slurped = [
    [{ tag_name: "@nanobpm/urban@0.54.0", body: "- #274" }],
    [{ tag_name: "@nanobpm/urban@0.9.0", body: "- #274" }],
  ];
  const tags = parseReleases(slurped).map((r) => r.tag);
  assertEquals(tags.includes("@nanobpm/urban@0.54.0"), true, "first page's release is seen");
  assertEquals(tags.includes("@nanobpm/urban@0.9.0"), true, "a later page's release is seen too");
});

test("parseReleasesTarget: strips the optional github-releases: scheme, else passes owner/repo through", () => {
  assertEquals(parseReleasesTarget("github-releases:nanobpm/nano-ide"), "nanobpm/nano-ide");
  assertEquals(parseReleasesTarget("nanobpm/nano-ide"), "nanobpm/nano-ide");
});

// ── probeOnce capability dispatch + gated fallback (#274 decision 5) ─────────────────────────────
test("probeOnce capability: queries the repo's releases and binds the resolved artifact", async () => {
  const cap: { cmd?: string } = {};
  const payload = JSON.stringify([{ tag_name: "@nanobpm/urban@0.54.0", body: "## Provenance\n- #274\n" }]);
  const exec = stubExec({ command: { code: 0, stdout: payload, stderr: "" }, capture: cap });
  const res = await probeOnce(parseProbe({ kind: "capability", target: "github-releases:nanobpm/nano-ide", match: capMatch }), exec, {});
  assert(res.ready);
  assertEquals(res.bind?.resolvedArtifact, "@nanobpm/urban@0.54.0");
  assertStringIncludes(cap.cmd ?? "", "repos/nanobpm/nano-ide/releases");
});

test("probeOnce capability: a failed gh api call is not-ready (never throws)", async () => {
  const exec = stubExec({ command: { code: 1, stdout: "", stderr: "boom" } });
  const res = await probeOnce(parseProbe({ kind: "capability", target: "nanobpm/nano-ide", match: capMatch }), exec, {});
  assert(!res.ready);
});

test("makeCapabilityFallback: null for a capability probe with no verifyCommand (deterministic-only)", async () => {
  const probe = parseProbe({ kind: "capability", target: "nanobpm/nano-ide", match: capMatch });
  const fb = makeCapabilityFallback(probe, stubExec({}), {});
  assertEquals(await fb(), null);
});

test("makeCapabilityFallback: verifies the NEWEST version empirically and binds it when the verifier passes", async () => {
  const payload = JSON.stringify([
    { tag_name: "@nanobpm/urban@0.54.0", body: "no ref" },
    { tag_name: "@nanobpm/urban@0.60.0", body: "no ref" },
  ]);
  const seen: string[] = [];
  const exec: ProbeExec = {
    async httpGet() {
      return { status: 0, body: "" };
    },
    async run(command, env) {
      seen.push(command);
      if (command.includes("gh api")) return { code: 0, stdout: payload, stderr: "" };
      // the verifier: assert the newest version was handed to it via the env
      return { code: env.RESOLVED_VERSION === "0.60.0" ? 0 : 1, stdout: "", stderr: "" };
    },
  };
  const probe = parseProbe({ kind: "capability", target: "nanobpm/nano-ide", match: { ...capMatch, verifyCommand: "verify.sh" } });
  const res = await makeCapabilityFallback(probe, exec, {})();
  assert(res?.ready);
  assertEquals(res?.bind?.resolvedArtifact, "@nanobpm/urban@0.60.0");
  assert(seen.some((c) => c === "verify.sh"), "the verifier command was run at the boundary");
});

// ── matchers ────────────────────────────────────────────────────────────────────────────────
test("matchHttp: any 2xx is ready by default; a 503 is not", () => {
  assert(matchHttp(undefined, { status: 204, body: "" }).ready);
  assert(!matchHttp(undefined, { status: 503, body: "" }).ready);
});

test("matchHttp: an explicit status + bodyIncludes are both required", () => {
  const m = { status: 200, bodyIncludes: "OK" };
  assert(matchHttp(m, { status: 200, body: "all OK here" }).ready);
  assert(!matchHttp(m, { status: 200, body: "degraded" }).ready);
  assert(!matchHttp(m, { status: 201, body: "OK" }).ready);
});

test("matchCommand: exit 0 is ready by default; stdoutIncludes narrows it", () => {
  assert(matchCommand(undefined, { code: 0, stdout: "", stderr: "" }).ready);
  assert(!matchCommand(undefined, { code: 1, stdout: "", stderr: "" }).ready);
  assert(matchCommand({ stdoutIncludes: "ready" }, { code: 0, stdout: "svc ready", stderr: "" }).ready);
  assert(!matchCommand({ stdoutIncludes: "ready" }, { code: 0, stdout: "starting", stderr: "" }).ready);
});

test("matchNpm: a printed version means published; a failed view is not-ready", () => {
  assert(matchNpm(undefined, "pkg@1.2.3", { code: 0, stdout: "1.2.3\n", stderr: "" }).ready);
  assert(!matchNpm(undefined, "pkg@1.2.3", { code: 1, stdout: "", stderr: "E404" }).ready);
  assert(!matchNpm(undefined, "pkg@1.2.3", { code: 0, stdout: "", stderr: "" }).ready);
});

test("matchNpm: the version in pkg@version must match the printed version", () => {
  assert(!matchNpm(undefined, "pkg@2.0.0", { code: 0, stdout: "1.9.9", stderr: "" }).ready);
  assert(matchNpm(undefined, "pkg@2.0.0", { code: 0, stdout: "2.0.0", stderr: "" }).ready);
});

test("matchGithubCheck: all runs must be completed+success; a pending run is not-ready", () => {
  const green = { check_runs: [{ name: "build", status: "completed", conclusion: "success" }] };
  const pending = { check_runs: [{ name: "build", status: "in_progress", conclusion: "" }] };
  assert(matchGithubCheck(undefined, green).ready);
  assert(!matchGithubCheck(undefined, pending).ready);
  assert(!matchGithubCheck(undefined, { check_runs: [] }).ready);
});

test("matchGithubCheck: checkName restricts the predicate to that run", () => {
  const payload = {
    check_runs: [
      { name: "build", status: "completed", conclusion: "success" },
      { name: "flaky", status: "completed", conclusion: "failure" },
    ],
  };
  assert(matchGithubCheck({ checkName: "build" }, payload).ready);
  assert(!matchGithubCheck({ checkName: "flaky" }, payload).ready);
  assert(!matchGithubCheck({ checkName: "missing" }, payload).ready);
});

// ── probeOnce dispatch (injected exec — no I/O) ───────────────────────────────────────────────
test("probeOnce http: injects a Bearer credential from the declared env-contract, redacting nothing into the target", async () => {
  const cap: { headers?: Record<string, string> } = {};
  const exec = stubExec({ http: { status: 200, body: "ok" }, capture: cap });
  const p = parseProbe({ kind: "http", target: "https://x/health", credentialEnv: "GITHUB_TOKEN" });
  const res = await probeOnce(p, exec, { GITHUB_TOKEN: "tkn" });
  assert(res.ready);
  assertEquals(cap.headers?.authorization, "Bearer tkn");
});

test("probeOnce npm: builds a quoted `npm view … version` command", async () => {
  const cap: { cmd?: string } = {};
  const exec = stubExec({ command: { code: 0, stdout: "1.0.0", stderr: "" }, capture: cap });
  const res = await probeOnce(parseProbe({ kind: "npm", target: "@scope/pkg@1.0.0" }), exec, {});
  assert(res.ready);
  assertStringIncludes(cap.cmd ?? "", "npm view '@scope/pkg@1.0.0' version");
});

test("probeOnce github-check: parses gh api JSON and requires success", async () => {
  const cap: { cmd?: string } = {};
  const exec = stubExec({
    command: { code: 0, stdout: JSON.stringify({ check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] }), stderr: "" },
    capture: cap,
  });
  const res = await probeOnce(parseProbe({ kind: "github-check", target: "o/r@main" }), exec, {});
  assert(res.ready);
  assertStringIncludes(cap.cmd ?? "", "repos/o/r/commits/main/check-runs");
});

test("probeOnce github-check: a failed gh api call is not-ready (never throws)", async () => {
  const exec = stubExec({ command: { code: 1, stdout: "", stderr: "not found" } });
  const res = await probeOnce(parseProbe({ kind: "github-check", target: "o/r@main" }), exec, {});
  assert(!res.ready);
});

// ── parseProbe: pr kind (ADR 0005 §2 — owner/repo#N target + validated prState) ──────────────────
test("parseProbe: accepts an owner/repo#N pr probe and defaults onTimeout to escalate (timeout → escalate)", () => {
  const p = parseProbe({ kind: "pr", target: "nanobpm/nano-workforce#377" });
  assertEquals(p.kind, "pr");
  assertEquals(p.onTimeout, "escalate");
});

test("parseProbe: a pr probe whose target carries no numeric PR id throws (never resolvable)", () => {
  assertThrows(() => parseProbe({ kind: "pr", target: "nanobpm/nano-workforce" }), Error, "owner/repo#<number>");
});

test("parseProbe: a pr probe with an unknown match.prState throws (mistyped state fails loudly)", () => {
  assertThrows(
    () => parseProbe({ kind: "pr", target: "o/r#1", match: { prState: "landed" } }),
    Error,
    "invalid match.prState",
  );
});

test("parseProbe: a valid pr probe round-trips its prState", () => {
  const p = parseProbe({ kind: "pr", target: "o/r#12", match: { prState: "mergeable" } });
  assertEquals(p.match?.prState, "mergeable");
});

// ── #856: a PR URL is a valid pr target — the agent contract allows "a URL or owner/repo#N" ──────────
// Field incident (the engine host, graph 5e36636255ab): an agent returned its `pr` as a GitHub URL — explicitly
// allowed by the injected agent contract — the converge-merge connector accepted it (canonical
// `parsePr`), but the downstream `wait[pr merged]` probe threw at parse (a second, stricter PR regex)
// and the job incidented with no retries.
test("#856 parseProbe: a PR URL target parses (same shapes as the canonical parsePr)", () => {
  const p = parseProbe({ kind: "pr", target: "https://github.com/nanobpm/nano-supervisor/pull/32", match: { prState: "merged" } });
  assertEquals(p.kind, "pr");
});

test("#856 probeOnce pr: a PR URL target reads the right repo + number", async () => {
  const cap: { cmd?: string } = {};
  const exec = stubExec({ command: { code: 0, stdout: JSON.stringify({ state: "MERGED", mergedAt: "2026-01-01T00:00:00Z" }), stderr: "" }, capture: cap });
  const p = parseProbe({ kind: "pr", target: "https://github.com/nanobpm/nano-supervisor/pull/32", match: { prState: "merged" } });
  await probeOnce(p, exec, {});
  assertStringIncludes(cap.cmd ?? "", "gh pr view '32'");
  assertStringIncludes(cap.cmd ?? "", "--repo 'nanobpm/nano-supervisor'");
});

test("#856 parsePrTarget agrees with the canonical parsePr on every PR shape (no second PR-shape grammar)", () => {
  const cases = ["o/r#12", "https://github.com/o/r/pull/12", "github.com/o/r/pull/12", " o/r#12 ", "o/r@12", "o/r", "#12", "o/r/pull/12"];
  for (const c of cases) {
    const canon = parsePr(c);
    assertEquals(parsePrTarget(c), canon ? { repo: canon.repo, number: String(canon.number) } : null, c);
  }
});

// ── PR #957 review round 3: the readiness `pr` path normalises events too ────────────────────────
//
// The `gh pr view` rollup omits `event`, so before this fix the readiness path grouped by name alone
// and a green `push` run hid a red required `pull_request` run of the same name — `checks-green`
// reported ready while the PR run was red. `probeOnce` now enriches the rollup through the injected
// executor (shared transport logic with the merge loop) before parsing.

test("#957 probeOnce pr checks-green: a green push run never hides a red pull_request run of the same name", async () => {
  const head = "5fbd262a28987d647621da324bf1a7855a8da500";
  // The `gh pr view` payload: two same-named runs, NO event on either (the CLI exporter omits it).
  const prView = {
    state: "OPEN",
    mergedAt: null,
    mergeStateStatus: "CLEAN",
    isDraft: false,
    headRefOid: head,
    mergeCommit: null,
    statusCheckRollup: [
      { name: "build", conclusion: "FAILURE", status: "COMPLETED", startedAt: "2026-11-12T00:30:00Z", completedAt: "2026-11-12T00:41:34Z" },
      { name: "build", conclusion: "SUCCESS", status: "COMPLETED", startedAt: "2026-11-12T00:41:30Z", completedAt: "2026-11-12T00:41:38Z" },
    ],
  };
  // The GraphQL event read, keyed by the SAME head, joining by (name, startedAt).
  const events = {
    data: {
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  oid: head,
                  statusCheckRollup: {
                    contexts: {
                      nodes: [
                        { __typename: "CheckRun", databaseId: 1001, name: "build", startedAt: "2026-11-12T00:30:00Z", checkSuite: { workflowRun: { event: "pull_request" } } },
                        { __typename: "CheckRun", databaseId: 1002, name: "build", startedAt: "2026-11-12T00:41:30Z", checkSuite: { workflowRun: { event: "push" } } },
                      ],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  };
  const exec: ProbeExec = {
    async httpGet() {
      return { status: 0, body: "" };
    },
    async run(command) {
      // Route the two reads by shape: the GraphQL call carries `api graphql`, the rollup read `pr view`.
      if (command.includes("api") && command.includes("graphql")) return { code: 0, stdout: JSON.stringify(events), stderr: "" };
      return { code: 0, stdout: JSON.stringify(prView), stderr: "" };
    },
  };
  const p = parseProbe({ kind: "pr", target: "o/r#12", match: { prState: "checks-green" } });
  const res = await probeOnce(p, exec, {});
  assertEquals(res.ready, false, "the red pull_request run survives event normalisation — checks-green is NOT ready");
  assertStringIncludes(res.detail, "failing");
});

test("#957 probeOnce pr checks-green: an event-enrichment failure degrades to name-only, never throws", async () => {
  const prView = {
    state: "OPEN",
    mergedAt: null,
    mergeStateStatus: "CLEAN",
    isDraft: false,
    headRefOid: "abc",
    mergeCommit: null,
    statusCheckRollup: [{ name: "build", conclusion: "SUCCESS", status: "COMPLETED", startedAt: "2026-11-12T00:41:30Z", completedAt: "2026-11-12T00:41:38Z" }],
  };
  const exec: ProbeExec = {
    async httpGet() {
      return { status: 0, body: "" };
    },
    async run(command) {
      if (command.includes("api") && command.includes("graphql")) return { code: 1, stdout: "", stderr: "boom" }; // the event read fails
      return { code: 0, stdout: JSON.stringify(prView), stderr: "" };
    },
  };
  const p = parseProbe({ kind: "pr", target: "o/r#12", match: { prState: "checks-green" } });
  const res = await probeOnce(p, exec, {});
  assertEquals(res.ready, true, "a failed event read leaves the rollup event-less — a single green run is still green");
});

// ── #857: an epic target is a CANONICAL planKey (`owner/repo#N`) — never a URL ────────────────────
// The epic probe keys off the durable lineage root (`owner/repo#N`, `parseIssue`'s `planKey` shape).
// Delegating its validation to `parsePr` (whose grammar includes GitHub PR URLs) let a URL pass the
// epic check; `probeOnce` then queried `/lineage?root=<the URL>`, which matches no lineage root, so
// the probe could only time out instead of failing loudly at submission. Epic targets stay
// canonical-key-only; URLs are a `pr`-kind-only shape.
test("#857 parseProbe: an epic probe REJECTS a GitHub PR URL target (a planKey is owner/repo#N, never a URL)", () => {
  assertThrows(
    () => parseProbe({ kind: "epic", target: "https://github.com/nanobpm/nano-ide/pull/488", match: { epicState: "merged" } }),
    Error,
    "planKey",
  );
});

test("#857 parseProbe: an epic probe REJECTS an issue-URL target too (only the canonical key shape)", () => {
  assertThrows(
    () => parseProbe({ kind: "epic", target: "https://github.com/nanobpm/nano-ide/issues/488", match: { epicState: "merged" } }),
    Error,
    "planKey",
  );
});

test("#857 parseProbe: an epic probe still accepts the canonical owner/repo#N planKey", () => {
  const p = parseProbe({ kind: "epic", target: "nanobpm/nano-ide#488", match: { epicState: "merged" } });
  assertEquals(p.kind, "epic");
});

test("#857 probeOnce epic: the lineage read is keyed by the CANONICAL planKey even when the target is padded", async () => {
  // probeOnce must query `/lineage?root=<owner/repo#N>` — the shape lineage roots are stored under —
  // derived from the parsed key, not the raw target string, so a padded/oddly-cased literal cannot
  // silently miss every lineage thread and burn the whole wait budget as a timeout.
  const capture: { url?: string } = {};
  const exec: ProbeExec = {
    async httpGet(url) {
      capture.url = url;
      return { status: 200, body: JSON.stringify({ items: [{ rootRequestKey: "o/r#7", stage: "merged", active: false, prCount: 1 }], page: { totalItems: 1 } }) };
    },
    async run() {
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const r = await probeOnce(parseProbe({ kind: "epic", target: " o/r#7 " }), exec, { NANO_WORKFORCE_BASE_URL: "http://host:3000" });
  assert(r.ready, "a fully-merged epic goes green");
  assertStringIncludes(capture.url ?? "", "/app/api/lineage?root=o%2Fr%237");
});

// ── #857 review: parsePlanKey must FAIL CLOSED on URL-shaped / multi-slash impersonators ──────────
// `pr.prKey === target.trim()` only proves the value ROUND-TRIPS through `parsePr`; the shorthand
// branch's repo capture admits extra `/`, so a URL-shaped value round-trips to an identical prKey and
// was wrongly accepted as a canonical planKey (the epic probe then queried it as a lineage root and
// could only time out). The discriminator must require EXACTLY `owner/repo` (one slash).
test("#857 parsePlanKey: REJECTS a URL-shaped value that round-trips through parsePr (https://example.com/o/r#7)", () => {
  // The exact advisory case: not github.com, but the shorthand branch still parses it (extra `/` in
  // the repo capture) and `prKey === target` held — so it slipped past the old discriminator.
  assertEquals(parsePlanKey("https://example.com/o/r#7"), null);
});

test("#857 parsePlanKey: REJECTS a scheme-relative URL-shaped value (//host/o/r#7)", () => {
  assertEquals(parsePlanKey("//host/o/r#7"), null);
});

test("#857 parsePlanKey: REJECTS a multi-slash path that is not owner/repo (a/b/c#9)", () => {
  assertEquals(parsePlanKey("a/b/c#9"), null);
});

test("#857 parsePlanKey: still REJECTS a real GitHub PR URL (prKey never equals the URL)", () => {
  assertEquals(parsePlanKey("https://github.com/o/r/pull/7"), null);
});

test("#857 parsePlanKey: still ACCEPTS the canonical owner/repo#N key (exactly one slash)", () => {
  assertEquals(parsePlanKey("owner/repo#7"), { planKey: "owner/repo#7" });
});

test("#857 parsePlanKey: still ACCEPTS a repo literally named github.com (owner/github.com#42 — one slash)", () => {
  // Regression guard: the discriminator keys on the slash COUNT, not the host substring, so the
  // legitimate `owner/github.com#42` shorthand (which `parseIssue`/`parsePr` deliberately allow) is
  // not collateral damage.
  assertEquals(parsePlanKey("owner/github.com#42"), { planKey: "owner/github.com#42" });
});

// ── #570: a fact-bound pr/epic target DISPATCHES (late-binding), a malformed literal still fails ──
test("parseProbe: a FACT-BOUND pr target (`<node>.<fact>`) parses (resolved at dispatch, not a literal here) — #570", () => {
  // The documented canonical `agent → converge-merge → wait[pr merged]` shape wires the wait's
  // `target` to the upstream node's emitted `pr` fact (`open.pr`). It is NOT an `owner/repo#N`
  // literal at parse/dispatch time — the compiler rewrites it to the OBSERVED PR — so parseProbe must
  // accept it (WITH the delivery-graph opt-in) rather than throw and abort the whole dispatch.
  const p = parseProbe({ kind: "pr", target: "open.pr", match: { prState: "merged" } }, { allowLateBoundTarget: true });
  assertEquals(p.kind, "pr");
  assertEquals(p.target, "open.pr");
});

test("parseProbe: a fact-bound pr target is REJECTED without the delivery-graph opt-in (non-delivery-graph surfaces have no resolver, must fail loudly at submit)", () => {
  // `app/featureReadiness.ts` parses probes with NO late-binding compiler rewrite, so a fact-ref
  // target there could never resolve. Default-off keeps the loud submit-time failure (Copilot #572).
  assertThrows(() => parseProbe({ kind: "pr", target: "open.pr", match: { prState: "merged" } }), Error, "owner/repo#<number>");
});

test("parseProbe: a genuinely malformed (dot-free) pr literal still throws — #570 keeps the loud failure", () => {
  assertThrows(() => parseProbe({ kind: "pr", target: "foo" }), Error, "owner/repo#<number>");
});

test("isFactRefTarget: distinguishes a `<node>.<fact>` reference from a literal handle", () => {
  assert(isFactRefTarget("open.pr"), "a dotted, hash-free ref is a fact reference");
  assert(isFactRefTarget("converge-merge.mergedSha"), "a hyphenated node id with a fact");
  assert(!isFactRefTarget("nanobpm/nano-workforce#377"), "a literal PR handle carries a #number");
  assert(!isFactRefTarget("foo"), "a dot-free bare word is not a fact reference");
  assert(!isFactRefTarget("open."), "a trailing dot is not a fact reference");
  assert(!isFactRefTarget(".pr"), "a leading dot is not a fact reference");
});

// ── parseProbe: epic kind (#568 — planKey target + validated epicState) ───────────────────────────
test("parseProbe: accepts an owner/repo#NN epic probe (keyed by planKey) and defaults onTimeout to escalate", () => {
  const p = parseProbe({ kind: "epic", target: "nanobpm/nano-ide#488", match: { epicState: "merged" } });
  assertEquals(p.kind, "epic");
  assertEquals(p.onTimeout, "escalate");
  assertEquals(p.match?.epicState, "merged");
});

test("parseProbe: an epic probe whose target is no planKey throws (never resolvable)", () => {
  assertThrows(() => parseProbe({ kind: "epic", target: "nanobpm/nano-ide" }), Error, "planKey");
});

test("parseProbe: an epic probe with an unknown match.epicState throws (mistyped state fails loudly)", () => {
  assertThrows(
    () => parseProbe({ kind: "epic", target: "o/r#1", match: { epicState: "landed" } }),
    Error,
    "invalid match.epicState",
  );
});

test("parseProbe: a FACT-BOUND epic target parses WITH the delivery-graph opt-in (late-binding, same as pr)", () => {
  const p = parseProbe({ kind: "epic", target: "plan.epic" }, { allowLateBoundTarget: true });
  assertEquals(p.target, "plan.epic");
});

test("parseProbe: a fact-bound epic target is REJECTED without the delivery-graph opt-in (fails loudly at submit)", () => {
  assertThrows(() => parseProbe({ kind: "epic", target: "plan.epic" }), Error, "planKey");
});

// ── matchEpic (pure — operates on an already-fetched epic observation) ────────────────────────────
function epicObs(over: Partial<EpicObservation> = {}): EpicObservation {
  return { present: true, stage: "converging", active: true, prCount: 3, kind: "", ...over };
}

test("matchEpic: green once the epic settles on a fully-merged aggregate, binding prCount", () => {
  const r = matchEpic({ epicState: "merged" }, epicObs({ stage: "merged", active: false, prCount: 5 }));
  assert(r.ready, "a fully-merged epic is ready");
  assertEquals(r.bind?.prCount, "5");
});

test("matchEpic: not-ready while the epic is still in flight", () => {
  const r = matchEpic({ epicState: "merged" }, epicObs({ stage: "converging", active: true }));
  assert(!r.ready, "an in-flight epic is not ready");
});

test("matchEpic: a failed/abandoned epic is NOT ready (routes via onTimeout, never a false-green)", () => {
  // A settled-but-not-merged epic (abandoned/resolved) never reports ready, so the bounded wait routes
  // to onTimeout rather than hanging OR falsely proceeding — issue #568 acceptance.
  for (const stage of ["abandoned", "resolved", "converged"]) {
    const r = matchEpic({ epicState: "merged" }, epicObs({ stage, active: false }));
    assert(!r.ready, `a '${stage}' epic must not be ready`);
    assertStringIncludes(r.detail, "onTimeout");
  }
});

test("matchEpic: an as-yet-unobserved planKey is not ready (keep waiting)", () => {
  const r = matchEpic(undefined, { present: false, stage: "", active: false, prCount: 0, kind: "" });
  assert(!r.ready);
});

test("parseEpicLineage: reads the matching thread from a `/lineage?root=` response", () => {
  const payload = { items: [{ rootRequestKey: "o/r#7", stage: "merged", active: false, prCount: 4 }], page: { totalItems: 1 } };
  const obs = parseEpicLineage(payload, "o/r#7");
  assertEquals(obs, { present: true, stage: "merged", active: false, prCount: 4, kind: "" });
});

test("parseEpicLineage: an unknown/empty root yields an absent observation (not ready, no throw)", () => {
  assertEquals(parseEpicLineage({ items: [], page: { totalItems: 0 } }, "o/r#9"), { present: false, stage: "", active: false, prCount: 0, kind: "" });
  assertEquals(parseEpicLineage("garbage", "o/r#9"), { present: false, stage: "", active: false, prCount: 0, kind: "" });
});

test("epicLineageUrl: builds the app lineage read-model URL from the base + planKey", () => {
  assertEquals(epicLineageUrl("o/r#12", "http://host:3000/"), "http://host:3000/app/api/lineage?root=o%2Fr%2312");
});

test("probeOnce: an epic probe reads the app lineage endpoint and goes green when fully merged", async () => {
  const capture: { url?: string } = {};
  const exec: ProbeExec = {
    async httpGet(url) {
      capture.url = url;
      return { status: 200, body: JSON.stringify({ items: [{ rootRequestKey: "o/r#7", stage: "merged", active: false, prCount: 2 }], page: { totalItems: 1 } }) };
    },
    async run() {
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const probe = parseProbe({ kind: "epic", target: "o/r#7" });
  const r = await probeOnce(probe, exec, { NANO_WORKFORCE_BASE_URL: "http://host:3000" });
  assert(r.ready, "a fully-merged epic goes green");
  assertStringIncludes(capture.url ?? "", "/app/api/lineage?root=o%2Fr%237");
});

test("probeOnce: an epic probe stays not-ready on a non-2xx lineage read (transient → keep waiting)", async () => {
  const exec: ProbeExec = {
    async httpGet() {
      return { status: 503, body: "" };
    },
    async run() {
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const r = await probeOnce(parseProbe({ kind: "epic", target: "o/r#7" }), exec, {});
  assert(!r.ready, "a failed read is not ready, never a throw");
});

// ── matchPr (pure — operates on an already-fetched PR observation) ────────────────────────────────
function prObs(over: Partial<PrObservation> = {}): PrObservation {
  return {
    merged: false,
    state: "open",
    mergeStateStatus: "UNKNOWN",
    failingChecks: 0,
    failingCheckNames: [],
    totalChecks: 0,
    presentCheckNames: [],
    pendingCheckNames: [],
    checkGateConclusions: {},
    isDraft: false,
    headRefOid: "abc123",
    mergedSha: null,
    pendingChecks: 0,
    mergeQueueEntry: null,
    ...over,
  };
}

test("matchPr: prState 'ready' is the draft→ready transition (a non-draft PR is ready)", () => {
  assert(!matchPr({ prState: "ready" }, prObs({ isDraft: true })).ready);
  assert(matchPr({ prState: "ready" }, prObs({ isDraft: false })).ready);
});

test("matchPr: prState 'merged' waits for the merge and binds mergedSha (mirrors resolvedArtifact)", () => {
  assert(!matchPr({ prState: "merged" }, prObs({ merged: false })).ready);
  const res = matchPr({ prState: "merged" }, prObs({ merged: true, state: "merged", mergedSha: "deadbeef" }));
  assert(res.ready);
  assertEquals(res.bind?.mergedSha, "deadbeef");
});

test("matchPr: 'merged' is the default when no prState is declared", () => {
  assert(!matchPr(undefined, prObs({ merged: false })).ready);
  assert(matchPr(undefined, prObs({ merged: true, state: "merged" })).ready);
});

test("matchPr: prState 'mergeable' reuses classifyMergeability (CLEAN is ready, BLOCKED is not)", () => {
  assert(matchPr({ prState: "mergeable" }, prObs({ mergeStateStatus: "CLEAN" })).ready);
  assert(!matchPr({ prState: "mergeable" }, prObs({ mergeStateStatus: "BLOCKED", failingChecks: 1 })).ready);
});

test("matchPr: prState 'checks-green' needs a present, non-failing, non-pending head run", () => {
  assert(matchPr({ prState: "checks-green" }, prObs({ totalChecks: 2, failingChecks: 0 })).ready);
  assert(!matchPr({ prState: "checks-green" }, prObs({ totalChecks: 2, failingChecks: 1 })).ready);
  assert(!matchPr({ prState: "checks-green" }, prObs({ totalChecks: 0, failingChecks: 0 })).ready);
  // A run still queued/in-progress (no failing conclusion yet) must NOT read as green.
  assert(!matchPr({ prState: "checks-green" }, prObs({ totalChecks: 2, failingChecks: 0, pendingChecks: 1 })).ready);
  // token mode (checks unenumerable, totalChecks < 0) stays conservative — never falsely green.
  assert(!matchPr({ prState: "checks-green" }, prObs({ totalChecks: -1, failingChecks: -1 })).ready);
});

test("matchPr: a not-yet-satisfied state is not-ready — the bounded gate keeps waiting → timeout escalates", () => {
  // Every un-reached state resolves to ready:false, which is exactly what the engine timer arm bounds
  // (onTimeout defaults to 'escalate'): a PR that never lands is never falsely resolved.
  assert(!matchPr({ prState: "merged" }, prObs({ merged: false })).ready);
  assert(!matchPr({ prState: "ready" }, prObs({ isDraft: true })).ready);
  assert(!matchPr({ prState: "checks-green" }, prObs({ totalChecks: 1, failingChecks: 1 })).ready);
});

// ── parsePrView + probeOnce pr dispatch (injected exec — no I/O) ─────────────────────────────────
test("parsePrView: reduces a gh pr view payload and collapses the check rollup", () => {
  const obs = parsePrView({
    state: "OPEN",
    mergeStateStatus: "clean",
    isDraft: false,
    headRefOid: "sha1",
    statusCheckRollup: [
      { name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
    ],
  });
  assertEquals(obs.merged, false);
  assertEquals(obs.mergeStateStatus, "CLEAN");
  assertEquals(obs.totalChecks, 2);
  assertEquals(obs.failingCheckNames, ["lint"]);
});

test("parsePrView: an in-flight run is counted as pending (so checks-green stays not-green)", () => {
  const obs = parsePrView({
    state: "OPEN",
    statusCheckRollup: [
      { name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "e2e", status: "IN_PROGRESS" },
    ],
  });
  assertEquals(obs.failingChecks, 0);
  assertEquals(obs.pendingChecks, 1);
  assert(!matchPr({ prState: "checks-green" }, obs).ready);
});

test("parsePrView: a merged PR carries its merge commit oid", () => {
  const obs = parsePrView({ state: "MERGED", mergedAt: "2026-08-20T00:00:00Z", mergeCommit: { oid: "cafe" } });
  assertEquals(obs.merged, true);
  assertEquals(obs.state, "merged");
  assertEquals(obs.mergedSha, "cafe");
});

test("parsePrView: a garbled payload degrades to an all-open, no-checks observation (never throws)", () => {
  const obs = parsePrView(null);
  assertEquals(obs.merged, false);
  assertEquals(obs.totalChecks, 0);
});

test("probeOnce pr: builds a quoted `gh pr view` command and matches merged, binding mergedSha", async () => {
  const cap: { cmd?: string } = {};
  const exec = stubExec({
    command: { code: 0, stdout: JSON.stringify({ state: "MERGED", mergeCommit: { oid: "abc" } }), stderr: "" },
    capture: cap,
  });
  const res = await probeOnce(parseProbe({ kind: "pr", target: "nanobpm/nano-workforce#377" }), exec, {});
  assert(res.ready);
  assertEquals(res.bind?.mergedSha, "abc");
  assertStringIncludes(cap.cmd ?? "", "gh pr view '377' --repo 'nanobpm/nano-workforce'");
});

test("probeOnce pr: a failed gh pr view call is not-ready (never throws)", async () => {
  const exec = stubExec({ command: { code: 1, stdout: "", stderr: "no pr" } });
  const res = await probeOnce(parseProbe({ kind: "pr", target: "o/r#1" }), exec, {});
  assert(!res.ready);
});

test("parsePrTarget: parses owner/repo#N, rejects @N and a bare repo", () => {
  assertEquals(parsePrTarget("o/r#12"), { repo: "o/r", number: "12" });
  // `@N` is deliberately NOT a PR handle — it's the repo-ref syntax, so it must not parse as a PR.
  assertEquals(parsePrTarget("o/r@34"), null);
  assertEquals(parsePrTarget("o/r"), null);
});

test("prViewCommand: single-quote-escapes its args", () => {
  assertStringIncludes(prViewCommand("o/r", "9"), "gh pr view '9' --repo 'o/r'");
});

// ── backoff + poll normalisation ──────────────────────────────────────────────────────────────
test("normalizePoll: fills defaults and clamps everyMs to the ceiling", () => {
  const d = normalizePoll(undefined);
  assertEquals(d.everyMs, DEFAULT_EVERY_MS);
  assertEquals(d.timeoutMs, DEFAULT_TIMEOUT_MS);
  assertEquals(d.backoff, "exponential");
  assertEquals(normalizePoll({ everyMs: 10 * 60_000 }).everyMs, MAX_EVERY_MS);
});

test("nextDelay: fixed returns everyMs; exponential doubles and clamps", () => {
  const fixed = normalizePoll({ everyMs: 1000, backoff: "fixed" });
  assertEquals(nextDelay(1, fixed), 1000);
  assertEquals(nextDelay(5, fixed), 1000);
  const exp = normalizePoll({ everyMs: 1000, backoff: "exponential" });
  assertEquals(nextDelay(1, exp), 1000);
  assertEquals(nextDelay(3, exp), 4000);
  assertEquals(nextDelay(30, exp), MAX_EVERY_MS);
});

// ── timeout derivation ────────────────────────────────────────────────────────────────────────
test("msToIsoDuration: rounds up to whole seconds, never zero", () => {
  assertEquals(msToIsoDuration(1000), "PT1S");
  assertEquals(msToIsoDuration(1500), "PT2S");
  assertEquals(msToIsoDuration(1), "PT1S");
});

test("readinessTimeout: derives from poll.timeoutMs, else the env default, else PT30M", () => {
  assertEquals(readinessTimeout(parseProbe({ kind: "http", target: "x", poll: { timeoutMs: 60000 } }), {}), "PT60S");
  assertEquals(readinessTimeout(parseProbe({ kind: "http", target: "x" }), {}), "PT30M");
  assertEquals(
    readinessTimeout(parseProbe({ kind: "http", target: "x" }), { NANO_READINESS_POLL_TIMEOUT: "PT5M" }),
    "PT5M",
  );
});

test("readinessTimeoutMs: the ms twin of readinessTimeout — same precedence, no drift with the gate timer", () => {
  // Declared budget is taken verbatim in ms (the gate rounds it up to whole seconds for its ISO timer).
  assertEquals(readinessTimeoutMs(parseProbe({ kind: "http", target: "x", poll: { timeoutMs: 60000 } }), {}), 60000);
  // Omitted + no env → the built-in default (30m), matching readinessTimeout's PT30M.
  assertEquals(readinessTimeoutMs(parseProbe({ kind: "http", target: "x" }), {}), 1_800_000);
  // Omitted + env → the env budget in ms. Regression: this used to fall back to the hard-coded 30m,
  // stranding the worker while the gate timer waited the full env budget.
  assertEquals(
    readinessTimeoutMs(parseProbe({ kind: "http", target: "x" }), { NANO_READINESS_POLL_TIMEOUT: "PT2H" }),
    7_200_000,
  );
});


test("readinessPollEvery: derives the engine retry cadence from descriptor/env/default with clamp", () => {
  assertEquals(readinessPollEvery(parseProbe({ kind: "http", target: "x", poll: { everyMs: 1500 } }), {}), "PT2S");
  assertEquals(readinessPollEvery(parseProbe({ kind: "http", target: "x" }), { NANO_READINESS_POLL_EVERY_MS: "2500" }), "PT3S");
  assertEquals(readinessPollEvery(parseProbe({ kind: "http", target: "x", poll: { everyMs: MAX_EVERY_MS + 1 } }), {}), msToIsoDuration(MAX_EVERY_MS));
  assertEquals(readinessPollEvery(parseProbe({ kind: "http", target: "x" }), { NANO_READINESS_POLL_EVERY_MS: "bad" }), msToIsoDuration(DEFAULT_EVERY_MS));
});

test("probeBudgetMs: prefers the seeded probeTimeout (the gate timer's bound), falling back to the env twin", () => {
  const probe = parseProbe({ kind: "http", target: "x" });
  // The seeded probeTimeout wins over the ambient env — binding worker and engine to ONE per-instance
  // value: a stale env can't shorten the worker while the engine timer waits the seeded budget.
  assertEquals(probeBudgetMs("PT45M", probe, { NANO_READINESS_POLL_TIMEOUT: "PT1M" }), 2_700_000);
  // Absent/blank probeTimeout → fall back to the env-derived twin (readinessTimeoutMs).
  assertEquals(probeBudgetMs(undefined, probe, { NANO_READINESS_POLL_TIMEOUT: "PT2H" }), 7_200_000);
  assertEquals(probeBudgetMs("   ", probe, {}), 1_800_000);
  // A malformed seeded value degrades to the built-in default (30m), matching isoDurationToMs.
  assertEquals(probeBudgetMs("nonsense", probe, { NANO_READINESS_POLL_TIMEOUT: "PT1M" }), 1_800_000);
});

// ── repo/ref parse + redaction ──────────────────────────────────────────────────────────────
test("isUrlShaped: tolerates XML-attribute whitespace (TAB/LF/CR/space) between the scheme and `//` — `https:\\t//host` still classifies as a URL so its credential is redacted, not passed through as a non-URL (#778 review — thread readiness.ts:1191)", () => {
  assert(isUrlShaped("https://host"), "a plain URL");
  assert(isUrlShaped("//host"), "scheme-relative");
  assert(isUrlShaped("  https://host"), "leading whitespace (trimmed first)");
  // The XML-valid whitespace `stripXmlInvalidChars` keeps must not break the scheme→authority match:
  assert(isUrlShaped("https:\t//user:pass@host"), "TAB between scheme and //");
  assert(isUrlShaped("https:\n//host"), "LF between scheme and //");
  assert(isUrlShaped("https:\r//host"), "CR between scheme and //");
  assert(isUrlShaped("https:  //host"), "spaces between scheme and //");
  // A plain routing token / non-URL is still NOT url-shaped.
  assert(!isUrlShaped("senior:feature"), "a plain job-type token is not url-shaped");
  assert(!isUrlShaped("owner/repo#1"), "a PR ref is not url-shaped");
});

test("parseRepoRef: splits owner/repo@ref and defaults the ref to HEAD", () => {
  assertEquals(parseRepoRef("o/r@abc123"), { repo: "o/r", ref: "abc123" });
  assertEquals(parseRepoRef("o/r"), { repo: "o/r", ref: "HEAD" });
});

test("redactString/redactTarget: strip userinfo and query (a token often rides either)", () => {
  assertEquals(redactString("https://user:pass@host/path?token=abc"), "https://***@host/path?***");
  assertStringIncludes(redactTarget(parseProbe({ kind: "http", target: "https://h/p?tok=s3cr3t" })), "?***");
  const t = redactTarget(parseProbe({ kind: "http", target: "https://h/p?tok=s3cr3t" }));
  assert(!t.includes("s3cr3t"), "the secret must not survive redaction");
});

test("redactString: a `//user:pass@` userinfo that embeds a raw line break is still stripped (newline-safe)", () => {
  // The userinfo class is `[^/@]` (NOT `[^/@\s]`): a CR/LF smuggled inside the userinfo must not
  // break the `//…@` match and leave the credential tail visible.
  const r = redactString("https://user:pa\nss@host/path");
  assert(!r.includes("ss@host") && !r.includes("user:pa"), "the newline-split userinfo is redacted");
  assertStringIncludes(r, "//***@");
});

test("redactString: a `//user:pass@` userinfo that embeds a raw TAB is still stripped (tab-safe)", () => {
  // A TAB is a VALID XML character `stripXmlInvalidChars` does not remove, so an earlier `[^/@ \t]`
  // userinfo class (excluding TAB) let `https://user:pa\tss@host` split before the `@` — leaving
  // `ss@host` visible in the display artifact. The class is now `[^/@]` (issue #778 review).
  const r = redactString("https://user:pa\tss@host/path?token=s3cr3t");
  assert(!r.includes("ss@host") && !r.includes("user:pa"), "the tab-split userinfo is redacted");
  assert(!r.includes("s3cr3t"), "the query token is redacted");
  assertStringIncludes(r, "//***@");
});

test("redactString: a `//user:secret pass@` userinfo that embeds a literal SPACE is still stripped (space-safe)", () => {
  // An earlier `[^/@ ]` class bounded the userinfo at a SPACE to avoid over-matching prose, but that let
  // a malformed but operator-authored `https://user:secret pass@host` leave `user:secret` visible in the
  // display artifact. The class is now `[^/@]` (space-tolerant), so the whole userinfo through the `@`
  // collapses; the RAW value still reaches runtime unmodified (issue #778 review — thread readiness.ts:1177).
  const r = redactString("https://user:secret pass@host/path?token=s3cr3t");
  assert(!r.includes("secret") && !r.includes("user:"), `the space-split userinfo is redacted: ${r}`);
  assert(!r.includes("s3cr3t"), "the query token is redacted");
  assertStringIncludes(r, "//***@");
});

test("redactString: userinfo carrying MULTIPLE raw `@` collapses the WHOLE authority credential, not just the prefix (multi-@ suffix-leak, #778 review — thread readiness.ts:1175)", () => {
  // Per RFC 3986 the userinfo runs to the LAST `@` before the authority's path. An earlier `[^/@]*@`
  // span stopped at the FIRST `@`, so `https://user:pass@ss@host` rendered as `https://***@ss@host` —
  // leaking `ss@host`, the userinfo suffix, into the display artifact. The class is now `[^/]` so the
  // span reaches the final `@` and the entire credential authority collapses to `//***@` (leaving the
  // real host `host`).
  const r = redactString("https://user:pass@ss@host/path?token=s3cr3t");
  assert(!r.includes("ss@host"), `the multi-@ userinfo suffix must not leak: ${r}`);
  assert(!r.includes("user:pass"), "the userinfo prefix is redacted");
  assert(!r.includes("s3cr3t"), "the query token is redacted");
  assertStringIncludes(r, "//***@host");
});

test("redactString: a `?query`/`#fragment` value containing a literal `@` does NOT let the userinfo span cross the delimiter and leak the tail (#778 review — thread readiness.ts:1199)", () => {
  // `//host?token=secret@tail` has NO userinfo — the `@` sits INSIDE the query. An unbounded `[^/]*@`
  // userinfo class consumed the `?` marker (`//host?token=secret@` → `//***@`), so the follow-on
  // query strip found no `?` and left `tail` visible. Bounding the userinfo class before `?`/`#`
  // (`[^/?#]*@`) keeps the `?` in place so the whole `?query` (incl. the `@tail`) is redacted.
  const r = redactString("https://host?token=secret@tail");
  assert(!r.includes("tail"), `the query tail past the @ must not leak: ${r}`);
  assert(!r.includes("secret"), "the query token is redacted");
  assertEquals(r, "https://host?***");
  // A GENUINE userinfo credential still collapses AND its query is still stripped.
  const c = redactString("https://user:pass@host?token=s3cr3t@x");
  assert(!c.includes("user:pass") && !c.includes("s3cr3t"), `userinfo + query both redacted: ${c}`);
  assertEquals(c, "https://***@host?***");
});

test("redactTarget: a command target is never logged — only the kind + a fixed placeholder", () => {
  const ct = redactTarget(parseProbe({ kind: "command", target: "curl -H 'Authorization: Bearer s3cr3t' https://h/p" }));
  assertEquals(ct, "command:<redacted>");
  assert(!ct.includes("s3cr3t"), "an arbitrary shell snippet's secrets must never survive to a log line");
});

// ── default ProbeExec: every attempt is bounded (a stuck probe can never hang the worker) ─────
test("defaultProbeExec.run: a command that outlives the attempt timeout resolves bounded, non-zero", async () => {
  const exec = defaultProbeExec(50);
  const start = Date.now();
  const out = await exec.run("sleep 5", process.env);
  const elapsed = Date.now() - start;
  assert(out.code !== 0, "a killed (timed-out) command must report a non-zero exit code, i.e. not ready");
  assert(elapsed < 4000, `the attempt must resolve in bounded time, not run to completion (took ${elapsed}ms)`);
});

test("defaultProbeExec.httpGet: a hung endpoint aborts at the attempt timeout instead of hanging forever", async () => {
  const { createServer } = await import("node:http");
  const server = createServer(() => {
    /* never responds — the request hangs until the client aborts */
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    const exec = defaultProbeExec(50);
    const start = Date.now();
    await assertRejects(() => exec.httpGet(`http://127.0.0.1:${port}/`, {}));
    assert(Date.now() - start < 4000, "the fetch must abort at the attempt deadline, not hang");
  } finally {
    server.close();
  }
});

test("DEFAULT_ATTEMPT_TIMEOUT_MS is a sane bounded default", () => {
  assert(DEFAULT_ATTEMPT_TIMEOUT_MS > 0 && DEFAULT_ATTEMPT_TIMEOUT_MS <= 5 * 60_000);
});

// ── #992: an epic/`--behind` gate opens on GitHub truth (issue CLOSED as COMPLETED), not only nwf lineage ──
function epic992Exec(lineage: { status: number; body: string }, issue: { code: number; stdout: string }, calls: string[] = []): ProbeExec {
  return {
    async httpGet() {
      return lineage;
    },
    async run(command) {
      calls.push(command);
      return { code: issue.code, stdout: issue.stdout, stderr: "" };
    },
  };
}
const noLineage992 = { status: 200, body: JSON.stringify({ items: [], page: { totalItems: 0 } }) };

test("#992 probeOnce epic: a dependency issue closed COMPLETED outside nwf (no lineage) opens the gate", async () => {
  const calls: string[] = [];
  const exec = epic992Exec(noLineage992, { code: 0, stdout: JSON.stringify({ state: "CLOSED", stateReason: "COMPLETED" }) }, calls);
  const r = await probeOnce(parseProbe({ kind: "epic", target: "nanobpm/nano-bpm#1730", match: { epicState: "merged" } }), exec, {});
  assert(r.ready, "an issue closed as completed by a PR merged via Mergify/human must open the gate");
  assertStringIncludes(calls[0] ?? "", "gh issue view");
  assertStringIncludes(calls[0] ?? "", "nanobpm/nano-bpm");
});

test("#992 probeOnce epic: a lineage thread stuck non-merged still opens when GitHub says closed-completed", async () => {
  const lineage = { status: 200, body: JSON.stringify({ items: [{ rootRequestKey: "o/r#3", stage: "converging", active: true, prCount: 1 }], page: { totalItems: 1 } }) };
  const exec = epic992Exec(lineage, { code: 0, stdout: JSON.stringify({ state: "CLOSED", stateReason: "COMPLETED" }) });
  const r = await probeOnce(parseProbe({ kind: "epic", target: "o/r#3" }), exec, {});
  assert(r.ready);
  assertEquals(r.bind?.prCount, "1", "a known lineage prCount must be retained, not overwritten with 0");
});

test("#992 probeOnce epic: a known plan-fanout epic with unmerged slices stays shut even if its issue is closed", async () => {
  const lineage = { status: 200, body: JSON.stringify({ items: [{ rootRequestKey: "o/r#3", kind: "epic", stage: "converging", active: true, prCount: 3 }], page: { totalItems: 1 } }) };
  const calls: string[] = [];
  const exec = epic992Exec(lineage, { code: 0, stdout: JSON.stringify({ state: "CLOSED", stateReason: "COMPLETED" }) }, calls);
  assert(!(await probeOnce(parseProbe({ kind: "epic", target: "o/r#3" }), exec, {})).ready);
  assertEquals(calls.length, 0);
});

test("#992 probeOnce epic: a thrown lineage read reports only the error class, never the message", async () => {
  const exec: ProbeExec = {
    async httpGet() {
      throw new TypeError("fetch failed https://u:secret@host/x");
    },
    async run() {
      return { code: 1, stdout: "", stderr: "" };
    },
  };
  const r = await probeOnce(parseProbe({ kind: "epic", target: "o/r#3" }), exec, {});
  assert(!r.ready);
  assert(!r.detail.includes("secret"), r.detail);
  assertStringIncludes(r.detail, "TypeError");
});

test("#992 probeOnce epic: a thrown lineage read FAILS CLOSED — no GitHub issue-closure fallback on a blind read", async () => {
  // The fallback is only safe when lineage was READ successfully and the thread is genuinely absent
  // or non-epic there. A thrown read cannot tell "no such thread" from "a known epic whose slices are
  // unmerged", so the gate must stay shut even when GitHub reports the parent issue closed-completed.
  const calls: string[] = [];
  const exec: ProbeExec = {
    async httpGet() {
      throw new TypeError("fetch failed");
    },
    async run(command) {
      calls.push(command);
      return { code: 0, stdout: JSON.stringify({ state: "CLOSED", stateReason: "COMPLETED" }), stderr: "" };
    },
  };
  const r = await probeOnce(parseProbe({ kind: "epic", target: "o/r#3" }), exec, {});
  assert(!r.ready, "a blind lineage read must not open the gate via the GitHub fallback");
  assertEquals(calls.length, 0, "the GitHub issue read must not even be attempted");
});

test("#992 probeOnce epic: a malformed 2xx lineage envelope FAILS CLOSED — no GitHub fallback on a blind read", async () => {
  // A 2xx whose body is not the lineage list envelope (`{}`, or a body with no `items` array) cannot
  // distinguish "no such thread" from "a known epic whose slices are unmerged" — it is as blind as a
  // thrown/401 read. The GitHub issue-closure fallback must stay shut (fail closed) and the GitHub
  // read must not even be attempted.
  for (const body of ["{}", JSON.stringify({ page: { totalItems: 0 } }), "not json", ""]) {
    const calls: string[] = [];
    const exec = epic992Exec({ status: 200, body }, { code: 0, stdout: JSON.stringify({ state: "CLOSED", stateReason: "COMPLETED" }) }, calls);
    const r = await probeOnce(parseProbe({ kind: "epic", target: "o/r#3" }), exec, {});
    assert(!r.ready, `a malformed 2xx lineage body (${JSON.stringify(body)}) must fail closed, not open via the GitHub fallback`);
    assertEquals(calls.length, 0, "the GitHub issue read must not be attempted on a malformed lineage envelope");
  }
});

test("#992 probeOnce epic: a transient non-2xx lineage read (5xx) FAILS CLOSED — no GitHub fallback", async () => {
  const calls: string[] = [];
  const exec = epic992Exec({ status: 503, body: "" }, { code: 0, stdout: JSON.stringify({ state: "CLOSED", stateReason: "COMPLETED" }) }, calls);
  const r = await probeOnce(parseProbe({ kind: "epic", target: "o/r#3" }), exec, {});
  assert(!r.ready, "HTTP 503 lineage read must fail closed");
  assertStringIncludes(r.detail, "HTTP 503");
  assertEquals(calls.length, 0, "no GitHub issue read on a failed lineage read");
});

test("#1141 probeOnce epic: a permanent lineage read failure (401/404) is RAISED, never not-ready", async () => {
  for (const status of [401, 404]) {
    const calls: string[] = [];
    const exec = epic992Exec({ status, body: "" }, { code: 0, stdout: JSON.stringify({ state: "CLOSED", stateReason: "COMPLETED" }) }, calls);
    await assertRejects(() => probeOnce(parseProbe({ kind: "epic", target: "o/r#3" }), exec, {}), ProbeUnobservableError, `HTTP ${status}`);
    assertEquals(calls.length, 0, "a blind read never opens via the GitHub fallback");
  }
});

test("#1141 probeOnce epic: an in-process readLineage is used instead of the HTTP self-call", async () => {
  let httpCalls = 0;
  let root = "";
  const exec: ProbeExec = {
    async httpGet() {
      httpCalls++;
      return { status: 401, body: "" };
    },
    async run() {
      return { code: 1, stdout: "", stderr: "" };
    },
    async readLineage(r) {
      root = r;
      return { items: [{ rootRequestKey: "o/r#3", stage: "merged", active: false, prCount: 2, kind: "epic" }], page: { totalItems: 1 } };
    },
  };
  const r = await probeOnce(parseProbe({ kind: "epic", target: "o/r#3" }), exec, {});
  assert(r.ready, r.detail);
  assertEquals(root, "o/r#3");
  assertEquals(httpCalls, 0, "no HTTP self-call when the in-process read is wired");
});

const capProbe = () =>
  parseProbe({ kind: "capability", target: "github-releases:o/r", match: { package: "pkg", capabilityRef: "o/r#65" } });
const ghFails = (code: number, stderr: string): ProbeExec => ({
  async httpGet() {
    return { status: 500, body: "" };
  },
  async run() {
    return { code, stdout: "", stderr };
  },
});

test("#1141 probeOnce capability: a permanent gh failure is RAISED with the gh error", async () => {
  for (const [code, stderr] of [
    [1, "gh: Bad credentials (HTTP 401)"],
    [1, "gh: Not Found (HTTP 404)"],
    [1, "unknown flag: --slurp"],
    [4, "To get started with GitHub CLI, please run:  gh auth login"],
    [127, "sh: gh: command not found"],
  ] as const) {
    await assertRejects(() => probeOnce(capProbe(), ghFails(code, stderr), {}), ProbeUnobservableError, "capability: cannot observe target");
  }
});

test("#1141 probeOnce capability: a transient gh failure stays not-ready and says why", async () => {
  const r = await probeOnce(capProbe(), ghFails(1, "gh: API rate limit exceeded (HTTP 403)\nmore"), {});
  assert(!r.ready);
  assertStringIncludes(r.detail, "HTTP 403");
  assertStringIncludes(r.detail, "(not ready)");
});

test("#992 probeOnce epic: the lineage read authenticates with the configured NANO_PR_WEBHOOK_SECRET", async () => {
  const capture: { secret?: string } = {};
  const exec: ProbeExec = {
    async httpGet(_url, headers) {
      capture.secret = headers["x-hook-secret"];
      return { status: 200, body: JSON.stringify({ items: [{ rootRequestKey: "o/r#3", stage: "merged", active: false, prCount: 2 }], page: { totalItems: 1 } }) };
    },
    async run() {
      return { code: 1, stdout: "", stderr: "" };
    },
  };
  const r = await probeOnce(parseProbe({ kind: "epic", target: "o/r#3" }), exec, { NANO_PR_WEBHOOK_SECRET: "s3cr3t" });
  assert(r.ready, "an authenticated read of a fully-merged epic goes green");
  assertEquals(capture.secret, "s3cr3t", "the configured hook secret must be sent as x-hook-secret");
});

test("#992 probeOnce epic: no x-hook-secret header is sent when NANO_PR_WEBHOOK_SECRET is unset", async () => {
  const capture: { hasSecret?: boolean } = {};
  const exec: ProbeExec = {
    async httpGet(_url, headers) {
      capture.hasSecret = "x-hook-secret" in headers;
      return { status: 200, body: JSON.stringify({ items: [{ rootRequestKey: "o/r#3", stage: "merged", active: false, prCount: 1 }], page: { totalItems: 1 } }) };
    },
    async run() {
      return { code: 1, stdout: "", stderr: "" };
    },
  };
  const r = await probeOnce(parseProbe({ kind: "epic", target: "o/r#3" }), exec, {});
  assert(r.ready);
  assertEquals(capture.hasSecret, false, "no secret configured → no header (an empty header must not be sent)");
});

test("#992 probeOnce epic: an OPEN, NOT_PLANNED-closed, or unreadable issue keeps the gate shut", async () => {
  for (const issue of [
    { code: 0, stdout: JSON.stringify({ state: "OPEN", stateReason: "" }) },
    { code: 0, stdout: JSON.stringify({ state: "CLOSED", stateReason: "NOT_PLANNED" }) },
    { code: 1, stdout: "" },
  ]) {
    const r = await probeOnce(parseProbe({ kind: "epic", target: "o/r#3" }), epic992Exec(noLineage992, issue), {});
    assert(!r.ready, `must stay shut for ${issue.stdout || "gh failure"}`);
  }
});

test("#992 class guard: every 'work landed' probe kind accepts landing by any route, not only nwf lineage", async () => {
  // `pr` reads GitHub directly (MERGED regardless of who merged). `epic` is the only kind backed by
  // nwf's own lineage, so it must ALSO accept GitHub truth — but only once the lineage read-model
  // answered successfully with no thread (a failed read fails closed, never falls back blind). A new
  // lineage-backed "landed" kind must be added here and pass the same no-lineage check.
  const lineageBacked: readonly ProbeKind[] = ["epic"];
  const closedDone = { code: 0, stdout: JSON.stringify({ state: "CLOSED", stateReason: "COMPLETED" }) };
  for (const kind of lineageBacked) {
    const r = await probeOnce(parseProbe({ kind, target: "o/r#1" }), epic992Exec(noLineage992, closedDone), {});
    assert(r.ready, `${kind} must open on a GitHub-closed-completed target whose lineage read found no thread`);
  }
  assertEquals(matchIssueClosed({ state: "CLOSED", stateReason: "COMPLETED" }).ready, true);
  assertEquals(matchIssueClosed({ state: "closed", stateReason: "completed" }).ready, true);
  assertEquals(matchIssueClosed({ state: "CLOSED", stateReason: "NOT_PLANNED" }).ready, false);
  assertEquals(matchIssueClosed(null).ready, false);
});

// ── Issue probe (issue #997 — a first-class `issue` wait kind reading GitHub truth only) ────────

test("parseProbe: an `issue` probe accepts an owner/repo#N target and defaults issueState to completed", () => {
  const p = parseProbe({ kind: "issue", target: "nanobpm/nano-workforce#997" });
  assertEquals(p.kind, "issue");
  assertEquals(p.target, "nanobpm/nano-workforce#997");
  assertEquals(p.match?.issueState, undefined, "an omitted issueState stays undefined — matchIssue applies the completed default");
});

test("parseProbe: an `issue` probe rejects a bad target (never resolvable → fail loudly at submit)", () => {
  assertThrows(() => parseProbe({ kind: "issue", target: "not-an-issue" }), Error, "issue");
  assertThrows(() => parseProbe({ kind: "issue", target: "owner/repo" }), Error, "issue");
});

test("parseProbe: an `issue` probe rejects an unknown match.issueState (closed vocabulary)", () => {
  assertThrows(
    () => parseProbe({ kind: "issue", target: "o/r#1", match: { issueState: "landed" } }),
    Error,
    "invalid match.issueState",
  );
});

test("parseProbe: an `issue` probe accepts every declared issueState", () => {
  for (const issueState of ISSUE_CONDITIONS) {
    const p = parseProbe({ kind: "issue", target: "o/r#1", match: { issueState } });
    assertEquals(p.match?.issueState, issueState);
  }
});

test("parseProbe: a fact-bound `issue` target resolves only with the delivery-graph opt-in (like pr/epic)", () => {
  const p = parseProbe({ kind: "issue", target: "gate.issue" }, { allowLateBoundTarget: true });
  assertEquals(p.target, "gate.issue");
  assertThrows(() => parseProbe({ kind: "issue", target: "gate.issue" }), Error, "issue");
});

// ── matchIssue (pure — operates on an already-fetched `gh issue view` payload) ─────────────────

const OPEN_ISSUE = { state: "OPEN", stateReason: "", closedByPullRequestsReferences: [] };
const CLOSED_COMPLETED = { state: "CLOSED", stateReason: "COMPLETED", closedByPullRequestsReferences: [] };
const CLOSED_NOT_PLANNED = { state: "CLOSED", stateReason: "NOT_PLANNED", closedByPullRequestsReferences: [] };
const CLOSED_BY_MERGED_PR = {
  state: "CLOSED",
  stateReason: "COMPLETED",
  closedByPullRequestsReferences: [{ number: 432, state: "MERGED", url: "https://github.com/o/r/pull/432" }],
};
const CLOSED_BY_UNMERGED_PR = {
  state: "CLOSED",
  stateReason: "COMPLETED",
  closedByPullRequestsReferences: [{ number: 432, state: "OPEN", url: "https://github.com/o/r/pull/432" }],
};

test("matchIssue: issueState 'closed' is ready on any CLOSED issue, whatever the reason", () => {
  assert(!matchIssue({ issueState: "closed" }, OPEN_ISSUE).ready);
  assert(matchIssue({ issueState: "closed" }, CLOSED_COMPLETED).ready);
  assert(matchIssue({ issueState: "closed" }, CLOSED_NOT_PLANNED).ready, "a NOT_PLANNED close still counts as closed");
});

test("matchIssue: issueState 'completed' (the default) requires stateReason COMPLETED", () => {
  assert(!matchIssue({ issueState: "completed" }, OPEN_ISSUE).ready);
  assert(matchIssue({ issueState: "completed" }, CLOSED_COMPLETED).ready);
  assert(!matchIssue({ issueState: "completed" }, CLOSED_NOT_PLANNED).ready, "a NOT_PLANNED close does not count as completed");
  // `completed` is the default when no issueState is declared.
  assert(!matchIssue(undefined, OPEN_ISSUE).ready);
  assert(matchIssue(undefined, CLOSED_COMPLETED).ready);
  assert(!matchIssue(undefined, CLOSED_NOT_PLANNED).ready);
});

test("matchIssue: issueState 'closed-by-pr-merged' needs a MERGED closing PR and binds it as a pr fact", () => {
  assert(!matchIssue({ issueState: "closed-by-pr-merged" }, OPEN_ISSUE).ready);
  assert(!matchIssue({ issueState: "closed-by-pr-merged" }, CLOSED_COMPLETED).ready, "no closing PR at all → not ready");
  assert(!matchIssue({ issueState: "closed-by-pr-merged" }, CLOSED_NOT_PLANNED).ready, "NOT_PLANNED never counts");
  assert(!matchIssue({ issueState: "closed-by-pr-merged" }, CLOSED_BY_UNMERGED_PR).ready, "an unmerged closing PR does not count");
  const r = matchIssue({ issueState: "closed-by-pr-merged" }, CLOSED_BY_MERGED_PR, "o/r");
  assert(r.ready);
  assertEquals(r.bind?.closingPr, "o/r#432", "the merged closing PR is bound as a pr-typed fact for a downstream wait[pr]/agent");
});

test("matchIssue: a garbled/gh-failure-shaped payload is not ready, never a throw", () => {
  for (const bad of [null, {}, "nope", { state: 42 }]) {
    for (const issueState of ISSUE_CONDITIONS) {
      assert(!matchIssue({ issueState }, bad).ready, `${issueState} on ${JSON.stringify(bad)} must be not ready`);
    }
  }
  // A malformed references list only defeats the `closed-by-pr-merged` condition (it can never
  // confirm a merged closing PR); the plain `closed`/`completed` states still read state/reason.
  assert(!matchIssue({ issueState: "closed-by-pr-merged" }, { state: "CLOSED", stateReason: "COMPLETED", closedByPullRequestsReferences: "x" }).ready);
});

test("probeOnce issue: builds a quoted `gh issue view` command (reading closedByPullRequestsReferences) and matches", async () => {
  const capture: { cmd?: string } = {};
  const exec = stubExec({ command: { code: 0, stdout: JSON.stringify(CLOSED_BY_MERGED_PR), stderr: "" }, capture });
  const r = await probeOnce(parseProbe({ kind: "issue", target: "o/r#9", match: { issueState: "closed-by-pr-merged" } }), exec, {});
  assert(r.ready);
  assertStringIncludes(capture.cmd ?? "", "gh issue view");
  assertStringIncludes(capture.cmd ?? "", "'9'");
  assertStringIncludes(capture.cmd ?? "", "--repo 'o/r'");
  assertStringIncludes(capture.cmd ?? "", "closedByPullRequestsReferences");
  assertEquals(r.bind?.closingPr, "o/r#432");
});

test("probeOnce issue: a failed `gh issue view` is not-ready (bounded wait routes to onTimeout), never a throw", async () => {
  const exec = stubExec({ command: { code: 1, stdout: "", stderr: "boom" } });
  const r = await probeOnce(parseProbe({ kind: "issue", target: "o/r#9" }), exec, {});
  assert(!r.ready);
});

test("probeOnce issue: an OPEN issue is not ready on every issueState", async () => {
  const exec = stubExec({ command: { code: 0, stdout: JSON.stringify(OPEN_ISSUE), stderr: "" } });
  for (const issueState of ISSUE_CONDITIONS) {
    const r = await probeOnce(parseProbe({ kind: "issue", target: "o/r#9", match: { issueState } }), exec, {});
    assert(!r.ready, `${issueState} must stay not ready on an OPEN issue`);
  }
});

test("#997 issueViewCommand is the ONE issue-state reader: the epic fallback reads closedByPullRequestsReferences through the same command", async () => {
  // Derive, don't duplicate: the epic kind's #992 GitHub fallback and the new `issue` kind share
  // `issueViewCommand`, which must fetch the closing-PR references both readers consume.
  const calls: string[] = [];
  const exec = epic992Exec(noLineage992, { code: 0, stdout: JSON.stringify(CLOSED_COMPLETED) }, calls);
  const r = await probeOnce(parseProbe({ kind: "epic", target: "o/r#3" }), exec, {});
  assert(r.ready);
  assertStringIncludes(calls[0] ?? "", "closedByPullRequestsReferences");
});

// ── #1000 review: real `gh` CLI shape — closing references carry NO state, and may be cross-repo ──
const CLI_CLOSED_BY_PR = (repo: { owner: string; name: string }, number: number) => ({
  state: "CLOSED",
  stateReason: "COMPLETED",
  closedByPullRequestsReferences: [
    { id: "PR_x", number, url: `https://github.com/${repo.owner}/${repo.name}/pull/${number}`, repository: { id: "R_x", name: repo.name, owner: { id: "U_x", login: repo.owner } } },
  ],
});

function routedExec(issue: unknown, prStates: Record<string, string | null>, calls: string[]): ProbeExec {
  return {
    async httpGet() {
      return { status: 0, body: "" };
    },
    async run(command) {
      calls.push(command);
      if (command.startsWith("gh issue view")) return { code: 0, stdout: JSON.stringify(issue), stderr: "" };
      for (const [key, state] of Object.entries(prStates)) {
        const [repo, n] = key.split("#");
        if (command.includes(`'${n}' --repo '${repo}'`)) {
          return state === null ? { code: 1, stdout: "", stderr: "boom" } : { code: 0, stdout: JSON.stringify({ state }), stderr: "" };
        }
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
  };
}

test("#1000 probeOnce issue closed-by-pr-merged: fetches each closing PR's state (the CLI payload omits it)", async () => {
  const calls: string[] = [];
  const probe = parseProbe({ kind: "issue", target: "o/r#9", match: { issueState: "closed-by-pr-merged" } });
  const r = await probeOnce(probe, routedExec(CLI_CLOSED_BY_PR({ owner: "o", name: "r" }, 432), { "o/r#432": "MERGED" }, calls), {});
  assert(r.ready, r.detail);
  assertEquals(r.bind?.closingPr, "o/r#432");
  assert(calls.some((c) => c.startsWith("gh pr view '432' --repo 'o/r'")), "the PR state is read explicitly");
  const open = await probeOnce(probe, routedExec(CLI_CLOSED_BY_PR({ owner: "o", name: "r" }, 432), { "o/r#432": "OPEN" }, []), {});
  assert(!open.ready);
  const failed = await probeOnce(probe, routedExec(CLI_CLOSED_BY_PR({ owner: "o", name: "r" }, 432), { "o/r#432": null }, []), {});
  assert(!failed.ready, "a failed PR-state read is not ready, never a throw");
});

test("#1000 probeOnce issue closed-by-pr-merged: a cross-repo closing PR binds ITS repo, not the issue's", async () => {
  const calls: string[] = [];
  const probe = parseProbe({ kind: "issue", target: "acme/issues#9", match: { issueState: "closed-by-pr-merged" } });
  const r = await probeOnce(probe, routedExec(CLI_CLOSED_BY_PR({ owner: "acme", name: "code" }, 432), { "acme/code#432": "MERGED" }, calls), {});
  assert(r.ready, r.detail);
  assertEquals(r.bind?.closingPr, "acme/code#432");
  // The URL-only shape (no `repository`) also resolves the cross-repo owner.
  const urlOnly = matchIssue(
    { issueState: "closed-by-pr-merged" },
    { state: "CLOSED", stateReason: "COMPLETED", closedByPullRequestsReferences: [{ number: 5, state: "MERGED", url: "https://github.com/acme/code/pull/5" }] },
    "acme/issues",
  );
  assertEquals(urlOnly.bind?.closingPr, "acme/code#5");
});

test("#1000 parseProbe/probeOnce issue: a canonical /issues/ URL target is accepted and probed; a /pull/ URL is not", async () => {
  const p = parseProbe({ kind: "issue", target: "https://github.com/o/r/issues/9" });
  const capture: { cmd?: string } = {};
  await probeOnce(p, stubExec({ command: { code: 0, stdout: JSON.stringify(OPEN_ISSUE), stderr: "" }, capture }), {});
  assertStringIncludes(capture.cmd ?? "", "gh issue view '9' --repo 'o/r'");
  assertThrows(() => parseProbe({ kind: "issue", target: "https://github.com/o/r/pull/9" }), Error, "issue");
});

// ── blockedOn dependency read: token-only transport + fail-open (issue #1147 review) ─────────────
const depProbe = () => parseProbe({ kind: "command", target: issueStateCommand("o/r", 5), match: { stdoutIncludes: "closed" } });
const noGh: CommandResult = { code: 127, stdout: "", stderr: "gh: command not found" };

test("dependency probe: gh present → the gh result decides (no REST read)", async () => {
  const cap: { headers?: Record<string, string> } = {};
  const r = await probeOnce(depProbe(), stubExec({ command: { code: 0, stdout: "pending\n", stderr: "" }, capture: cap }), { GITHUB_TOKEN: "t" });
  assertEquals(r.ready, false);
  assertEquals(cap.headers, undefined);
});

test("dependency probe: token-only (no gh) reads a closed issue over REST → ready", async () => {
  const cap: { headers?: Record<string, string> } = {};
  const exec = stubExec({ command: noGh, http: { status: 200, body: JSON.stringify({ state: "closed" }) }, capture: cap });
  const r = await probeOnce(depProbe(), exec, { GITHUB_TOKEN: "t" });
  assertEquals(r.ready, true);
  assertEquals(cap.headers?.authorization, "Bearer t");
});

test("dependency probe: token-only keeps waiting on an open issue and on a closed-unmerged PR", async () => {
  const open = await probeOnce(depProbe(), stubExec({ command: noGh, http: { status: 200, body: JSON.stringify({ state: "open" }) } }), { GITHUB_TOKEN: "t" });
  assertEquals(open.ready, false);
  const abandoned = { state: "closed", pull_request: { merged_at: null } };
  const pr = await probeOnce(depProbe(), stubExec({ command: noGh, http: { status: 200, body: JSON.stringify(abandoned) } }), { GITHUB_TOKEN: "t" });
  assertEquals(pr.ready, false);
  const merged = { state: "closed", pull_request: { merged_at: "2026-01-01T00:00:00Z" } };
  const ok = await probeOnce(depProbe(), stubExec({ command: noGh, http: { status: 200, body: JSON.stringify(merged) } }), { GITHUB_TOKEN: "t" });
  assertEquals(ok.ready, true);
});

test("dependency probe: an impossible read (no gh, no token / 404) fails OPEN so dispatch is never permanently blocked", async () => {
  const none = await probeOnce(depProbe(), stubExec({ command: noGh }), {});
  assertEquals(none.ready, true);
  assertStringIncludes(none.detail, "fail open");
  const gone = await probeOnce(depProbe(), stubExec({ command: noGh, http: { status: 404, body: "" } }), { GITHUB_TOKEN: "t" });
  assertEquals(gone.ready, true);
  // Both are flagged fail-open so a caller that must prove the blocker cleared can refuse them (#1637).
  assertEquals(none.failOpen, true);
  assertEquals(gone.failOpen, true);
  const closed = await probeOnce(depProbe(), stubExec({ command: noGh, http: { status: 200, body: JSON.stringify({ state: "closed" }) } }), { GITHUB_TOKEN: "t" });
  assertEquals(closed.failOpen, undefined);
});

test("dependency probe: an installed gh that fails transiently with no GITHUB_TOKEN stays not ready", async () => {
  const transient: CommandResult = { code: 1, stdout: "", stderr: "HTTP 502" };
  const r = await probeOnce(depProbe(), stubExec({ command: transient }), {});
  assertEquals(r.ready, false);
});

test("dependency probe: a transient REST failure (5xx / 403 rate limit) stays not ready", async () => {
  for (const status of [403, 502]) {
    const r = await probeOnce(depProbe(), stubExec({ command: noGh, http: { status, body: "" } }), { GITHUB_TOKEN: "t" });
    assertEquals(r.ready, false);
  }
});

test("a non-dependency command probe never fails open", async () => {
  const p = parseProbe({ kind: "command", target: "check.sh", match: { stdoutIncludes: "closed" } });
  const r = await probeOnce(p, stubExec({ command: noGh }), {});
  assertEquals(r.ready, false);
});

test("commandErrorSummary redacts the whole stderr before taking its first line (PR #1284 review)", async () => {
  const { commandErrorSummary } = await import("./readiness.ts");
  const pw = ["pa", "ss"].join("");
  const out = { code: 1, stdout: "", stderr: `gh: request failed https://user:${pw.slice(0, 2)}\n${pw.slice(2)}@host/path` };
  const s = commandErrorSummary(out);
  assert(!s.includes(`user:${pw.slice(0, 2)}`), s);
  assertEquals(commandErrorSummary({ code: 3, stdout: "", stderr: "\n  \n" }), "exit 3");
});

// ── #1493: `pr` `released` — bind a release gate to the EMITTED PR, never the issue's closer ────────

function releasedExec(opts: { merged: boolean; mergeSha: string | null; tags: string[]; compare: string }): { exec: ProbeExec; calls: string[] } {
  const calls: string[] = [];
  const prView = {
    state: opts.merged ? "MERGED" : "OPEN",
    mergedAt: opts.merged ? "2026-12-17T07:10:00Z" : null,
    mergeStateStatus: "UNKNOWN",
    isDraft: false,
    headRefOid: "head",
    mergeCommit: opts.mergeSha ? { oid: opts.mergeSha } : null,
    statusCheckRollup: [],
  };
  const exec: ProbeExec = {
    async httpGet() {
      return { status: 0, body: "" };
    },
    async run(command) {
      calls.push(command);
      if (command.includes("/releases")) return { code: 0, stdout: JSON.stringify([opts.tags.map((t) => ({ tag_name: t, body: "" }))]), stderr: "" };
      if (command.includes("/compare/")) return { code: 0, stdout: `${opts.compare}\n`, stderr: "" };
      return { code: 0, stdout: JSON.stringify(prView), stderr: "" };
    },
  };
  return { exec, calls };
}

test("#1493 pr released: ready when the newest package release contains the PR's merge commit (no issue closer involved)", async () => {
  const { exec, calls } = releasedExec({ merged: true, mergeSha: "65ee8d25", tags: ["@nanobpm/urban@0.104.0", "@nanobpm/other@9.0.0", "@nanobpm/urban@0.103.0"], compare: "ahead" });
  const p = parseProbe({ kind: "pr", target: "nanobpm/nano-ide#700", match: { prState: "released", package: "@nanobpm/urban" } });
  const res = await probeOnce(p, exec, {});
  assertEquals(res.ready, true);
  assertEquals(res.bind, { mergedSha: "65ee8d25", releasedTag: "@nanobpm/urban@0.104.0", closingPr: "nanobpm/nano-ide#700" });
  assert(calls.some((c) => c.includes("compare/65ee8d25...%40nanobpm%2Furban%400.104.0")), "compares the merge commit to the newest package tag");
  assert(!calls.some((c) => c.includes("issue")), "never reads an issue closer");
});

test("#1493 pr released: not ready while the newest release is behind/diverged, or the PR is unmerged", async () => {
  const behind = releasedExec({ merged: true, mergeSha: "abc", tags: ["@nanobpm/urban@0.103.0"], compare: "behind" });
  const p = parseProbe({ kind: "pr", target: "o/r#1", match: { prState: "released", package: "@nanobpm/urban" } });
  assertEquals((await probeOnce(p, behind.exec, {})).ready, false);
  const open = releasedExec({ merged: false, mergeSha: null, tags: [], compare: "" });
  assertEquals((await probeOnce(p, open.exec, {})).ready, false);
  const none = releasedExec({ merged: true, mergeSha: "abc", tags: [], compare: "" });
  assertEquals((await probeOnce(p, none.exec, {})).ready, false);
});

test("#1493 pr released requires match.package at parse time", () => {
  assertThrows(() => parseProbe({ kind: "pr", target: "o/r#1", match: { prState: "released" } }), Error, "match.package");
});

test("#1493 a pr probe whose target never resolved (blank/fact-ref) raises at once instead of waiting out the timeout", async () => {
  const { exec } = releasedExec({ merged: true, mergeSha: "abc", tags: [], compare: "" });
  const p = parseProbe({ kind: "pr", target: "open-1.pr", match: { prState: "merged" } }, { allowLateBoundTarget: true });
  await assertRejects(() => probeOnce(p, exec, {}), ProbeUnobservableError, "not a PR reference");
});

test("#1495 review: parseReleases drops DRAFT releases, so an unpublished tag never opens a release gate", async () => {
  assertEquals(parseReleases([{ tag_name: "a@2.0.0", draft: true }, { tag_name: "a@1.0.0", draft: false }]).map((r) => r.tag), ["a@1.0.0"]);
  const calls: string[] = [];
  const exec: ProbeExec = {
    async httpGet() {
      return { status: 0, body: "" };
    },
    async run(command) {
      calls.push(command);
      if (command.includes("/releases")) return { code: 0, stdout: JSON.stringify([[{ tag_name: "@nanobpm/urban@0.105.0", draft: true }]]), stderr: "" };
      if (command.includes("/compare/")) return { code: 0, stdout: "ahead\n", stderr: "" };
      return { code: 0, stdout: JSON.stringify({ state: "MERGED", mergedAt: "2026-12-17T07:10:00Z", mergeStateStatus: "UNKNOWN", isDraft: false, headRefOid: "h", mergeCommit: { oid: "abc" }, statusCheckRollup: [] }), stderr: "" };
    },
  };
  const res = await probeOnce(parseProbe({ kind: "pr", target: "o/r#1", match: { prState: "released", package: "@nanobpm/urban" } }), exec, {});
  assertEquals(res.ready, false, "a draft-only release is not a release");
  assert(!calls.some((c) => c.includes("/compare/")), "no containment check against a draft tag");
});

// ── includePrereleases opt-in (issue #1518) ──────────────────────────────────────────────────────
test("cmpSemver: orders by SemVer precedence (prerelease < release, numeric < alphanumeric ids)", () => {
  const ordered = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"];
  for (let i = 0; i + 1 < ordered.length; i++) {
    assert(cmpSemver(ordered[i] ?? "", ordered[i + 1] ?? "") < 0, `${ordered[i]} < ${ordered[i + 1]}`);
    assert(cmpSemver(ordered[i + 1] ?? "", ordered[i] ?? "") > 0);
  }
  assertEquals(cmpSemver("1.2.0+build.5", "1.2.0"), 0);
  assertEquals(cmpSemver("0.9.0", "0.54.0") < 0, true);
});

test("matchCapability: prerelease tags are ignored by default (fail closed)", () => {
  const res = matchCapability(capMatch, [rel("@nanobpm/urban@1.2.0-beta.1", [274])]);
  assertEquals(res.ready, false);
});

test("matchCapability: includePrereleases accepts prerelease tags and resolves the lowest by SemVer precedence", () => {
  const releases = [rel("@nanobpm/urban@1.2.0", [274]), rel("@nanobpm/urban@1.2.0-rc.1", [274]), rel("@nanobpm/urban@1.2.0-beta.2", [274])];
  const res = matchCapability({ ...capMatch, includePrereleases: true }, releases);
  assert(res.ready);
  assertEquals(res.bind?.resolvedArtifact, "@nanobpm/urban@1.2.0-beta.2");
});

test("newestPublishedVersion: prereleases only count when opted in, and rank below their release", () => {
  const releases = [rel("pkg@1.1.0", []), rel("pkg@1.2.0-beta.1", [])];
  assertEquals(newestPublishedVersion("pkg", releases), "1.1.0");
  assertEquals(newestPublishedVersion("pkg", releases, true), "1.2.0-beta.1");
  assertEquals(newestPublishedVersion("pkg", [...releases, rel("pkg@1.2.0", [])], true), "1.2.0");
});

test("newestPublishedVersion: a leading-zero numeric prerelease identifier is invalid SemVer and ignored", () => {
  const releases = [rel("pkg@1.1.0", []), rel("pkg@1.2.0-beta.01", []), rel("pkg@1.2.0-00", [])];
  assertEquals(newestPublishedVersion("pkg", releases, true), "1.1.0");
  assertEquals(newestPublishedVersion("pkg", [rel("pkg@1.2.0-0.x-01+001", [])], true), "1.2.0-0.x-01+001");
});

test("parseProbe: match.includePrereleases parses (boolean or 'true'), absent by default", () => {
  const base = { kind: "capability", target: "github-releases:o/r", match: { capabilityRef: "#1", package: "p" } };
  assertEquals(parseProbe(base).match?.includePrereleases, undefined);
  assertEquals(parseProbe({ ...base, match: { ...base.match, includePrereleases: true } }).match?.includePrereleases, true);
  assertEquals(parseProbe({ ...base, match: { ...base.match, includePrereleases: "true" } }).match?.includePrereleases, true);
});

test("newestPublishedVersion: a prerelease needs a canonical major.minor.patch core; legacy stable cores still parse", () => {
  const bad = [rel("pkg@1.1.0", []), rel("pkg@1.2.3.4-beta.1", []), rel("pkg@01.2.3-beta.1", []), rel("pkg@1.2-beta.1", [])];
  assertEquals(newestPublishedVersion("pkg", bad, true), "1.1.0");
  assertEquals(newestPublishedVersion("pkg", [rel("pkg@1.2.3.4", [])], true), "1.2.3.4");
});

test("parseProbe: a malformed (non-boolean, non-string) includePrereleases fails closed", () => {
  const base = { kind: "capability", target: "github-releases:o/r", match: { capabilityRef: "#1", package: "p" } };
  for (const v of [[true], ["true"], 1, { v: true }]) {
    assertEquals(parseProbe({ ...base, match: { ...base.match, includePrereleases: v } }).match?.includePrereleases, undefined);
  }
});

test("cmpSemver: numeric prerelease ids beyond MAX_SAFE_INTEGER compare exactly (issue #1518 review)", () => {
  assert(cmpSemver("1.0.0-9007199254740992", "1.0.0-9007199254740993") < 0);
  assert(cmpSemver("1.0.0-rc.9007199254740993", "1.0.0-rc.9007199254740992") > 0);
  assertEquals(cmpSemver("1.0.0-9007199254740993", "1.0.0-9007199254740993"), 0);
});
