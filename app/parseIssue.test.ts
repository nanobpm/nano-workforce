// #857 — pin `parseIssue`'s accepted grammar. Its shorthand branch delegates to the canonical
// `parsePr` (single `owner/repo#N` grammar, #856), and `parsePr` ALSO accepts a `/pull/<n>` URL — so
// without a guard, every issue-target door (startPlan/startFeature/startEpicSet, plan deps) would
// silently widen to admit a PR URL. These tests pin that `parseIssue`:
//   • accepts an `/issues/<n>` URL and the bare `owner/repo#N` shorthand, and
//   • REJECTS a PR URL (and any other non-`/issues/` GitHub URL), failing closed rather than
//     resolving it by accident off the shared issue/PR number space.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { parseIssue } from "./plan.ts";
import { parsePr } from "./prParse.ts";

test("parseIssue: accepts an /issues/<n> URL", () => {
  assertEquals(parseIssue("https://github.com/o/r/issues/42"), {
    repo: "o/r",
    number: 42,
    url: "https://github.com/o/r/issues/42",
    planKey: "o/r#42",
  });
});

test("parseIssue: accepts the bare owner/repo#N shorthand (delegated to the canonical parsePr)", () => {
  assertEquals(parseIssue("o/r#42"), {
    repo: "o/r",
    number: 42,
    url: "https://github.com/o/r/issues/42",
    planKey: "o/r#42",
  });
  // trims surrounding whitespace like every caller's `.trim()` path
  assertEquals(parseIssue("  o/r#7  ")?.planKey, "o/r#7");
});

test("parseIssue: accepts shorthand whose repo is literally named github.com (host-spelling gate, not bare substring) (#857)", () => {
  // The non-issue-URL gate keys on the `github.com/` HOST spelling, so a valid shorthand carrying
  // `github.com` as a REPO NAME still parses — parsePr accepts `owner/github.com#N`, so parseIssue must.
  assertEquals(parseIssue("owner/github.com#42"), {
    repo: "owner/github.com",
    number: 42,
    url: "https://github.com/owner/github.com/issues/42",
    planKey: "owner/github.com#42",
  });
});

test("parseIssue: REJECTS a spoofed/non-GitHub host, userinfo trick, or prose-wrapped issue URL (anchored) (#857)", () => {
  // The `/issues/<n>` URL branch was UNANCHORED (`/github\.com\/…/`), so `github.com` matched as a
  // SUBSTRING — a spoofed host suffix (`notgithub.com`), a userinfo trick (`github.com@evil.com`),
  // or a prose-wrapped occurrence (`see https://github.com/…`) all parsed, and issue intake then
  // operated on the embedded `owner/repo` — a DIFFERENT target than the submitted value. The branch
  // must anchor the whole value to the exact GitHub host, mirroring the hardened `parsePr` URL
  // branch, and fail closed on every one of these.
  for (const bad of [
    "https://notgithub.com/o/r/issues/42",
    "https://evilgithub.com/o/r/issues/42",
    "https://github.com.evil.com/o/r/issues/42",
    "https://github.com@evil.com/o/r/issues/42",
    "see https://github.com/o/r/issues/42",
    "https://github.com/o/r/issues/42 and more text",
    "ftp://github.com/o/r/issues/42",
  ]) {
    assertEquals(parseIssue(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test("parseIssue: still ACCEPTS canonical issue URLs incl. case-insensitive host, www., and suffixes (#857)", () => {
  // Anchoring must not narrow the documented grammar: optional scheme, optional `www.`, a
  // case-insensitive host, and the same trailing `/path`/`?query`/`#fragment` suffixes `parsePr`
  // preserves all still parse.
  assertEquals(parseIssue("https://github.com/o/r/issues/42")?.planKey, "o/r#42");
  assertEquals(parseIssue("github.com/o/r/issues/42")?.planKey, "o/r#42");
  assertEquals(parseIssue("https://www.github.com/o/r/issues/42")?.planKey, "o/r#42");
  assertEquals(parseIssue("HTTPS://GITHUB.COM/o/r/issues/42")?.planKey, "o/r#42");
  assertEquals(parseIssue("https://github.com/o/r/issues/42#issuecomment-1")?.planKey, "o/r#42");
  assertEquals(parseIssue("https://github.com/o/r/issues/42?foo=bar")?.planKey, "o/r#42");
});

test("parseIssue: REJECTS a PR URL — parsePr would accept it, but a PR URL is not an issue target (#857)", () => {
  assertEquals(parseIssue("https://github.com/o/r/pull/7"), null);
  // even with a trailing path segment or embedded in prose, the non-issue GitHub URL is rejected
  assertEquals(parseIssue("https://github.com/o/r/pull/7/files"), null);
  assertEquals(parseIssue("please land https://github.com/o/r/pull/7 now"), null);
});

test("parseIssue: REJECTS other non-/issues/ GitHub URLs (commit, blob, …) and junk", () => {
  assertEquals(parseIssue("https://github.com/o/r/commit/deadbeef"), null);
  assertEquals(parseIssue("https://github.com/o/r"), null);
  assertEquals(parseIssue(""), null);
  assertEquals(parseIssue("not a ref"), null);
});

test("#2112 review: a URL a browser would resolve to another issue or PR names nothing, in either grammar", () => {
  const suffixes = ["/../21", "/..", "/.", "/./../21", "/x/../../21", "/%2e%2e/21", "/%2E%2e/21", "/.%2e/21", "/..%2f21", "\\..\\21", "/..\\21", "/x\\..\\..\\21", "/.\t./21", "/&#46;&#46;/21", "/&#x2e;./21", "/&period;&period;/21", "/../21?q=1", "/../21#x"];
  for (const [kind, parse] of [["issues", parseIssue], ["pull", parsePr]] as const) {
    const urls = [
      ...suffixes.map((s) => `https://github.com/o/r/${kind}/20${s}`),
      `https://github.com/../r/${kind}/20`,
      `https://github.com/o/../${kind}/20`,
      `https://github.com/./r/${kind}/20`,
      `https://github.com/o/%2e%2e/${kind}/20`,
      `https://github.com/o?q/r/${kind}/20`,
      `https://github.com/o/r#/${kind}/20`,
      `https://github.com/o/x\\r/${kind}/20`,
    ];
    for (const url of urls) assertEquals(parse(url), null, url);
    // Real sub-pages still parse, and dots after the path are no path segment.
    for (const s of ["", "/", "/files", "/files/abc123..def456", "/commits/abc123", "?q=/../21", "#/../21", "/files?w=1#diff-1"]) {
      assertEquals(parse(`https://github.com/o/my.repo-x_/${kind}/20${s}`)?.number, 20, s);
    }
    // Linear on a long path that fails only at its end.
    const start = Date.now();
    assertEquals(parse(`https://github.com/o/r/${kind}/20${"/a.".repeat(50_000)}/..`), null);
    if (Date.now() - start > 1000) throw new Error("slow URL match");
  }
});

test("#2112 review: a dot segment before trailing whitespace is still one", () => {
  for (const [kind, parse] of [["issues", parseIssue], ["pull", parsePr]] as const) {
    const url = `https://github.com/o/r/${kind}/20`;
    for (const end of ["", " ", "\t", "\n", "\v", "\f", "\r", " \r\n", "/", "?q", "#x"]) {
      for (const dots of ["/.", "/..", "/files/..", "/files/."]) assertEquals(parse(`${url}${dots}${end}`), null, JSON.stringify(dots + end));
      for (const plain of ["/files", "/.github", "/..x", "/..."]) assertEquals(parse(`${url}${plain}${end}`)?.number, 20, JSON.stringify(plain + end));
    }
  }
});

test("#2112 review: non-ASCII whitespace around an issue or PR URL is part of it, so the URL names nothing", () => {
  for (const [kind, parse] of [["issues", parseIssue], ["pull", parsePr]] as const) {
    for (const suffix of ["", "/", "/files", "?q=1", "#x"]) {
      const url = `https://github.com/o/r/${kind}/20${suffix}`;
      for (const space of ["\u00a0", "\u3000", "\ufeff", "\u2028"]) {
        for (const bad of [`${space}${url}`, `${url}${space}`, ` ${space}${url}`, `${url}${space} `]) assertEquals(parse(bad), null, JSON.stringify(bad));
      }
      assertEquals(parse(` \t\r\n${url}\n\f\v `)?.number, 20, url);
    }
    // The shorthand is no URL: its surrounding whitespace is still trimmed.
    assertEquals(parse("\u00a0o/r#20\u00a0")?.repo, "o/r");
    const start = Date.now();
    assertEquals(parse(`https://github.com/o/r/${kind}/20?${" ".repeat(100_000)}\nx`), null);
    if (Date.now() - start > 1000) throw new Error("slow URL match");
  }
});
