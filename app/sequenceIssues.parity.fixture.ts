// Legacy `sequenceIssues` intents whose generated graph + compiled digest are pinned by
// `app/sequenceIssueLifecycle.test.ts` (issue #1577): the issue→merge lifecycle extraction must not
// change a single byte of any legacy shape — serial, parallel, behind, after, interleaved gates, and
// mixed repositories.
export const PARITY_CASES: Readonly<Record<string, unknown>> = {
  "serial single": { issues: ["acme/repo#1"] },
  "serial four behind epic": { behind: "acme/repo#100", issues: ["acme/repo#1", "acme/repo#2", "acme/repo#3", "acme/repo#4"] },
  "parallel after gates": {
    parallel: true,
    after: ["acme/repo#50", "issue:acme/repo#51", { kind: "epic", ref: "acme/repo#52" }],
    issues: ["acme/repo#1", "acme/repo#2", "acme/repo#3"],
  },
  "parallel behind": { parallel: true, behind: "acme/repo#100", issues: ["acme/repo#1", "acme/repo#2"] },
  "serial after": { after: ["https://github.com/acme/repo/pull/7"], issues: ["acme/repo#1", "acme/repo#2"] },
  "interleaved gates": {
    behind: "acme/repo#100",
    issues: [
      { issue: "acme/repo#1", gate: { kind: "npm", target: "@acme/pkg@1.0.0", match: { version: "1.0.0" } } },
      "acme/repo#2",
      { issue: "acme/repo#3", gate: { kind: "http", target: "https://example.com/health", poll: { everyMs: 60_000 }, onTimeout: "continue" } },
    ],
  },
  "parallel interleaved after": {
    parallel: true,
    after: ["acme/repo#50"],
    issues: [{ issue: "acme/repo#1", gate: { kind: "github-check", target: "acme/repo@main" } }, "acme/repo#2"],
  },
  "mixed repositories": {
    after: ["other/lib#9"],
    issues: ["acme/repo#1", { issue: "other/lib#2", gate: { kind: "npm", target: "@other/lib@2.0.0" } }, "https://github.com/third/svc/issues/3"],
  },
};
