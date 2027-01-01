// Issue #1259: harvest agent-filed follow-ups on merge and surface them as a task (or auto-dispatch).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, mock, test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { epicLinkedRunKeys } from "./gatePasses.ts";
import { withFeatureLaunchLock } from "./featureLaunchLock.ts";
import { autoAcceptPolicyLockKey, defaultFollowUpStarter, followUpBackoffMs, followUpJoinsEpic, withKeyLock } from "./autoAccept.ts";
import {
  applyReviewDecisions,
  approveFollowUp,
  decideFollowUp,
  FOLLOWUP_AUTO_DISPATCH_REASON,
  FOLLOWUP_NOT_AGENT_FILED_REASON,
  issueAgentFiledOrOptedIn,
  FOLLOWUP_MERGE_PROBE_MS,
  FOLLOWUP_NOTICE_WINDOW_MS,
  FOLLOWUP_REVIEW_ELEMENT,
  type FollowUpGithub,
  type FollowUpPassDeps,
  followUpParent,
  followUpProvenanceMarker,
  FOLLOWUP_REVIEW_RECONCILE_GRACE_MS,
  followUpReviewClaimToken,
  followUpReviewSubjects,
  followUpsForPr,
  normalizeFollowUpReviewCompletion,
  openFollowUpReviewKeys,
  parseFollowUpProvenance,
  parseFollowUpRefs,
  pollFollowUps,
  provenanceNames,
  recordReviewDecisions,
  FOLLOWUP_OPERATOR_APPROVED_REASON,
  resolveFollowUpPolicy,
  readFollowUpPolicy,
  setFollowUpPolicy,
} from "./followUps.ts";
import { recordPriorRunPr } from "./followUpPolicy.ts";
import { derivePlanDelivery } from "./deliveryPasses.ts";
import { snapshotPriorEpicMembership } from "./feature.ts";
import { plans } from "./plan.ts";
import { FOLLOW_UP_TRACKER_KEYWORDS, parseIssueMentions } from "./operatorFeedback.ts";
import { USER_TASK_KIND_LABELS } from "./userTasks.ts";
import { parseMergeProtocol } from "./mergeProtocol.ts";
import { openRolledBackTx } from "../test/rollbackTx.ts";
import followUpsApply from "../workers/followups-apply/worker.ts";
import { serialSync } from "./serialTx.ts";
import { recordDeferredFollowUp } from "./deferredFollowUp.ts";
import { FOLLOWUP_PROBE_TIMEOUT_MS } from "./followUpDispatch.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const NOW = new Date("2026-12-16T10:00:00Z");

async function withData(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-followups-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await fn(app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function seedMergedPr(data: DataLayer, number = 7, mergedAt = "2026-12-16T09:00:00Z", mergeRequested: number | null = null): Promise<void> {
  await data.table("pull_requests", "pr_key").insert({
    pr_key: `o/r#${number}`,
    repo: "o/r",
    number,
    url: `https://github.com/o/r/pull/${number}`,
    status: "merged",
    merged_at: mergedAt,
    merge_requested: mergeRequested,
    created_at: "t",
    updated_at: mergedAt,
  });
}

async function seedFeature(data: DataLayer, issue: number, prNumber: number, status = "merged", processKey: string | null = null): Promise<void> {
  await data.table("feature_runs", "feature_key").insert({
    feature_key: `o/r#${issue}`,
    repo: "o/r",
    issue_number: issue,
    issue_url: `https://github.com/o/r/issues/${issue}`,
    base_branch: "epic/x",
    status,
    pr_key: prNumber > 0 ? `o/r#${prNumber}` : null,
    process_key: processKey,
    converge: 1,
    auto_merge: 0,
    created_at: "t",
    updated_at: "t",
  });
}

interface Fake {
  github: FollowUpGithub;
  closed: string[];
  calls: { prTexts: number };
}
function fakeGithub(opts: {
  body?: string;
  commits?: string[];
  headRef?: string;
  provenance?: Array<{ number: number; body: string; createdAt?: string | null }>;
  closedIssues?: number[];
  pullRequests?: number[];
  mergedAt?: string | null;
  /** Issue #1308: issues filed by a human with no provenance marker (default: agent-filed). */
  humanIssues?: number[];
  optedIn?: number[];
  commitsIncomplete?: { readable: number; total: number };
  comments?: string[];
}): Fake {
  const closed: string[] = [];
  const calls = { prTexts: 0 };
  return {
    closed,
    calls,
    github: {
      async prTexts() {
        calls.prTexts++;
        return { title: "feat: x", body: opts.body ?? "", baseRef: "main", headRef: opts.headRef ?? "feat/issue-1", commitMessages: opts.commits ?? [], mergedAt: opts.mergedAt === undefined ? NOW.toISOString() : opts.mergedAt, ...(opts.commitsIncomplete ? { commitsIncomplete: opts.commitsIncomplete } : {}) };
      },
      async issuesWithProvenance() {
        return (opts.provenance ?? []).map((p) => ({ ...p, createdAt: p.createdAt === undefined ? "2026-12-15T10:00:00Z" : p.createdAt, url: `https://github.com/o/r/issues/${p.number}` }));
      },
      async issueState(_repo, n) {
        if ((opts.pullRequests ?? []).includes(n)) return "pull_request";
        return (opts.closedIssues ?? []).includes(n) ? "closed" : "open";
      },
      async issueOrigin(_repo, n) {
        const human = (opts.humanIssues ?? []).includes(n);
        return {
          body: human ? "filed by a person" : "x\n<!-- nwf:followup parent=o/r#1 pr=o/r#7 -->",
          labels: (opts.optedIn ?? []).includes(n) ? ["nwf:auto-dispatch"] : [],
        };
      },
      async closeIssue(repo, n) {
        closed.push(`${repo}#${n}`);
      },
      async commentIssue(repo, n, body) {
        opts.comments?.push(`${repo}#${n}:${body}`);
      },
      async hasComment(_repo, _n, marker) {
        return (opts.comments ?? []).some((c) => c.includes(marker));
      },
      async isMerged() {
        return true;
      },
    },
  };
}

function deps(fake: Fake, over: Partial<FollowUpPassDeps> = {}): { deps: FollowUpPassDeps; started: string[]; instances: Record<string, unknown>[]; completed: Set<string> } {
  const started: string[] = [];
  const completed = new Set<string>();
  const instances: Record<string, unknown>[] = [];
  let k = 100;
  return {
    started,
    instances,
    completed,
    deps: {
      github: fake.github,
      engine: {
        async createInstance(req: { processDefinitionId?: string; variables?: Record<string, unknown> }) {
          instances.push({ processDefinitionId: req.processDefinitionId, ...req.variables });
          return { processInstanceKey: String(k++) };
        },
        async searchProcessInstances(f: { processInstanceKeys?: string[] }) {
          return (f.processInstanceKeys ?? []).map((key) => ({ processInstanceKey: key, state: completed.has(key) ? "COMPLETED" : "ACTIVE" }));
        },
        async searchVariables(f: { name?: string; value?: string; processInstanceKey?: string }) {
          return instances.flatMap((v, i) =>
            f.name && f.name in v && (f.value === undefined || JSON.stringify(v[f.name]) === f.value) && (f.processInstanceKey === undefined || f.processInstanceKey === String(100 + i))
              ? [{ name: f.name, value: JSON.stringify(v[f.name]), processInstanceKey: String(100 + i), scopeKey: String(100 + i), variableKey: "v", isTruncated: false }]
              : [],
          );
        },
      } as unknown as FollowUpPassDeps["engine"],
      repoPolicy: async () => null,
      repoConfigured: () => true,
      dispatch: {
        async start(ref: string, base: string, autoMerge: boolean, converge?: boolean) {
          started.push(`${ref}@${base}:merge=${autoMerge}:converge=${converge}`);
        },
      },
      now: NOW,
      log: () => {},
      ...over,
    },
  };
}

// ── Parser (ONE shared marker grammar) ──────────────────────────────────────────────────────────

test("#1259 parseFollowUpRefs: Deferred-to / Tracked-in / Follow-up, bare and cross-repo, lists, dedup", () => {
  const text = [
    "Deferred-to: #12",
    "tracked-in: other/repo#3.",
    "Follow-up: #14, #15 and https://github.com/o/r/issues/16",
    "Follow up: #12",
    "Closes #99",
    "Follow-up: residual findings (not a ref)",
  ].join("\n");
  assertEquals(
    parseFollowUpRefs(text, "o/r").map((r) => `${r.repo}#${r.number}`),
    ["o/r#12", "other/repo#3", "o/r#14", "o/r#15", "o/r#16"],
  );
});

test("#2112 review: parseFollowUpRefs reads references written as Markdown links, autolinks or emphasised", () => {
  const url = "https://github.com/other/release/issues/22";
  const cases: Array<[string, string[]]> = [
    [`Follow-up: [release issue](${url})`, ["other/release#22"]],
    [`Follow-up: [a, b and [c]](${url} "the title"), [x](<https://github.com/o/r/issues/4>) and #5`, ["other/release#22", "o/r#4", "o/r#5"]],
    // The destination is the reference, whatever the label says.
    [`Tracked-in: [#9](${url}#issuecomment-1).`, ["other/release#22"]],
    [`[Follow-up: release issue](${url})`, ["other/release#22"]],
    [`Deferred-to: <${url}>`, ["other/release#22"]],
    [`- **Follow-up:** [release](${url})`, ["other/release#22"]],
    ["**Follow-up**: **#3**, _#4_", ["o/r#3", "o/r#4"]],
    ["_Follow-up:_ #3", ["o/r#3"]],
    ["**Follow-up:**o/x#3", ["o/x#3"]],
    ["Follow-up: o/my__repo_#3, o/_x#4", ["o/my__repo_#3", "o/_x#4"]],
    // Not a tracked issue: no issue destination, or a link outside a tracker line.
    ["Follow-up: [#9](https://github.com/other/release/pull/9)", []],
    ["Follow-up: [#9](https://example.com/other/release/issues/9)", []],
    [`See [release issue](${url}).`, []],
  ];
  for (const [text, want] of cases) {
    assertEquals(
      parseFollowUpRefs(text, "o/r").map((r) => `${r.repo}#${r.number}`),
      want,
      text,
    );
  }
});

test("#2112 review: a link label, alt text or struck-out text never yields a reference, in either reader", () => {
  const url = "https://github.com/other/release/issues/22";
  const dest = ["other/release#22"];
  // [text, tracker references after `Follow-up: `, mentions]
  const cases: Array<[string, string[], string[]]> = [
    [`[#20](${url})`, dest, dest],
    [`[o/r#20](${url} "see #21")`, dest, dest],
    [`[see [[#20]] now](${url})`, dest, dest],
    [`[https://github.com/o/r/issues/20](${url})`, dest, dest],
    [`[**#20**](${url})`, dest, dest],
    [`[![#20](https://example.com/i.png)](${url})`, dest, dest],
    [`<a href="${url}" title="#21">#20</a>`, dest, dest],
    [`[#20][t]\n\n[t]: ${url} "#21"`, dest, dest],
    [`[#20]\n\n[#20]: ${url}`, dest, dest],
    // Destinations that are no issue: the label still does not count, nor does a page fragment.
    ["[#20](https://example.com/x)", [], []],
    ["[#20](https://example.com/a_(b_(c)))", [], []],
    ["[#20](https://github.com/o/r/pull/20)", [], []],
    ["[x](#20)", [], []],
    ["[#20](/docs 'a ) #21')", [], []],
    ["[#20][t]\n\n[t]: https://example.com/x", [], []],
    ["![#20](https://example.com/i.png)", [], []],
    ["<img alt=\"#20\" src=\"https://example.com/i.png\">", [], []],
    ["<a href='https://example.com/x'>#20</a>", [], []],
    ["~~#20~~", [], []],
    // A raw HTML strike-out is one too, until its own closing tag.
    ["<del>#20</del>", [], []],
    ["<s>#20</s>", [], []],
    ["<STRIKE class=\"x\">#20</STRIKE>", [], []],
    [`<del><a href="${url}">docs</a></del>`, [], []],
    [`<del><a href="${url}">docs</del> #20</a>`, [], []],
    [`<del>[docs](${url}) ${url}</del>`, [], []],
    ["<del>see\n\n#20</del>", [], []],
    ["<del>see\n\n- #20\n\n| a |\n| --- |\n| #20 |\n\n<div>\n#20\n</div>\n\n</del>\n\n#21", [], ["o/r#21"]],
    ["<del>x <del>y</del> #20</del> #21", [], ["o/r#21"]],
    ["<del>x <s>y</del> #20</s> #21", [], ["o/r#21"]],
    ["<del>x</s> #20</del> #21", [], ["o/r#21"]],
    ["<del>see #20\n\n#21", [], []],
    [`[<del>docs](${url}) #20`, dest, dest],
    ["<del>~~x~~ #20</del> #21", [], ["o/r#21"]],
    ["~~<del>x~~ #20</del> #21", [], ["o/r#21"]],
    ["~~x</del> #20~~ #21", [], ["o/r#21"]],
    ["<del>#20</del> #21", [], ["o/r#21"]],
    ["#20</del>, #21", ["o/r#20", "o/r#21"], ["o/r#20", "o/r#21"]],
    // Quoted tags neither open nor close one.
    ["#20 `<del>` <!-- <del> --> #21", ["o/r#20"], ["o/r#20", "o/r#21"]],
    ["<del>x `</del>` <!-- </del> --> #20</del> #21", [], ["o/r#21"]],
    // An attribute's value is opaque: only the first real `href` is the destination.
    [`<a href="https://example.com" title="see href='${url}'">docs</a>`, [], []],
    [`<a title="see href='${url}' now" href="https://example.com">docs</a>`, [], []],
    [`<a title='see href="${url}"' href='https://example.com'>docs</a>`, [], []],
    [`<a title="see href=${url} now" href=https://example.com>docs</a>`, [], []],
    [`<a title="see href='${url}'">docs</a>`, [], []],
    [`<a data-href="${url}" href="https://example.com">docs</a>`, [], []],
    [`<a href="https://example.com" href="${url}">docs</a>`, [], []],
    ["<a href>#20</a>", [], []],
    [`<a title="a > b" HREF = '${url}'>#20</a>`, dest, dest],
    [`<a href=${url}>#20</a>`, dest, dest],
    // Quoted in code or a comment, a label is still a label.
    [`\`[#20](${url})\``, [], dest],
    [`<!-- [#20](${url}) -->`, [], dest],
    // Plain references, bracketed or beside a link, still count.
    ["#20, [docs](https://example.com/x)", ["o/r#20"], ["o/r#20"]],
    [`[x](${url}), #20.`, [...dest, "o/r#20"], [...dest, "o/r#20"]],
    ["see [#20]", [], ["o/r#20"]],
  ];
  for (const [text, tracked, mentioned] of cases) {
    for (const wrap of [(t: string) => t, (t: string) => `- ${t.replaceAll("\n", "\n  ")}`, (t: string) => `> ${t.replaceAll("\n", "\n> ")}`]) {
      const body = wrap(`Follow-up: ${text}`);
      assertEquals(
        parseFollowUpRefs(body, "o/r").map((r) => `${r.repo}#${r.number}`),
        tracked,
        body,
      );
      assertEquals([...parseIssueMentions(body, "o/r")].sort(), [...mentioned].sort(), body);
    }
  }
  // Table cells and raw HTML blocks are read by the same rule.
  for (const body of [`| item | tracker |\n| --- | --- |\n| docs | [#20](${url}) |`, `<details><summary>x</summary>\n[#20](${url})\n</details>`]) {
    assertEquals([...parseIssueMentions(body, "o/r")], dest, body);
  }
  // A raw HTML block reaches the browser as written, so a tag Markdown finds malformed is still a tag.
  for (const [body, want] of [
    [`<div>\n<a title="see #20 now"href="${url}">x</a>\n</div>`, dest],
    [`<div>\n<a href="https://example.com"title="see ${url} now">x</a>\n</div>`, []],
    ["<div title=\"see #20 now\"class=\"x\">y</div>", []],
    ["<div title=\"see #20 now", []],
    ["<div>\n1 < 2, see #20\n</div>", ["o/r#20"]],
    // Only ASCII whitespace separates attributes, so these names merely contain `href`, `title` or `a`.
    ...["\u00a0", "\u3000", "\ufeff", "\v"].flatMap((sp): Array<[string, string[]]> => [
      [`<div>\n<a ${sp}href="${url}">docs</a>\n</div>`, []],
      [`<div>\n<a href${sp}="${url}">docs</a>\n</div>`, []],
      [`<div>\n<a${sp}title="#20" href="${url}">docs</a>\n</div>`, []],
    ]),
    [`<div>\n<a\t\f\nhref\n=\n"${url}">#20</a>\n</div>`, dest],
    // A blank line ends the Markdown block, not the HTML link: its label runs to `</a>`, wherever that is.
    ["<div>\n<a href=\"https://example.com\">\n\n#20\n\n</a>\n</div>", []],
    [`<div>\n<a href="${url}">\n\n#20\n\n</a>\n</div>\n\n#21`, [...dest, "o/r#21"]],
    ["<a href=\"https://example.com\">\n\n- #20\n\n> #21\n\n`#22`\n\n    #23\n\n| a |\n| --- |\n| #24 |\n\n</a>\n\n#25", ["o/r#25"]],
    ["- <a href=\"https://example.com\">docs\n- #20</a>\n- #21", ["o/r#21"]],
    ["see <a href=\"https://example.com\">docs\n\n#20", []],
    ["~~see <a href=\"https://example.com\">docs~~ #20</a> #21", ["o/r#21"]],
    [`<a href="https://example.com">\n\n#20\n\n<a href="${url}">\n\n#21\n\n</a>\n\n#22`, [...dest, "o/r#22"]],
    // Quoted tags are text, so they neither open nor close a link.
    ["`<a href=\"https://example.com\">`\n\n#20", ["o/r#20"]],
    ["<a href=\"https://example.com\">\n\n`</a>` <!-- </a> --> #20\n\n</a>", []],
    // A tag or comment a blank line cuts in two swallows what follows.
    ["<div>\n<a title=\"\n\n#20\n\n\" href=\"https://example.com\">docs</a>\n</div>", []],
    ["<a href=\"https://example.com\">\n<!--\n\n</a>\n\n-->\n\n#20\n\n</a>", []],
  ] as const) {
    assertEquals([...parseIssueMentions(body, "o/r")], [...want], body);
  }
  // A tracker keyword still reaches a destination whose label spans blocks.
  for (const body of [`Follow-up: <a href="${url}">docs\n\n#20</a>`, `<a href="${url}">\n\nFollow-up: #20\n\n</a>`]) {
    assertEquals(parseFollowUpRefs(body, "o/r").map((r) => `${r.repo}#${r.number}`), dest, body);
  }
});

test("#2112 review: an emphasis delimiter never joins its neighbours into a reference, in either reader", () => {
  // [text, references]: inside a token a `*` or `_` is part of it, so the token is no reference.
  const cases: Array<[string, string[]]> = [
    ["#2*0", []],
    ["#2**0", []],
    ["#2*0*", []],
    ["#2_0", []],
    ["#*20", []],
    ["#_20", []],
    ["#2*_0", []],
    ["#2\\*0", []],
    ["o/r*x#20", []],
    ["o*/r#20", []],
    ["o/r#2*0", []],
    ["https://github.com/o/r/issues/2*0", []],
    ["https:*//github.com/o/r/issues/20", []],
    ["https://github.com/o/r/iss*ues/20", []],
    // Around a token they are emphasis, in any nesting and beside punctuation.
    ["*#20*", ["o/r#20"]],
    ["**_#20_**", ["o/r#20"]],
    ["_**o/x#20**_.", ["o/x#20"]],
    ["**#20.**", ["o/r#20"]],
    ["**https://github.com/o/x/issues/20**", ["o/x#20"]],
    ["**[docs](https://github.com/o/x/issues/20)**, _[docs](https://github.com/o/x/issues/21)_ and *#22*", ["o/x#20", "o/x#21", "o/r#22"]],
    ["_https://github.com/o/x/issues/20_", ["o/x#20"]],
    ["[docs](https://github.com/o/x/issues/20**)", []],
    ["***#20***, __#21__ and *#22*", ["o/r#20", "o/r#21", "o/r#22"]],
  ];
  for (const [text, want] of cases) {
    for (const keyword of ["Follow-up:", "**Follow-up:**", "**Follow-up**:", "__Follow-up__:", "_Follow-up:_", "***Follow-up:***"]) {
      const body = `${keyword} ${text}`;
      assertEquals(parseFollowUpRefs(body, "o/r").map((r) => `${r.repo}#${r.number}`), want, body);
      assertEquals([...parseIssueMentions(body, "o/r")], want, body);
    }
  }
  // Nor does it make a tracker keyword.
  for (const body of ["Follow*-up: #20", "Fol*low-up: #20", "my_follow-up: #20"]) assertEquals(parseFollowUpRefs(body, "o/r"), [], body);
});

test("#2112 review: an explicit link destination is one opaque reference, whatever its label, in either reader", () => {
  const url = "https://github.com/o/x/issues/20";
  // [destination, references]: nothing is trimmed off an explicit destination or read out of its suffix.
  const cases: Array<[string, string[]]> = [
    [url, ["o/x#20"]],
    [`${url}**`, []],
    [`${url}_`, []],
    [`${url}.`, []],
    [`**${url}`, []],
    ["o/x#20**", []],
    ["**o/x#20", []],
    ["https://github.com/_o/x/issues/20", []],
    // Without a scheme a destination is a path on the page's own site.
    ["github.com/o/x/issues/20", []],
    ["o/x#20", []],
    ["https://github.com/o,o/x/issues/20", []],
    [`${url}?q=**`, ["o/x#20"]],
    [`${url}?q=,o/r#21`, ["o/x#20"]],
    [`${url}?q=,#21`, ["o/x#20"]],
    [`${url}#x,o/r#21`, ["o/x#20"]],
    [`${url}/;o/r#21`, []],
    // A browser resolves these to issue 21, or to no issue.
    [`${url}/../21`, []],
    [`${url}/%2e%2E/21`, []],
    [`${url}/&#46;&#46;/21`, []],
    [`${url}/x\\..\\..\\21`, []],
  ];
  for (const [dest, want] of cases) {
    const links = [`<a href="${dest}">${dest}</a>`, `<a href="${dest}">docs</a>`, `[${dest}](<${dest}>)`, `[docs](<${dest}>)`, `[${dest}][t]\n\n[t]: <${dest}>`];
    if (dest.startsWith("https:")) links.push(`<${dest}>`);
    for (const link of links) {
      const tracked = `Follow-up: ${link}`;
      for (const body of [tracked, ...(link.includes("\n") ? [] : [`Follow-up: **${link}**`]), ...(link.startsWith("<a") ? [`<div>\n${tracked}\n</div>`] : [])]) {
        assertEquals(parseFollowUpRefs(body, "o/r").map((r) => `${r.repo}#${r.number}`), want, body);
        assertEquals([...parseIssueMentions(body, "o/r")], want, body);
      }
    }
  }
  // A bare URL ends where GFM ends it: before its trailing emphasis and punctuation.
  for (const text of [`**${url}**`, `_${url}_`, `**${url}.**`, `***${url}***,`, `**${url}?q=,o/r#21**`]) {
    const body = `Follow-up: ${text}`;
    assertEquals(parseFollowUpRefs(body, "o/r").map((r) => `${r.repo}#${r.number}`), ["o/x#20"], body);
    assertEquals([...parseIssueMentions(body, "o/r")], ["o/x#20"], body);
  }
});

test("#2112 review: only ASCII whitespace or `<` ends a bare URL, and none else is trimmed off a destination, in either reader", () => {
  const url = "https://github.com/o/x/issues/20";
  const unlinked: string[] = [];
  for (const space of ["\u00a0", "\u1680", "\u2003", "\u2028", "\u202f", "\u3000", "\ufeff"]) {
    const dest = `${url}${space}`;
    unlinked.push(`${dest}/../21`, `**${dest}/../21**`, `www.github.com/o/x/issues/20${space}/../21`, `\`${dest}/../21\``, `<!-- ${dest}/../21 -->`, `<a name="x">${dest}/../21</a>`);
    unlinked.push(dest, `${dest} and more`, `${dest}.`, `[docs](${dest})`, `[docs](${dest} "title")`, `[docs](<${dest}>)`, `[docs][t]\n\n[t]: ${dest}`, `[docs][t]\n\n[t]: <${dest}>`, `<${dest}>`, `<a href="${dest}">docs</a>`, `<a href=${dest}>docs</a>`, `[docs](${space}${url})`, `<a href="${space}${url}">docs</a>`);
  }
  for (const text of unlinked) {
    const body = `Follow-up: ${text}`;
    assertEquals(parseFollowUpRefs(body, "o/r"), [], JSON.stringify(body));
    assertEquals([...parseIssueMentions(body, "o/r")], [], JSON.stringify(body));
  }
  for (const text of [`${url} and more`, `${url}\tand more`, `${url}\nand more`, `${url}<br>more`, `${url} \u00a0/../21`, `[docs](${url})\u00a0and more`, `[docs]( ${url} )`, `<a href=" ${url} ">docs</a>`]) {
    const body = `Follow-up: ${text}`;
    assertEquals(parseFollowUpRefs(body, "o/r").map((r) => `${r.repo}#${r.number}`), ["o/x#20"], JSON.stringify(body));
    assertEquals([...parseIssueMentions(body, "o/r")], ["o/x#20"], JSON.stringify(body));
  }
  // The space after a closed link is text again, so it still separates the reference that follows.
  for (const body of ["[docs](https://example.com/x)\u00a0o/x#20", "<https://example.com/x>\u00a0o/x#20"]) assertEquals([...parseIssueMentions(body, "o/r")], ["o/x#20"], body);
  assertEquals([...parseIssueMentions(`${url}\ue000`, "o/r")], [], "a private-use character is no space");
});

test("#2112 review: a URL GitHub does not link names nothing, wherever it is cut, in either reader", () => {
  const unlinked: string[] = [];
  for (const url of ["github.com/o/x/issues/20", "GitHub.com/o/x/issues/20", "xhttps://github.com/o/x/issues/20"]) {
    for (const rest of ["", ".", "?q=1", ...["\u00a0", "\u3000", ",", ";", "'", "|", "(", ")", "[", "`", "\"", "<b></b>", " "].map((cut) => `${cut}/../21`)]) unlinked.push(`${url}${rest}`);
  }
  for (const text of unlinked) {
    for (const body of [text, `**${text}**`, `<!-- ${text} -->`, `<div>\n${text}\n</div>`, `    ${text}`].map((t) => `Follow-up: ${t}`)) {
      assertEquals(parseFollowUpRefs(body, "o/r"), [], JSON.stringify(body));
      assertEquals([...parseIssueMentions(body, "o/r")], [], JSON.stringify(body));
    }
  }
});

test("#2112 review: a destination is validated as written, before any space in it is masked, in either reader", () => {
  const url = "https://github.com/o/x/issues/20";
  for (const space of ["\u00a0", "\u3000", "\ufeff", "\u2028"]) {
    for (const suffix of ["?q=1", "#x", "/", "?"]) {
      const dest = `${url}${suffix}${space}`;
      for (const link of [dest, `<a href="${dest}">docs</a>`, `<div>\n<a href='${dest}'>docs</a>\n</div>`, `[docs](<${dest}>)`, `[docs](${dest})`, `[docs][t]\n\n[t]: <${dest}>`]) {
        const body = `Follow-up: ${link}`;
        assertEquals(parseFollowUpRefs(body, "o/r"), [], JSON.stringify(body));
        assertEquals([...parseIssueMentions(body, "o/r")], [], JSON.stringify(body));
      }
    }
  }
  for (const space of ["", " ", "\t", "\n"]) {
    for (const dots of [".", ".."]) {
      const body = `Follow-up: <a href="${url}/${dots}${space}">docs</a>`;
      assertEquals(parseFollowUpRefs(body, "o/r"), [], JSON.stringify(body));
      assertEquals([...parseIssueMentions(body, "o/r")], [], JSON.stringify(body));
    }
  }
});

test("#2112 review: reading references stays fast on malformed link floods", () => {
  for (const flood of ["[", "[a](b", "<a href=x>", "<a ", "<a b=\"", "\n<div>\n<a b", "<a href=x>\n\n", "<div>\n<!--\n\n", "**a", "*a_", "<!--", "`", "*", "_", "*.", "._", "https://a.b\u00a0", "https://a.b\u00a0 "]) {
    const start = Date.now();
    parseIssueMentions(`Follow-up: #20 ${flood.repeat(Math.floor(64_000 / flood.length))}`, "o/r");
    parseIssueMentions(`${flood.repeat(Math.floor(64_000 / flood.length))}x`, "o/r");
    assert(Date.now() - start < 2000, `${flood}: ${Date.now() - start}ms`);
  }
});

test("#1259 the scope classifier reads the SAME tracker vocabulary the harvest parses", () => {
  const prompt = readFileSync(join(APP_ROOT, "resources/prompts/scope-classify.md"), "utf8");
  const feature = readFileSync(join(APP_ROOT, "resources/prompts/feature.md"), "utf8");
  for (const kw of FOLLOW_UP_TRACKER_KEYWORDS) {
    assertStringIncludes(prompt, `${kw}: #`);
    assertStringIncludes(feature, `${kw}: #`);
    assertEquals(parseFollowUpRefs(`${kw}: #5`, "o/r").length, 1);
  }
});

test("#1259 provenance marker: round-trips by PR or branch; the prompts teach it", () => {
  const m = followUpProvenanceMarker({ parent: "o/r#1", branch: "feat/issue-1", run: "issue-1" });
  assertEquals(m, "<!-- nwf:followup parent=o/r#1 branch=feat/issue-1 run=issue-1 -->");
  const p = parseFollowUpProvenance(`body\n\n${m}`);
  assert(provenanceNames(p, "o/r#7", "feat/issue-1", "o/r#1"));
  assert(!provenanceNames(p, "o/r#7", "feat/other", "o/r#1"));
  // A branch is not a run identity: the branch fallback must also name THIS PR's parent.
  assert(!provenanceNames(p, "o/r#7", "feat/issue-1", "o/r#2"));
  assert(!provenanceNames(p, "o/r#7", "feat/issue-1"));
  assert(provenanceNames(parseFollowUpProvenance("<!-- nwf:followup parent=o/r#1 pr=o/r#7 run=x -->"), "O/R#7", null));
  // The auto-accept follow-up's legacy marker is the same fact.
  assert(provenanceNames(parseFollowUpProvenance("<!-- nwf:auto-accept-followup o/r#7@abc -->"), "o/r#7", null));
  assertEquals(parseFollowUpProvenance("no marker"), null);
  for (const f of ["feature.md", "plan.md", "fix-ci.md"]) {
    assertStringIncludes(readFileSync(join(APP_ROOT, "resources/prompts", f), "utf8"), "<!-- nwf:followup parent=");
  }
});

// ── Policy ──────────────────────────────────────────────────────────────────────────────────────

test("#1259 policy: run override > repo default > task; merge protocol carries followUps", () => {
  assertEquals(resolveFollowUpPolicy(undefined, undefined), "task");
  assertEquals(resolveFollowUpPolicy(undefined, "dispatch"), "dispatch");
  assertEquals(resolveFollowUpPolicy("off", "dispatch"), "off");
  assertEquals(parseMergeProtocol({ followUps: "dispatch" }).followUps, "dispatch");
  assertEquals(parseMergeProtocol({ followUps: "bogus" }).followUps, undefined);
});

test("#1259 decideFollowUp: closed / live / unconfigured skip; dispatch guards fall back to a task", () => {
  const base = { issueState: "open" as const, liveRun: false, repoConfigured: true, agentFiledOrOptedIn: true, depth: 1, parentCount: 0 };
  assertEquals(decideFollowUp({ ...base, policy: "task" }).status, "review");
  assertEquals(decideFollowUp({ ...base, policy: "dispatch" }).status, "approved");
  assertEquals(decideFollowUp({ ...base, policy: "off" }).status, "listed");
  assertEquals(decideFollowUp({ ...base, policy: "dispatch", issueState: "closed" }).status, "skipped");
  assertEquals(decideFollowUp({ ...base, policy: "dispatch", issueState: "pull_request" }).status, "skipped");
  assertEquals(decideFollowUp({ ...base, policy: "task", issueState: "pull_request" }).status, "skipped");
  assertEquals(decideFollowUp({ ...base, policy: "dispatch", liveRun: true }).status, "skipped");
  assertEquals(decideFollowUp({ ...base, policy: "dispatch", handled: true }).status, "skipped");
  assertEquals(decideFollowUp({ ...base, policy: "dispatch", repoConfigured: false }).status, "skipped");
  assertEquals(decideFollowUp({ ...base, policy: "dispatch", depth: 3 }).status, "review");
  assertEquals(decideFollowUp({ ...base, policy: "dispatch", parentCount: 5 }).status, "review");
});

test("#1259 decideFollowUp: an unreadable state never overrides the local live-run / dedup / config guards", () => {
  const base = { issueState: null, liveRun: false, repoConfigured: true, depth: 1, parentCount: 0 };
  for (const policy of ["task", "dispatch", "off"] as const) {
    assertEquals(decideFollowUp({ ...base, policy, liveRun: true }).status, "skipped");
    assertEquals(decideFollowUp({ ...base, policy, handled: true }).status, "skipped");
    assertEquals(decideFollowUp({ ...base, policy, repoConfigured: false }).status, "skipped");
  }
  assertEquals(decideFollowUp({ ...base, policy: "dispatch" }).status, "review");
  assertEquals(decideFollowUp({ ...base, policy: "task" }).status, "review");
  assertEquals(decideFollowUp({ ...base, policy: "off" }).status, "listed");
});

test("#1308 decideFollowUp: a human-filed issue without opt-in is never auto-dispatched", () => {
  const base = { issueState: "open" as const, liveRun: false, repoConfigured: true, depth: 1, parentCount: 0, policy: "dispatch" as const };
  assertEquals(decideFollowUp({ ...base, agentFiledOrOptedIn: false }), { status: "review", reason: FOLLOWUP_NOT_AGENT_FILED_REASON });
  assertEquals(decideFollowUp(base).status, "review");
  assertEquals(decideFollowUp({ ...base, agentFiledOrOptedIn: true }), { status: "approved", reason: FOLLOWUP_AUTO_DISPATCH_REASON });
  assert(issueAgentFiledOrOptedIn({ body: "<!-- nwf:followup parent=o/r#1 branch=feat/x run=x -->", labels: [] }));
  assert(issueAgentFiledOrOptedIn({ body: "", labels: ["NWF:Auto-Dispatch"] }));
  assert(!issueAgentFiledOrOptedIn({ body: "nwf:followup mentioned in prose", labels: ["bug"] }));
});

test("#1308 dispatch policy: a human-filed linked issue goes to review unless opted in", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "dispatch");
    const fake = fakeGithub({ body: "Follow-up: #12, #13, #14", humanIssues: [12, 13], optedIn: [13] });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(started.map((x) => x.split("@")[0]), ["o/r#13", "o/r#14"]);
    const by = Object.fromEntries(followUpsForPr(data, "o/r#7").map((x) => [x.issue_ref, x.status]));
    assertEquals(by, { "o/r#12": "review", "o/r#13": "dispatched", "o/r#14": "dispatched" });
  });
});

test("#1308 an auto-approved follow-up re-checks the repo config at dispatch: auto-dispatch off / repo not enabled never start", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    let policyReads = 0;
    const fake = fakeGithub({ body: "Follow-up: #12" });
    // Harvest sees the repo default `dispatch`; by the dispatch stage the config was switched off.
    const { deps: d, started } = deps(fake, { repoPolicy: async () => (policyReads++ === 0 ? "dispatch" : "off") });
    await pollFollowUps(data, d);
    assertEquals(started, []);
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.status, "review");
  });
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    let configuredReads = 0;
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const { deps: d, started } = deps(fake, { repoPolicy: async () => "dispatch", repoConfigured: () => configuredReads++ === 0 });
    await pollFollowUps(data, d);
    assertEquals(started, []);
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.status, "skipped");
  });
});

test("#1308 a legacy approval (reason NULL) is re-checked, and requeueing reopens a COMPLETED review task", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12, #13" });
    let policy = "task";
    const { deps: d, started, instances } = deps(fake, { repoPolicy: async () => policy });
    await pollFollowUps(data, d);
    assertEquals(instances.length, 1);
    // The operator dispatched both; #13 then reverts to a pre-#1308 policy approval (reason NULL).
    recordReviewDecisions(data, "o/r#7", { dispatch: "#12, #13", hold: "", close: "" }, NOW);
    data.source().db.run("UPDATE followups SET reason = NULL WHERE issue_ref = 'o/r#13'");
    policy = "off";
    await pollFollowUps(data, d);
    // The operator's approval still starts; the ambiguous legacy row fails closed back to review.
    assertEquals(started.map((x) => x.split("@")[0]), ["o/r#12"]);
    assertEquals(followUpsForPr(data, "o/r#7").find((r) => r.issue_ref === "o/r#13")?.status, "review");
    // The completed review task was reopened, so the requeued row gets a fresh human task (once).
    await pollFollowUps(data, d);
    await pollFollowUps(data, d);
    assertEquals(instances.length, 2);
  });
});

test("#1308 a skip probe that outlives its deadline never requeues a row dispatched meanwhile", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    let policy = "task";
    let releaseSlow: ((v: string) => void) | undefined;
    const { deps: d } = deps(fake, {
      repoPolicy: async () => (policy === "slow" ? new Promise<string>((r) => { releaseSlow = r; }) : policy),
    });
    await pollFollowUps(data, d);
    recordReviewDecisions(data, "o/r#7", { dispatch: "#12", hold: "", close: "" }, NOW);
    data.source().db.run("UPDATE followups SET reason = NULL WHERE issue_ref = 'o/r#12'");
    policy = "slow";
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const pass = pollFollowUps(data, d);
      for (let i = 0; i < 50 && releaseSlow === undefined; i++) await new Promise((r) => setImmediate(r));
      mock.timers.tick(60_000);
      await pass;
    } finally {
      mock.timers.reset();
    }
    // A later pass dispatched the row; the timed-out probe's continuation then resolves "off".
    data.source().db.run("UPDATE followups SET status = 'dispatched' WHERE issue_ref = 'o/r#12'");
    releaseSlow?.("off");
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.status, "dispatched");
  });
});

test("#1308 one issue named by two merged PRs in the same pass is dispatched exactly once", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedMergedPr(data, 8);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const { deps: d, started } = deps(fake, { repoPolicy: async () => "dispatch" });
    await pollFollowUps(data, d);
    await pollFollowUps(data, d);
    assertEquals(started.length, 1);
  });
});

test("#1308 a stale pr.followups-apply delivery (not the CURRENT review instance) never moves rows", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const { deps: d } = deps(fake, { repoPolicy: async () => "task" });
    await pollFollowUps(data, d);
    const key = data.source().db.all<{ review_process_key: string }>("SELECT review_process_key FROM followup_harvests WHERE pr_key = 'o/r#7'")[0]?.review_process_key;
    // A different (old) instance's redelivery is rejected; the current one applies; a replay of it is a no-op.
    assertEquals(recordReviewDecisions(data, "o/r#7", { dispatch: "", hold: "#12", close: "" }, NOW, "999"), { approved: 0, held: 0, close: 0 });
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.status, "review");
    assertEquals(recordReviewDecisions(data, "o/r#7", { dispatch: "#12", hold: "", close: "" }, NOW, String(key)), { approved: 1, held: 0, close: 0 });
    assertEquals(recordReviewDecisions(data, "o/r#7", { dispatch: "", hold: "#12", close: "" }, NOW, String(key)), { approved: 0, held: 0, close: 0 });
  });
});

test("#1308 the dispatch-time policy check uses the fail-closed dispatchRepoPolicy read, not the cached one", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const { deps: d, started } = deps(fake, {
      repoPolicy: async () => "dispatch",
      dispatchRepoPolicy: async () => {
        throw new Error("unreadable");
      },
    });
    await pollFollowUps(data, d);
    assertEquals(started, []);
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.status, "approved");
  });
});

test("#1308 a FAILED start does not block a sibling approval of the same issue in the same pass", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedMergedPr(data, 8);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const started: string[] = [];
    let calls = 0;
    let failing = false;
    const { deps: d } = deps(fake, {
      repoPolicy: async () => "task",
      dispatch: {
        async start(ref: string) {
          if (failing && calls++ === 0) throw new Error("admission refused");
          started.push(ref);
        },
      },
    });
    await pollFollowUps(data, d);
    // Two merged PRs' rows for the same issue are both operator-approved before the next pass.
    data.source().db.run("UPDATE followups SET status = 'approved', reason = ? WHERE issue_ref = 'o/r#12'", [FOLLOWUP_OPERATOR_APPROVED_REASON]);
    assertEquals(data.source().db.all("SELECT 1 FROM followups WHERE status = 'approved'").length, 2);
    failing = true;
    await pollFollowUps(data, d);
    assertEquals(started, ["o/r#12"]);
  });
});

test("#1259 applyReviewDecisions: an unnamed ref is HELD, never silently dispatched", () => {
  const d = applyReviewDecisions(["o/r#1", "o/r#2", "o/r#3", "o/r#4"], { dispatch: "#1, #4", hold: "#4", close: "o/r#3" }, "o/r");
  assertEquals([...d.entries()], [
    ["o/r#1", "approved"],
    ["o/r#2", "held"],
    ["o/r#3", "close"],
    ["o/r#4", "held"],
  ]);
});

test("#2021 an incomplete commit list harvests what is readable, raises ONE notice and never retries", async () => {
  await withData(async (data) => {
    await seedMergedPr(data);
    await seedFeature(data, 1, 7);
    const comments: string[] = [];
    const fake = fakeGithub({ body: "Closes #1\n\nDeferred-to: #12", commitsIncomplete: { readable: 250, total: 281 }, comments });
    const { deps: d } = deps(fake);
    const r1 = await pollFollowUps(data, d);
    assertEquals(r1.harvested, 1);
    assertEquals(followUpsForPr(data, "o/r#7").map((r) => r.issue_ref), ["o/r#12"]);
    assertEquals(comments.length, 1);
    assertStringIncludes(comments[0] ?? "", "250 of this PR's 281 commits");
    const r2 = await pollFollowUps(data, d);
    assertEquals(r2.harvested, 0);
    assertEquals(fake.calls.prTexts, 1);
    assertEquals(comments.length, 1);
  });
});

const INCOMPLETE = { body: "Closes #1", commitsIncomplete: { readable: 250, total: 281 } };
const at = (ms: number) => new Date(NOW.getTime() + ms);

test("#2021 an unreadable marker scan never posts the notice; it posts once absence is confirmed", async () => {
  await withData(async (data) => {
    await seedMergedPr(data);
    const comments: string[] = [];
    const fake = fakeGithub({ ...INCOMPLETE, comments });
    const scan = fake.github.hasComment;
    fake.github.hasComment = async () => null;
    const logs: string[] = [];
    const { deps: d } = deps(fake, { log: (m) => logs.push(m) });
    assertEquals((await pollFollowUps(data, d)).harvested, 1);
    assertEquals(comments.length, 0);
    assertEquals(logs.some((l) => l.includes("PR comments unreadable")), true);
    fake.github.hasComment = scan;
    await pollFollowUps(data, { ...d, now: at(30_000) });
    assertEquals(comments.length, 0, "backoff holds");
    await pollFollowUps(data, { ...d, now: at(60_000) });
    await pollFollowUps(data, { ...d, now: at(3_600_000) });
    assertEquals(comments.length, 1);
    assertEquals(fake.calls.prTexts, 1);
  });
});

test("#2021 a failed notice post is retried after the harvest finalized, without re-reading commits or duplicating", async () => {
  // `lands`: the comment reached GitHub but its response was lost, so the retry must adopt it.
  for (const lands of [false, true]) {
    await withData(async (data) => {
      await seedMergedPr(data);
      const comments: string[] = [];
      const fake = fakeGithub({ ...INCOMPLETE, comments });
      const post = fake.github.commentIssue;
      fake.github.commentIssue = async (repo, n, body) => {
        if (lands) await post(repo, n, body);
        throw new Error("HTTP 502");
      };
      const { deps: d } = deps(fake);
      assertEquals((await pollFollowUps(data, d)).harvested, 1);
      fake.github.commentIssue = post;
      await pollFollowUps(data, { ...d, now: at(60_000) });
      await pollFollowUps(data, { ...d, now: at(3_600_000) });
      assertEquals(comments.length, 1);
      assertEquals(fake.calls.prTexts, 1);
    });
  }
});

test("#2021 no notice is posted for a harvest that fails and is retried", async () => {
  await withData(async (data) => {
    await seedMergedPr(data);
    const comments: string[] = [];
    const fake = fakeGithub({ ...INCOMPLETE, comments });
    const search = fake.github.issuesWithProvenance;
    fake.github.issuesWithProvenance = async () => {
      throw new Error("HTTP 502");
    };
    const { deps: d } = deps(fake);
    assertEquals((await pollFollowUps(data, d)).harvested, 0);
    assertEquals(comments.length, 0);
    fake.github.issuesWithProvenance = search;
    assertEquals((await pollFollowUps(data, d)).harvested, 1);
    assertEquals(comments.length, 1);
  });
});

test("#2021 a permanently undeliverable notice stops being retried when its window closes", async () => {
  await withData(async (data) => {
    await seedMergedPr(data);
    const fake = fakeGithub(INCOMPLETE);
    let posts = 0;
    fake.github.commentIssue = async () => {
      posts++;
      throw new Error("HTTP 403");
    };
    const { deps: d } = deps(fake);
    await pollFollowUps(data, d);
    await pollFollowUps(data, { ...d, now: at(FOLLOWUP_NOTICE_WINDOW_MS) });
    assertEquals(posts, 2);
    await pollFollowUps(data, { ...d, now: at(2 * FOLLOWUP_NOTICE_WINDOW_MS) });
    assertEquals(posts, 2);
  });
});

/** Wrap every async method so another handler's transaction is OPEN when the call returns, and rolls back
 *  shortly after: any write the caller then makes outside the write queue joins it and is lost. */
function underRollbacks<T extends object>(data: DataLayer, target: T): T {
  return new Proxy(target, {
    get(t, k) {
      const fn = Reflect.get(t, k);
      if (typeof fn !== "function") return fn;
      return async (...args: unknown[]) => {
        const out = await Reflect.apply(fn, t, args);
        await openRolledBackTx(data);
        return out;
      };
    },
  });
}

test("#2021 no write of the pass is lost to another handler's rolled-back transaction", async () => {
  // Harvest, notice (delivered / failed), review claim, then dispatch, skip and close (succeeded / failed).
  const run = async (hostile: boolean, failing: boolean) => {
    let state: unknown;
    await withData(async (data) => {
      await seedMergedPr(data);
      await seedFeature(data, 1, 7);
      const comments: string[] = [];
      const fake = fakeGithub({ body: "Closes #1\n\nFollow-up: #12, #13, #14", commitsIncomplete: { readable: 250, total: 281 }, comments });
      // A value-shaped failure, so the wrapper still opens its transaction first.
      if (failing) fake.github.hasComment = async () => null;
      const { deps: d, started, instances } = deps(fake);
      const wrapped: FollowUpPassDeps = hostile
        ? { ...d, github: underRollbacks(data, d.github), engine: underRollbacks(data, d.engine), dispatch: underRollbacks(data, d.dispatch) }
        : d;
      const settle = () => serialSync(() => undefined);
      const results = [await pollFollowUps(data, wrapped)];
      await settle();
      recordReviewDecisions(data, "o/r#7", { dispatch: "#12, #13", hold: "", close: "#14" }, NOW);
      const issueState = fake.github.issueState;
      fake.github.issueState = async (repo, n) => (n === 13 ? "closed" : failing ? null : issueState(repo, n));
      for (const ms of [60_000, 3_600_000]) {
        results.push(await pollFollowUps(data, { ...wrapped, now: at(ms) }));
        await settle();
      }
      const db = data.source().db;
      state = { results, started, comments, closed: fake.closed, reads: fake.calls.prTexts, instances: instances.length, rows: followUpsForPr(data, "o/r#7"), harvests: db.all("SELECT * FROM followup_harvests") };
    });
    return state;
  };
  for (const failing of [false, true]) assertEquals(await run(true, failing), await run(false, failing));
});

test("#2021 the operator's review decisions survive another handler's rolled-back transaction", async () => {
  await withData(async (data) => {
    await seedMergedPr(data);
    const { deps: d } = deps(fakeGithub({ body: "Follow-up: #12" }));
    await pollFollowUps(data, d);
    const processInstanceKey = data.source().db.all<{ k: string }>("SELECT review_process_key AS k FROM followup_harvests")[0]?.k;
    const other = await openRolledBackTx(data);
    await followUpsApply({ processInstanceKey, variables: { followupPrKey: "o/r#7", dispatch: "#12" } } as never, { data, log: { info() {} } } as never);
    await other.done;
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.status, "approved");
  });
});

test("#2021 an approval queued ahead of the review claim never opens an empty review task", async () => {
  await withData(async (data) => {
    const db = data.source().db;
    db.run("INSERT INTO followup_harvests (pr_key, harvested_at, followup_count, skipped) VALUES ('o/r#7', ?, 1, 0)", [NOW.toISOString()]);
    db.run(
      "INSERT INTO followups (pr_key, issue_ref, issue_url, source, parent_ref, depth, policy, status, base_branch, converge, auto_merge, created_at, updated_at) " +
        "VALUES ('o/r#7', 'o/r#12', 'https://github.com/o/r/issues/12', 'linked', 'o/r#1', 0, 'task', 'review', 'main', 1, 0, 't', 't')",
    );
    // Another handler holds the write queue; the operator's approval is queued behind it, so the pass
    // snapshots the row as `review` but its claim commits only after the approval.
    let release = () => {};
    const held = serialSync(() => new Promise<void>((r) => { release = r; }));
    const approval = serialSync(() => approveFollowUp(data, "o/r#7", "o/r#12", NOW));
    const { deps: d, instances } = deps(fakeGithub({}));
    const pass = pollFollowUps(data, d);
    await new Promise((r) => setImmediate(r));
    release();
    await Promise.all([held, approval]);
    const r = await pass;
    // No review task; the approved row goes straight to the dispatch loop instead.
    assertEquals([r.reviews, instances.length, r.dispatched], [0, 0, 1]);
  });
});

// ── The pass (harvest → task / dispatch), idempotent ────────────────────────────────────────────

test("#1259 task policy: a merged PR with follow-ups opens ONE review task; a second pass adds nothing", async () => {
  await withData(async (data) => {
    await seedMergedPr(data);
    await seedFeature(data, 1, 7);
    const fake = fakeGithub({
      body: "Closes #1\n\nDeferred-to: #12\nTracked-in: other/repo#3",
      commits: ["feat: x\n\nFollow-up: #13"],
      // An issue carrying only the provenance marker (never linked in the PR) is also picked up.
      provenance: [
        { number: 20, body: followUpProvenanceMarker({ parent: "o/r#1", branch: "feat/issue-1", run: "issue-1" }) },
        { number: 21, body: "<!-- nwf:followup parent=o/r#1 branch=feat/someone-else run=x -->" },
      ],
    });
    const { deps: d, instances, started } = deps(fake);
    const r1 = await pollFollowUps(data, d);
    assertEquals([r1.harvested, r1.reviews, r1.dispatched], [1, 1, 0]);
    const rows = followUpsForPr(data, "o/r#7");
    assertEquals(rows.map((r) => `${r.issue_ref}:${r.status}:${r.source}`).sort(), [
      "o/r#12:review:linked",
      "o/r#13:review:linked",
      "o/r#20:review:provenance",
      "other/repo#3:review:linked",
    ]);
    // The follow-up inherits the parent run's settings.
    assertEquals(rows[0]?.base_branch, "epic/x");
    assertEquals(instances.length, 1);
    assertEquals(instances[0]?.processDefinitionId, "followup-review");
    assertEquals(instances[0]?.followupPrKey, "o/r#7");
    assertStringIncludes(String(instances[0]?.question), "o/r#20");
    // Idempotent: no duplicate rows, no second task, no extra GitHub reads.
    const r2 = await pollFollowUps(data, d);
    assertEquals([r2.harvested, r2.reviews, r2.dispatched], [0, 0, 0]);
    assertEquals(followUpsForPr(data, "o/r#7").length, 4);
    assertEquals(instances.length, 1);
    assertEquals(fake.calls.prTexts, 1);
    assertEquals(started, []);
    // The task is visible to the Tasks inbox (subject + question) until its decisions are recorded.
    assertEquals(await openFollowUpReviewKeys(data), ["100"]);
    assertEquals((await followUpReviewSubjects(data))[0]?.prKey, "o/r#7");
    assertEquals(USER_TASK_KIND_LABELS[FOLLOWUP_REVIEW_ELEMENT], "Follow-up review");

    // The operator decides: dispatch #12, close #13, the rest held.
    assertEquals(recordReviewDecisions(data, "o/r#7", { dispatch: "#12", hold: "", close: "#13" }, NOW), { approved: 1, held: 2, close: 1 });
    assertEquals(await openFollowUpReviewKeys(data), []);
    const r3 = await pollFollowUps(data, d);
    assertEquals([r3.dispatched, r3.closed], [1, 1]);
    assertEquals(started, ["o/r#12@epic/x:merge=false:converge=true"]);
    assertEquals(fake.closed, ["o/r#13"]);
    // Replay: a redelivered apply job and another pass change nothing.
    assertEquals(recordReviewDecisions(data, "o/r#7", { dispatch: "#20", hold: "", close: "" }, NOW), { approved: 0, held: 0, close: 0 });
    const r4 = await pollFollowUps(data, d);
    assertEquals([r4.dispatched, r4.closed], [0, 0]);
    assertEquals(started.length, 1);
    // A held follow-up can still be approved later.
    assert(approveFollowUp(data, "o/r#7", "o/r#20", NOW));
    assertEquals((await pollFollowUps(data, d)).dispatched, 1);
  });
});

test("#1259 dispatch policy: auto-starts with the parent's settings; closed / live-run / handled issues are skipped", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedFeature(data, 1, 7);
    await seedFeature(data, 30, 0, "running", "9030"); // #30 already has a live run
    await seedFeature(data, 31, 0, "running"); // #31: a failed start (no process key) is NOT live
    setFollowUpPolicy(data, "o/r#1", "dispatch");
    const fake = fakeGithub({ body: "Closes #1\nFollow-up: #12, #29, #30, #31", closedIssues: [29] });
    const { deps: d, instances, started } = deps(fake);
    const r = await pollFollowUps(data, d);
    assertEquals([r.reviews, r.dispatched], [0, 2]);
    assertEquals(instances.length, 0);
    assertEquals(started, ["o/r#12@epic/x:merge=false:converge=true", "o/r#31@epic/x:merge=false:converge=true"]);
    const by = Object.fromEntries(followUpsForPr(data, "o/r#7").map((x) => [x.issue_ref, x.status]));
    assertEquals(by, { "o/r#12": "dispatched", "o/r#29": "skipped", "o/r#30": "skipped", "o/r#31": "dispatched" });
    // A second merged PR naming the already-dispatched #12 does not dispatch it again.
    await seedMergedPr(data, 8);
    const fake2 = fakeGithub({ body: "Follow-up: #12" });
    setFollowUpPolicy(data, "o/r#8", "dispatch");
    const { deps: d2, started: started2 } = deps(fake2);
    await pollFollowUps(data, d2);
    assertEquals(started2, []);
    assertEquals(followUpsForPr(data, "o/r#8")[0]?.status, "skipped");
  });
});

test("#1259 dispatch policy: a converging run whose PR is still in review is live; a PR ref is never an issue", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedFeature(data, 1, 7);
    // #40 is converging on PR #41, still waiting for review: it owns its issue and must not restart.
    await seedFeature(data, 40, 41, "converging", "9040");
    await data.table("pull_requests", "pr_key").insert({ pr_key: "o/r#41", repo: "o/r", number: 41, url: "https://github.com/o/r/pull/41", status: "waiting_review", process_key: "9041", created_at: "t", updated_at: "t" });
    // #42 is converging on a PR that has already merged: no longer live.
    await seedFeature(data, 42, 43, "converging", "9042");
    await seedMergedPr(data, 43);
    setFollowUpPolicy(data, "o/r#1", "dispatch");
    const fake = fakeGithub({ body: "Closes #1\nFollow-up: #40, #42, #44", pullRequests: [44] });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(started, ["o/r#42@epic/x:merge=false:converge=true"]);
    const by = Object.fromEntries(followUpsForPr(data, "o/r#7").map((x) => [x.issue_ref, x.status]));
    assertEquals(by, { "o/r#40": "skipped", "o/r#42": "dispatched", "o/r#44": "skipped" });
  });
});

test("#1259 dispatch policy: an issue owned by a live epic plan (no feature run) is live, incl. a done plan still converging", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedFeature(data, 1, 7);
    const plan = (n: number, status: string) =>
      data.table("plans", "plan_key").insert({ plan_key: `o/r#${n}`, repo: "o/r", issue_number: n, issue_url: "u", status, process_key: `P${n}`, created_at: "t", updated_at: "t" });
    await plan(50, "dispatched"); // a live epic
    await plan(52, "done"); // done, slice PRs still converging
    await plan(54, "done"); // done and delivered
    setFollowUpPolicy(data, "o/r#1", "dispatch");
    const fake = fakeGithub({ body: "Closes #1\nFollow-up: #50, #52, #54" });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, { ...d, planDelivery: async (p) => (p.plan_key === "o/r#52" ? "converging" : "delivered") });
    assertEquals(started, ["o/r#54@epic/x:merge=false:converge=true"]);
    const by = Object.fromEntries(followUpsForPr(data, "o/r#7").map((x) => [x.issue_ref, x.status]));
    assertEquals(by, { "o/r#50": "skipped", "o/r#52": "skipped", "o/r#54": "dispatched" });
  });
});

test("#1259 dispatch policy: the per-parent cap falls back to a review task", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedFeature(data, 1, 7);
    setFollowUpPolicy(data, "o/r#7", "dispatch");
    const fake = fakeGithub({ body: "Follow-up: #11, #12, #13, #14, #15, #16" });
    const { deps: d, instances, started } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(started.length, 5);
    assertEquals(instances.length, 1);
    const review = followUpsForPr(data, "o/r#7").filter((x) => x.status === "review");
    assertEquals(review.length, 1);
    assertStringIncludes(String(review[0]?.reason), "cap");
  });
});

test("#1259 off policy lists only; old merges are never back-filled; a failed start retries with backoff", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedMergedPr(data, 6, "2026-10-01T00:00:00Z"); // merged long before — outside the harvest window
    setFollowUpPolicy(data, "o/r#7", "off");
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const { deps: d, instances } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.status, "listed");
    assertEquals(followUpsForPr(data, "o/r#6").length, 0);
    assertEquals(instances.length, 0);

    assert(approveFollowUp(data, "o/r#7", "o/r#12", NOW));
    let fail = true;
    const tries: string[] = [];
    const failing = deps(fake, {
      dispatch: {
        async start(ref: string) {
          tries.push(ref);
          if (fail) throw new Error("engine down");
        },
      },
    }).deps;
    await pollFollowUps(data, failing);
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.dispatch_error, "engine down");
    await pollFollowUps(data, failing); // within backoff: not retried
    assertEquals(tries.length, 1);
    fail = false;
    await pollFollowUps(data, { ...failing, now: new Date(NOW.getTime() + followUpBackoffMs(1) + 1) });
    assertEquals(tries.length, 2);
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.status, "dispatched");
  });
});

test("#1259 a failing close backs off instead of retrying (and re-commenting) every pass", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "off");
    const fake = fakeGithub({ body: "Follow-up: #12" });
    let calls = 0;
    let fail = true;
    fake.github.closeIssue = async () => {
      calls++;
      if (fail) throw new Error("403");
    };
    const { deps: d } = deps(fake);
    await pollFollowUps(data, d);
    data.source().db.run("UPDATE followups SET status = 'close' WHERE pr_key = 'o/r#7'");
    await pollFollowUps(data, d);
    await pollFollowUps(data, d); // within backoff: not retried
    assertEquals(calls, 1);
    fail = false;
    await pollFollowUps(data, { ...d, now: new Date(NOW.getTime() + followUpBackoffMs(1) + 1) });
    assertEquals(calls, 2);
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.status, "closed");
  });
});

test("#1259 a close whose attribution comment fails retries only the comment, never skips the row", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "off");
    const closedIssues: number[] = [];
    const fake = fakeGithub({ body: "Follow-up: #12", closedIssues });
    let closes = 0;
    let comments = 0;
    let failComment = true;
    fake.github.closeIssue = async (_repo, n) => {
      closes++;
      closedIssues.push(n);
    };
    fake.github.commentIssue = async () => {
      comments++;
      if (failComment) throw new Error("502");
    };
    const { deps: d } = deps(fake);
    await pollFollowUps(data, d);
    data.source().db.run("UPDATE followups SET status = 'close' WHERE pr_key = 'o/r#7'");
    await pollFollowUps(data, d);
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.status, "close");
    failComment = false;
    await pollFollowUps(data, { ...d, now: new Date(NOW.getTime() + followUpBackoffMs(1) + 1) });
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.status, "closed");
    assertEquals(closes, 1);
    assertEquals(comments, 2);
  });
});

test("#1259 an approved follow-up whose issue closed meanwhile is skipped; an unreadable state retries", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedFeature(data, 1, 7);
    setFollowUpPolicy(data, "o/r#1", "dispatch");
    const closedIssues: number[] = [];
    const fake = fakeGithub({ body: "Closes #1\nFollow-up: #12, #13", closedIssues });
    let unreadable = true;
    const inner = fake.github.issueState;
    // Harvest sees both open; then #12 closes and #13's state cannot be read at dispatch time.
    let harvested = false;
    fake.github.issueState = async (repo, n) => {
      if (!harvested) return inner(repo, n);
      if (n === 13 && unreadable) return null;
      return n === 12 ? "closed" : "open";
    };
    const { deps: d, started } = deps(fake, {
      dispatch: {
        async start() {
          throw new Error("unused");
        },
      },
    });
    // First pass: harvest only (start throws), so rows stay approved for the next pass.
    await pollFollowUps(data, d);
    harvested = true;
    const { deps: d2, started: s2 } = deps(fake);
    await pollFollowUps(data, { ...d2, now: new Date(NOW.getTime() + 24 * 3600_000) });
    assertEquals(started, []);
    assertEquals(s2, []);
    const by = Object.fromEntries(followUpsForPr(data, "o/r#7").map((x) => [x.issue_ref, x.status]));
    assertEquals(by, { "o/r#12": "skipped", "o/r#13": "approved" });
    unreadable = false;
    await pollFollowUps(data, { ...d2, now: new Date(NOW.getTime() + 48 * 3600_000) });
    assertEquals(s2, ["o/r#13@epic/x:merge=false:converge=true"]);
  });
});

test("#1259 a converged PR is still merge-probed long after it converged (window applies to merges only)", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    data.source().db.run("UPDATE pull_requests SET status = 'converged', merged_at = NULL, updated_at = '2000-01-01T00:00:00.000Z' WHERE pr_key = 'o/r#7'");
    const fake = fakeGithub({ body: "Follow-up: #12" });
    let probes = 0;
    fake.github.isMerged = async () => {
      probes++;
      return true;
    };
    const { deps: d } = deps(fake);
    const r = await pollFollowUps(data, d);
    assertEquals([probes, r.harvested], [1, 1]);
  });
});

test("#1259 a probe-confirmed merge older than the window is finalized empty (no backfill)", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    data.source().db.run("UPDATE pull_requests SET status = 'converged', merged_at = NULL WHERE pr_key = 'o/r#7'");
    const fake = fakeGithub({ body: "Follow-up: #12", mergedAt: "2000-01-01T00:00:00.000Z" });
    const { deps: d, started } = deps(fake);
    const r = await pollFollowUps(data, d);
    assertEquals([r.harvested, started.length, followUpsForPr(data, "o/r#7").length], [0, 0, 0]);
    assertEquals(data.source().db.all<{ followup_count: number }>("SELECT followup_count FROM followup_harvests WHERE pr_key = 'o/r#7'").map((h) => h.followup_count), [0]);
  });
});

test("#1259 a locally merged row whose GitHub merge is older than the window is finalized empty", async () => {
  await withData(async (data) => {
    // Recovered months-old PR: local `merged_at` is reconciliation time (in-window), GitHub's is not.
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12", mergedAt: "2000-01-01T00:00:00.000Z" });
    const { deps: d, started } = deps(fake);
    const r = await pollFollowUps(data, d);
    assertEquals([r.harvested, started.length, followUpsForPr(data, "o/r#7").length], [0, 0, 0]);
    assertEquals(data.source().db.all<{ followup_count: number }>("SELECT followup_count FROM followup_harvests WHERE pr_key = 'o/r#7'").map((h) => h.followup_count), [0]);
  });
});

test("#1259 a raise-only PR merged before the window is not harvested", async () => {
  await withData(async (data) => {
    await seedFeature(data, 1, 9, "opened");
    data.source().db.run("UPDATE feature_runs SET converge = 0 WHERE feature_key = 'o/r#1'");
    const { deps: d } = deps(fakeGithub({ body: "Follow-up: #12", mergedAt: "2000-01-01T00:00:00.000Z" }));
    const r = await pollFollowUps(data, d);
    assertEquals([r.harvested, followUpsForPr(data, "o/r#9").length], [0, 0]);
  });
});

test("#1259 a probe-confirmed merge with an unreadable merge time fails closed (retried)", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    data.source().db.run("UPDATE pull_requests SET status = 'converged', merged_at = NULL WHERE pr_key = 'o/r#7'");
    const { deps: d } = deps(fakeGithub({ body: "Follow-up: #12", mergedAt: null }));
    await pollFollowUps(data, d);
    assertEquals(data.source().db.all("SELECT 1 FROM followup_harvests WHERE pr_key = 'o/r#7'").length, 0);
  });
});

test("#1259 an unmerged converged PR is merge-probed at most once per throttle window", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    data.source().db.run("UPDATE pull_requests SET status = 'converged', merged_at = NULL WHERE pr_key = 'o/r#7'");
    const fake = fakeGithub({ body: "Follow-up: #12" });
    let probes = 0;
    fake.github.isMerged = async () => {
      probes++;
      return false;
    };
    const { deps: d } = deps(fake);
    await pollFollowUps(data, d);
    await pollFollowUps(data, { ...d, now: new Date(NOW.getTime() + 60_000) });
    assertEquals(probes, 1);
    await pollFollowUps(data, { ...d, now: new Date(NOW.getTime() + FOLLOWUP_MERGE_PROBE_MS + 1) });
    assertEquals(probes, 2);
  });
});

test("#1259 a follow-up already dispatched from another merged PR is never dispatched again", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedMergedPr(data, 8);
    setFollowUpPolicy(data, "o/r#7", "off");
    setFollowUpPolicy(data, "o/r#8", "off");
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, d);
    assert(approveFollowUp(data, "o/r#7", "o/r#12", NOW));
    await pollFollowUps(data, d);
    assertEquals(started.length, 1);
    assert(approveFollowUp(data, "o/r#8", "o/r#12", NOW));
    await pollFollowUps(data, d);
    assertEquals(started.length, 1);
    assertEquals(followUpsForPr(data, "o/r#8")[0]?.status, "skipped");
  });
});

// ── The review process (real WASM engine) ───────────────────────────────────────────────────────

const engines: WasmEngineClient[] = [];
after(async () => {
  for (const e of engines) await e.close?.();
});

test("#1259 followup-review.bpmn: parks on ONE review task whose lists reach pr.followups-apply", async () => {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([
    { name: "followup-review.bpmn", content: readFileSync(join(APP_ROOT, "resources/processes/followup-review.bpmn"), "utf8"), contentType: "text/xml" },
  ]);
  const applied: Record<string, unknown>[] = [];
  await engine.registerWorker("pr.followups-apply", (job) => {
    applied.push((job as { variables: Record<string, unknown> }).variables);
    return { approvedCount: 1, heldCount: 0, closeCount: 0 };
  });
  await engine.createInstance({ processDefinitionId: "followup-review", variables: { followupPrKey: "o/r#7", followupPrUrl: "", question: "q", dispatch: "o/r#12", hold: "", close: "" } });
  const tasks = (await engine.searchUserTasks({})).filter((t) => t.elementId === FOLLOWUP_REVIEW_ELEMENT);
  assertEquals(tasks.length, 1);
  const task = tasks[0];
  assert(task);
  await engine.completeUserTask(task.userTaskKey, { dispatch: "#12", hold: "#13", close: "" });
  await engine.advanceTime(1);
  assertEquals(applied.length, 1);
  assertEquals([applied[0]?.followupPrKey, applied[0]?.dispatch, applied[0]?.hold], ["o/r#7", "#12", "#13"]);
});

// ── UI ──────────────────────────────────────────────────────────────────────────────────────────

test("#1259 the Follow-ups page lists the followups table and the nav links it; Tasks still counts user_tasks", () => {
  const page = JSON.parse(readFileSync(join(APP_ROOT, "pages/followups.page.json"), "utf8"));
  const grid = page.nodes.find((n: { type: string }) => n.type === "dataGrid");
  assertEquals(grid.props.data.table, "followups");
  const nav = JSON.parse(readFileSync(join(APP_ROOT, "pages/_nav.json"), "utf8"));
  const items: Array<{ page: string; badge?: { table: string } }> = nav.props.items;
  assert(items.some((i) => i.page === "followups"));
  // The follow-up review is a user task, so the Tasks badge (user_tasks) counts it.
  assertEquals(items.find((i) => i.page === "tasks")?.badge?.table, "user_tasks");
});

test("#1259 a raise-only (converge:false) feature PR the operator merged is harvested without enrolling it", async () => {
  await withData(async (data) => {
    await seedFeature(data, 1, 9, "opened");
    data.source().db.run("UPDATE feature_runs SET converge = 0 WHERE feature_key = 'o/r#1'");
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const probed: string[] = [];
    fake.github.isMerged = async (prKey: string) => {
      probed.push(prKey);
      return true;
    };
    const { deps: d } = deps(fake);
    const r = await pollFollowUps(data, d);
    assertEquals([probed, r.harvested], [["o/r#9"], 1]);
    assertEquals(
      followUpsForPr(data, "o/r#9").map((f) => f.issue_ref),
      ["o/r#12"],
    );
    assertEquals(data.source().db.all("SELECT 1 FROM pull_requests WHERE pr_key = 'o/r#9'").length, 0);
  });
});

test("#1259 an unmerged raise-only feature PR is merge-probed at most once per throttle window", async () => {
  await withData(async (data) => {
    await seedFeature(data, 1, 9, "opened");
    data.source().db.run("UPDATE feature_runs SET converge = 0 WHERE feature_key = 'o/r#1'");
    const fake = fakeGithub({});
    let probes = 0;
    fake.github.isMerged = async () => {
      probes++;
      return false;
    };
    const { deps: d } = deps(fake);
    await pollFollowUps(data, d);
    await pollFollowUps(data, { ...d, now: new Date(NOW.getTime() + 60_000) });
    assertEquals(probes, 1);
  });
});

test("#1259 an unconfigured cross-repo ref is skipped WITHOUT a state read, so it cannot block valid siblings", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedFeature(data, 1, 7);
    const fake = fakeGithub({ body: "Closes #1\nFollow-up: #12, other/private#5" });
    const inner = fake.github.issueState;
    fake.github.issueState = async (repo, n) => {
      if (repo === "other/private") throw new Error("404 Not Found");
      return inner(repo, n);
    };
    const { deps: d } = deps(fake, { repoConfigured: (repo) => repo === "o/r" });
    const r = await pollFollowUps(data, d);
    assertEquals(r.reviews, 1);
    const by = Object.fromEntries(followUpsForPr(data, "o/r#7").map((x) => [x.issue_ref, x.status]));
    assertEquals(by, { "o/r#12": "review", "other/private#5": "skipped" });
  });
});

test("#1259 a fresh follow-up dispatch drops a settled earlier run's follow-up policy (repo default applies)", async () => {
  await withData(async (data) => {
    setFollowUpPolicy(data, "o/r#12", "off");
    const fake = fakeGithub({});
    const { deps: d } = deps(fake);
    const starter = defaultFollowUpStarter(data, d.engine, async (_repo, base) => base, undefined, async () => ({ probes: [] }));
    await starter.start("o/r#12", "main", false, true);
    assertEquals(readFollowUpPolicy(data, ["o/r#12"]), null);
  });
});

// ── Review round 5 (PR #1264) ───────────────────────────────────────────────────────────────────

test("#1259 a branch-matched issue already harvested under another PR is never re-harvested under a reused branch", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedMergedPr(data, 8);
    setFollowUpPolicy(data, "o/r#7", "off");
    setFollowUpPolicy(data, "o/r#8", "dispatch");
    await seedFeature(data, 1, 7);
    const marker = "<!-- nwf:followup parent=o/r#1 branch=feat/issue-1 run=issue-1 -->";
    const fake = fakeGithub({ body: "Closes #1", provenance: [{ number: 12, body: marker }] });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(followUpsForPr(data, "o/r#7").map((r) => r.issue_ref), ["o/r#12"]);
    assertEquals(followUpsForPr(data, "o/r#8"), []);
    assertEquals(started, []);
  });
});

test("#1519 a branch-matched follow-up filed AFTER the PR merged belongs to a newer run on the reused branch", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "dispatch");
    await seedFeature(data, 1, 7);
    const marker = "<!-- nwf:followup parent=o/r#1 branch=feat/issue-1 run=issue-1 -->";
    // #12 was filed by the older run (before the merge); #13 by a restarted run after it merged.
    const fake = fakeGithub({
      body: "Closes #1",
      mergedAt: "2026-12-16T09:00:00Z",
      provenance: [
        { number: 12, body: marker, createdAt: "2026-12-16T08:00:00Z" },
        { number: 13, body: marker, createdAt: "2026-12-16T09:30:00Z" },
        { number: 14, body: marker, createdAt: null },
      ],
    });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(followUpsForPr(data, "o/r#7").map((r) => r.issue_ref), ["o/r#12"]);
    assertEquals(started.map((s) => s.split("@")[0]), ["o/r#12"]);
  });
});

test("#1519 a follow-up whose marker names this PR is harvested regardless of filing time", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "off");
    const fake = fakeGithub({
      body: "Closes #1",
      mergedAt: "2026-12-16T09:00:00Z",
      provenance: [{ number: 12, body: "<!-- nwf:followup parent=o/r#1 pr=o/r#7 run=issue-1 -->", createdAt: "2026-12-16T09:30:00Z" }],
    });
    const { deps: d } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(followUpsForPr(data, "o/r#7").map((r) => r.issue_ref), ["o/r#12"]);
  });
});

async function seedPriorRun(data: DataLayer, issue: number, prNumber: number): Promise<void> {
  await data.table("followup_prior_runs", "pr_key").insert({ pr_key: `o/r#${prNumber}`, feature_key: `o/r#${issue}`, base_branch: "epic/x", converge: 1, auto_merge: 0, recorded_at: "t" });
}

test("#1519 review: a replaced run's PR merging after a restart does not claim the newer run's pre-merge follow-up", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedPriorRun(data, 1, 7); // run A (PR #7) was replaced by run B, which has no PR yet
    await seedFeature(data, 1, 0, "running");
    setFollowUpPolicy(data, "o/r#7", "dispatch");
    const marker = "<!-- nwf:followup parent=o/r#1 branch=feat/issue-1 run=issue-1 -->";
    const fake = fakeGithub({ body: "Closes #1", mergedAt: "2026-12-16T09:00:00Z", provenance: [{ number: 13, body: marker, createdAt: "2026-12-16T08:30:00Z" }] });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(followUpsForPr(data, "o/r#7"), []);
    assertEquals(started, []);
  });
});

test("#1519 review: a newer PR harvested first never claims an older run's unharvested branch follow-up", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 8);
    await seedPriorRun(data, 1, 7); // the older run's PR #7, not yet harvested
    await seedFeature(data, 1, 8);
    setFollowUpPolicy(data, "o/r#8", "dispatch");
    const marker = "<!-- nwf:followup parent=o/r#1 branch=feat/issue-1 run=issue-1 -->";
    const fake = fakeGithub({ body: "Closes #1", mergedAt: "2026-12-16T09:00:00Z", provenance: [{ number: 12, body: marker, createdAt: "2026-12-15T08:00:00Z" }] });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(followUpsForPr(data, "o/r#8"), []);
    assertEquals(started, []);
  });
});

test("#1519 review: a restart of a run that never opened a PR still makes a later run's branch match ambiguous", async () => {
  await withData(async (data) => {
    // Run A (no PR yet) is replaced through the real restart history writer; run B then opens PR #8.
    await seedFeature(data, 1, 0, "running");
    data.source().db.run("UPDATE feature_runs SET pr_key = NULL WHERE feature_key = 'o/r#1'");
    await recordPriorRunPr(data, { feature_key: "o/r#1", pr_key: null, base_branch: "epic/x", converge: 1, auto_merge: 0 });
    assertEquals(data.source().db.all("SELECT 1 FROM followup_prior_runs").length, 0);
    data.source().db.run("UPDATE feature_runs SET pr_key = 'o/r#8' WHERE feature_key = 'o/r#1'");
    await seedMergedPr(data, 8);
    setFollowUpPolicy(data, "o/r#8", "dispatch");
    const marker = "<!-- nwf:followup parent=o/r#1 branch=feat/issue-1 run=issue-1 -->";
    const fake = fakeGithub({ body: "Closes #1", mergedAt: "2026-12-16T09:00:00Z", provenance: [{ number: 12, body: marker, createdAt: "2026-12-15T08:00:00Z" }] });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(followUpsForPr(data, "o/r#8"), []);
    assertEquals(started, []);
  });
});

test("#1519 review: a branch match with no proving feature run (epic re-plan / unknown parent) fails closed", async () => {
  await withData(async (data) => {
    // An epic re-plan reuses slice task ids and branches with no feature-run history.
    await seedMergedPr(data, 8);
    setFollowUpPolicy(data, "o/r#8", "dispatch");
    const marker = "<!-- nwf:followup parent=o/r#1 branch=feat/issue-1 run=issue-1 -->";
    const fake = fakeGithub({ body: "Closes #1", mergedAt: "2026-12-16T09:00:00Z", provenance: [{ number: 12, body: marker, createdAt: "2026-12-15T08:00:00Z" }] });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(followUpsForPr(data, "o/r#8"), []);
    assertEquals(started, []);
  });
});

test("#1519 review: a feature run with unknown (pre-upgrade) restart history fails closed", async () => {
  await withData(async (data) => {
    await seedFeature(data, 1, 8);
    data.source().db.run("UPDATE feature_runs SET restarts = 1 WHERE feature_key = 'o/r#1'");
    await seedMergedPr(data, 8);
    setFollowUpPolicy(data, "o/r#8", "dispatch");
    const marker = "<!-- nwf:followup parent=o/r#1 branch=feat/issue-1 run=issue-1 -->";
    const fake = fakeGithub({ body: "Closes #1", mergedAt: "2026-12-16T09:00:00Z", provenance: [{ number: 12, body: marker, createdAt: "2026-12-15T08:00:00Z" }] });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(followUpsForPr(data, "o/r#8"), []);
    assertEquals(started, []);
  });
});

test("#1519 review: case-variant parent rows (O/R#1 and o/r#1) make a branch match ambiguous", async () => {
  await withData(async (data) => {
    // An older PR-less run keyed `O/R#1` and a newer run keyed `o/r#1` that opened PR #8.
    await seedFeature(data, 1, 0, "running");
    data.source().db.run("UPDATE feature_runs SET feature_key = 'O/R#1', pr_key = NULL WHERE feature_key = 'o/r#1'");
    await seedFeature(data, 1, 8);
    assertEquals(data.source().db.all("SELECT 1 FROM feature_runs").length, 2);
    await seedMergedPr(data, 8);
    setFollowUpPolicy(data, "o/r#8", "dispatch");
    const marker = "<!-- nwf:followup parent=o/r#1 branch=feat/issue-1 run=issue-1 -->";
    const fake = fakeGithub({ body: "Closes #1", mergedAt: "2026-12-16T09:00:00Z", provenance: [{ number: 12, body: marker, createdAt: "2026-12-15T08:00:00Z" }] });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(followUpsForPr(data, "o/r#8"), []);
    assertEquals(started, []);
  });
});

test("#1259 a branch-matched marker naming another parent is not harvested", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Closes #2", provenance: [{ number: 12, body: "<!-- nwf:followup parent=o/r#1 branch=feat/issue-1 run=issue-1 -->" }] });
    const { deps: d } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(followUpsForPr(data, "o/r#7"), []);
  });
});

test("#1259 a re-approved row for an unconfigured repo is skipped at dispatch", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "off");
    const fake = fakeGithub({ body: "Follow-up: other/x#5" });
    const { deps: d, started } = deps(fake, { repoConfigured: (repo) => repo === "o/r" });
    await pollFollowUps(data, d);
    assert(approveFollowUp(data, "o/r#7", "other/x#5", NOW));
    await pollFollowUps(data, d);
    assertEquals(started, []);
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.status, "skipped");
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.reason, "repo is not configured for nwf");
  });
});

test("#1259 a follow-up owned by the auto-accept ledger under another PR is never dispatched again", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "off");
    const at = NOW.toISOString();
    data
      .source()
      .db.run(
        "INSERT INTO followups (pr_key, issue_ref, issue_url, source, parent_ref, depth, policy, status, base_branch, converge, auto_merge, created_at, updated_at) VALUES ('o/r#6','o/r#12','u','auto-accept','o/r#1',1,'dispatch','auto-accept','main',1,0,?,?)",
        [at, at],
      );
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, d);
    data.source().db.run("UPDATE followups SET status = 'skipped' WHERE pr_key = 'o/r#7'");
    assert(approveFollowUp(data, "o/r#7", "o/r#12", NOW));
    await pollFollowUps(data, d);
    assertEquals(started, []);
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.reason, "already dispatched from o/r#6");
  });
});

test("#1259 a follow-up review completion never inherits the Dispatch seed for an omitted list", () => {
  assertEquals(normalizeFollowUpReviewCompletion({ close: "#13" }), { close: "#13", dispatch: "", hold: "" });
  assertEquals(normalizeFollowUpReviewCompletion({ dispatch: "#12", hold: "", close: "" }), { dispatch: "#12", hold: "", close: "" });
});

test("#1259 a recorded review is not looked up by the open-task enrichment", async () => {
  await withData(async (data) => {
    data.source().db.run("INSERT INTO followup_harvests (pr_key, harvested_at, followup_count, review_process_key, reviewed_at) VALUES ('o/r#7','t',1,'55','t')");
    assertEquals(await followUpReviewSubjects(data), []);
  });
});

test("#1259 the follow-up starter serializes its override cleanup under the policy lock", async () => {
  await withData(async (data) => {
    let entered!: () => void;
    const inEngine = new Promise<void>((r) => {
      entered = r;
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let k = 500;
    const engine = {
      async createInstance() {
        entered();
        await gate;
        return { processInstanceKey: String(k++) };
      },
    } as unknown as FollowUpPassDeps["engine"];
    const starter = defaultFollowUpStarter(data, engine as never, async (_repo, base) => base, undefined, async () => ({ probes: [] }));
    const run = starter.start("o/r#12", "main", false, true);
    await inEngine;
    // A concurrent operator override taken under the same lock lands AFTER the starter's cleanup.
    const op = withKeyLock(autoAcceptPolicyLockKey("o/r#12"), async () => setFollowUpPolicy(data, "o/r#12", "off"));
    release();
    await Promise.all([run, op]);
    assertEquals(readFollowUpPolicy(data, ["o/r#12"]), "off");
  });
});

test("#1259 followUpParent: a bare PR's non-closing Part of / Refs subject is its parent; a closing ref wins", async () => {
  await withData(async (data) => {
    assertEquals(followUpParent(data, "o/r#9", "Refs #1", "main").parentRef, "o/r#1");
    assertEquals(followUpParent(data, "o/r#9", "Part of #4", "main").parentRef, "o/r#4");
    assertEquals(followUpParent(data, "o/r#9", "Part of #2\nCloses #5", "main").parentRef, "o/r#5");
    assertEquals(followUpParent(data, "o/r#9", "no refs", "main").parentRef, "o/r#9");
  });
});

test("#1259 followUpParent: the PR's CURRENT merge setting overrides the feature/plan flag", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7, "2026-12-16T09:00:00Z", 0);
    await seedFeature(data, 1, 7);
    data.source().db.run("UPDATE feature_runs SET auto_merge = 1 WHERE feature_key = 'o/r#1'");
    assertEquals(followUpParent(data, "o/r#7", null, "main").autoMerge, false);
    data.source().db.run("UPDATE pull_requests SET merge_requested = NULL WHERE pr_key = 'o/r#7'");
    assertEquals(followUpParent(data, "o/r#7", null, "main").autoMerge, true);
    await seedMergedPr(data, 8, "2026-12-16T09:00:00Z", 0);
    data.source().db.run("INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, auto_merge, created_at, updated_at) VALUES ('o/r#50','o/r',50,'u','dispatched',1,'t','t')");
    data.source().db.run("INSERT INTO plan_tasks (plan_key, task_index, task_id, status, pr_key, created_at, updated_at) VALUES ('o/r#50',0,'t1','opened','o/r#8','t','t')");
    assertEquals(followUpParent(data, "o/r#8", null, "main").autoMerge, false);
  });
});

test("#1259 followUpParent: an inherited auto-merge implies converge (raise-only feature later enrolled with auto-merge)", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7, "2026-12-16T09:00:00Z", 1);
    await seedFeature(data, 1, 7);
    data.source().db.run("UPDATE feature_runs SET converge = 0, auto_merge = 0 WHERE feature_key = 'o/r#1'");
    const p = followUpParent(data, "o/r#7", null, "main");
    assertEquals([p.converge, p.autoMerge], [true, true]);
    data.source().db.run("UPDATE pull_requests SET merge_requested = 0 WHERE pr_key = 'o/r#7'");
    assertEquals(followUpParent(data, "o/r#7", null, "main").converge, false);
  });
});

test("#1259 a harvest that saved rows then failed is retried even after the discovery window", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 6, "2026-10-01T00:00:00Z");
    const at = NOW.toISOString();
    data.source().db.run(
      "INSERT INTO followups (pr_key, issue_ref, issue_url, source, parent_ref, depth, policy, status, base_branch, converge, auto_merge, created_at, updated_at) VALUES ('o/r#6','o/r#12','u','linked','o/r#6',1,'task','review','main',1,0,?,?)",
      [at, at],
    );
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const { deps: d, instances } = deps(fake);
    const r = await pollFollowUps(data, d);
    assertEquals(r.harvested, 1);
    assertEquals(instances.length, 1);
  });
});

test("#1259 a follow-up dispatched only via the auto-accept ledger (no followups row) is never dispatched again", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "dispatch");
    data.source().db.run(
      "INSERT INTO auto_accept_decisions (pr_key, head_sha, decision, reason, followup_issue, dispatched_at, created_at) VALUES ('o/r#5','abc','accept','r','o/r#12','2026-09-01T00:00:00Z','t')",
    );
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const { deps: d, started } = deps(fake);
    await pollFollowUps(data, d);
    assertEquals(started, []);
    assertEquals(followUpsForPr(data, "o/r#7")[0]?.reason, "already dispatched from o/r#5");
  });
});

// ── Review round 14 (PR #1264) ──────────────────────────────────────────────────────────────────

test("#1259 a previous run with NO override keeps the repo default after a restart sets one", async () => {
  await withData(async (data) => {
    await seedFeature(data, 12, 7);
    const { deps: d } = deps(fakeGithub({}));
    const starter = defaultFollowUpStarter(data, d.engine, async (_repo, base) => base, undefined, async () => ({ probes: [] }));
    await starter.start("o/r#12", "main", false, true);
    setFollowUpPolicy(data, "o/r#12", "dispatch"); // the restart's override, written after admission
    assertEquals(readFollowUpPolicy(data, ["o/r#7", "o/r#12"]), null);
    assertEquals(readFollowUpPolicy(data, ["o/r#12"]), "dispatch");
  });
});

test("#1259 a re-seeded feature run (pr_key reset) freezes the previous run's policy onto its PR", async () => {
  await withData(async (data) => {
    await seedFeature(data, 12, 7);
    setFollowUpPolicy(data, "o/r#12", "off");
    const { deps: d } = deps(fakeGithub({}));
    const starter = defaultFollowUpStarter(data, d.engine, async (_repo, base) => base, undefined, async () => ({ probes: [] }));
    await starter.start("o/r#12", "main", false, true);
    assertEquals(readFollowUpPolicy(data, ["o/r#12"]), null);
    assertEquals(readFollowUpPolicy(data, ["o/r#7", "o/r#12"]), "off");
  });
});

test("#1308 a restart freezes the previous run's policy onto an ALREADY-HARVESTED PR (pending approvals keep it)", async () => {
  await withData(async (data) => {
    await seedFeature(data, 12, 7);
    data.source().db.run("INSERT INTO followup_harvests (pr_key, harvested_at) VALUES ('o/r#7', '2026-01-01T00:00:00Z')");
    const { deps: d } = deps(fakeGithub({}));
    const starter = defaultFollowUpStarter(data, d.engine, async (_repo, base) => base, undefined, async () => ({ probes: [] }));
    await starter.start("o/r#12", "main", false, true);
    setFollowUpPolicy(data, "o/r#12", "dispatch"); // the restart's override must not leak to the harvested PR
    assertEquals(readFollowUpPolicy(data, ["o/r#7", "o/r#12"]), null);
  });
});

test("#1259 an unreadable repo policy fails the harvest (retried) instead of recording a default", async () => {
  await withData(async (data) => {
    await seedMergedPr(data);
    await seedFeature(data, 1, 7);
    const { deps: d } = deps(fakeGithub({ body: "Closes #1. Follow-up: #12" }), {
      repoPolicy: async () => {
        throw new Error("merge protocol unreadable");
      },
    });
    await pollFollowUps(data, d).catch(() => undefined);
    assertEquals(data.source().db.all("SELECT 1 FROM followup_harvests WHERE pr_key = 'o/r#7'").length, 0);
    assertEquals(followUpsForPr(data, "o/r#7").length, 0);
  });
});

test("#1259 review: a raise-only PR whose run was restarted (pr_key nulled) is still harvested under its run", async () => {
  await withData(async (data) => {
    await seedFeature(data, 1, 9, "opened");
    data.source().db.run("UPDATE feature_runs SET converge = 0 WHERE feature_key = 'o/r#1'");
    const run = data.source().db.all<{ feature_key: string; pr_key: string; base_branch: string; converge: number; auto_merge: number }>(
      "SELECT feature_key, pr_key, base_branch, converge, auto_merge FROM feature_runs WHERE feature_key = 'o/r#1'",
    )[0];
    assert(run);
    await recordPriorRunPr(data, run);
    // The re-seed nulls the old PR key.
    data.source().db.run("UPDATE feature_runs SET pr_key = NULL, status = 'running' WHERE feature_key = 'o/r#1'");
    const fake = fakeGithub({ body: "Follow-up: #12" });
    fake.github.isMerged = async () => true;
    const { deps: d } = deps(fake);
    const r = await pollFollowUps(data, d);
    assertEquals(r.harvested, 1);
    assertEquals(
      data.source().db.all<{ issue_ref: string; parent_ref: string }>("SELECT issue_ref, parent_ref FROM followups WHERE pr_key = 'o/r#9'").map((f) => ({ ...f })),
      [{ issue_ref: "o/r#12", parent_ref: "o/r#1" }],
    );
    assertEquals(followUpParent(data, "o/r#9", null, null).baseBranch, "epic/x");
  });
});

// ── Review round 16 (PR #1264) ──────────────────────────────────────────────────────────────────

test("#1259 an unreadable (e.g. 404) configured-repo follow-up never auto-dispatches nor blocks its valid siblings", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedFeature(data, 1, 7);
    for (const policy of ["task", "dispatch", "off"] as const) {
      setFollowUpPolicy(data, "o/r#1", policy);
      const fake = fakeGithub({ body: "Closes #1\nFollow-up: #13\nFollow-up: #99999" });
      const inner = fake.github.issueState;
      fake.github.issueState = async (repo, n) => (n === 99999 ? null : inner(repo, n));
      const { deps: d } = deps(fake);
      await pollFollowUps(data, d);
      const rows = followUpsForPr(data, "o/r#7");
      const missing = rows.find((r) => r.issue_ref === "o/r#99999");
      const sibling = rows.find((r) => r.issue_ref === "o/r#13");
      // The listing-only `off` opt-out must hold even for an unreadable ref: no review task.
      assertEquals(missing?.status, policy === "off" ? "listed" : "review");
      assertEquals(sibling !== undefined, true);
      assertEquals(data.source().db.all("SELECT 1 FROM followup_harvests WHERE pr_key = 'o/r#7'").length, 1);
      data.source().db.run("DELETE FROM followups");
      data.source().db.run("DELETE FROM followup_harvests");
    }
  });
});

test("#1259 a pending (comment not yet posted) auto-accept follow-up goes through the normal policy, not the auto-accept dispatcher", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "task");
    data
      .source()
      .db.run(
        "INSERT INTO auto_accept_decisions (pr_key, head_sha, decision, reason, followup_issue, followup_url, comment_posted, created_at) VALUES ('o/r#7','abc','accept','r','o/r#12','https://github.com/o/r/issues/12',0,'t')",
      );
    const fake = fakeGithub({ body: "" });
    await pollFollowUps(data, deps(fake).deps);
    const row = followUpsForPr(data, "o/r#7").find((r) => r.issue_ref === "o/r#12");
    assert(row !== undefined);
    assert(row.status !== "auto-accept", `pending acceptance must not be delegated, got ${row.status}`);
  });
});

test("#1259 close revalidates the target like dispatch: closed issue / PR / live run skipped, unreadable retries", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "off");
    const fake = fakeGithub({ body: "Follow-up: #12, #13, #14" });
    const { deps: d } = deps(fake);
    await pollFollowUps(data, d);
    data.source().db.run("UPDATE followups SET status = 'close' WHERE pr_key = 'o/r#7'");
    let unreadable = true;
    fake.github.issueState = async (_repo, n) => {
      if (n === 12) return "closed";
      if (n === 13) return "pull_request";
      return unreadable ? null : "open";
    };
    await pollFollowUps(data, d);
    const by = (ref: string) => followUpsForPr(data, "o/r#7").find((r) => r.issue_ref === ref);
    assertEquals(fake.closed, []);
    assertEquals(by("o/r#12")?.status, "skipped");
    assertEquals(by("o/r#13")?.status, "skipped");
    assertEquals(by("o/r#14")?.status, "close");
    unreadable = false;
    await pollFollowUps(data, { ...d, now: new Date(NOW.getTime() + followUpBackoffMs(1) + 1) });
    assertEquals(fake.closed, ["o/r#14"]);
    assertEquals(by("o/r#14")?.status, "closed");
  });
});

test("#1765 review: a restart records a prior PR whose harvest was SKIPPED, but not a cleanly harvested one", async () => {
  await withData(async (data) => {
    const db = data.source().db;
    db.run("INSERT INTO followup_harvests (pr_key, harvested_at, followup_count, skipped) VALUES ('o/r#9', 'x', 0, 1), ('o/r#8', 'x', 0, NULL)");
    await recordPriorRunPr(data, { feature_key: "o/r#1", pr_key: "o/r#9", base_branch: "main" });
    await recordPriorRunPr(data, { feature_key: "o/r#2", pr_key: "o/r#8", base_branch: "main" });
    assertEquals(db.all<{ pr_key: string }>("SELECT pr_key FROM followup_prior_runs ORDER BY pr_key").map((r) => r.pr_key), ["o/r#9"]);
  });
});

// ── Issue #1389 ────────────────────────────────────────────────────────────────────────────────

test("#1389 a missing reference whose state read THROWS is isolated: its two valid siblings are still harvested", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    await seedFeature(data, 1, 7);
    setFollowUpPolicy(data, "o/r#1", "task");
    const fake = fakeGithub({ body: "Closes #1\nFollow-up: #13\nFollow-up: #99999\nFollow-up: #14" });
    const inner = fake.github.issueState;
    fake.github.issueState = async (repo, n) => {
      if (n === 99999) throw new Error("HTTP 404 Not Found");
      return inner(repo, n);
    };
    const logs: string[] = [];
    const { deps: d } = deps(fake);
    await pollFollowUps(data, { ...d, log: (m) => logs.push(m) });
    const refs = followUpsForPr(data, "o/r#7").map((r) => r.issue_ref);
    assertEquals(refs.includes("o/r#13"), true);
    assertEquals(refs.includes("o/r#14"), true);
    assertEquals(refs.includes("o/r#99999"), false);
    assertEquals(data.source().db.all("SELECT 1 FROM followup_harvests WHERE pr_key = 'o/r#7'").length, 1);
    assertEquals(logs.some((m) => m.includes("o/r#99999")), true);
  });
});

// ── Issue #1409: a dispatched follow-up joins its parent run's epic ───────────────────────────────

function seedApprovedFollowUp(data: DataLayer, epicKey: string | null): void {
  const at = NOW.toISOString();
  data
    .source()
    .db.run(
      "INSERT INTO followups (pr_key, issue_ref, issue_url, source, parent_ref, epic_key, depth, policy, status, reason, base_branch, converge, auto_merge, created_at, updated_at) VALUES ('o/r#8','o/r#12','u','linked',?,?,1,'task','approved',?,'epic/x',1,0,?,?)",
      [epicKey ?? "o/r#1", epicKey, FOLLOWUP_OPERATOR_APPROVED_REASON, at, at],
    );
}

function seedEpic(data: DataLayer, planKey: string, dependsOn: string | null, status = "done", slicePr: string | null = "merged"): void {
  const db = data.source().db;
  for (const k of dependsOn ? [planKey, dependsOn] : [planKey]) {
    const n = Number(k.split("#")[1]);
    db.run("INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, auto_merge, created_at, updated_at) VALUES (?, 'o/r', ?, 'u', ?, 1, 't', 't')", [k, n, k === planKey ? status : "dispatched"]);
  }
  if (dependsOn) {
    db.run("INSERT INTO plan_deps (plan_key, depends_on_plan_key, package, capability_ref, created_at) VALUES (?, ?, '@o/pkg', ?, 't')", [planKey, dependsOn, dependsOn]);
  }
  // One slice PR in the given state (a finished epic's slices are all merged).
  if (slicePr) {
    const n = 900 + Number(planKey.split("#")[1]);
    db.run("INSERT INTO plan_tasks (plan_key, task_index, task_id, status, pr_key, created_at, updated_at) VALUES (?, 0, 't0', 'opened', ?, 't', 't')", [planKey, `o/r#${n}`]);
    db.run("INSERT INTO pull_requests (pr_key, repo, number, url, status, created_at, updated_at) VALUES (?, 'o/r', ?, 'u', ?, 't', 't')", [`o/r#${n}`, n, slicePr]);
  }
}

for (const epicKey of ["o/r#50", null]) {
  test(`#1409 dispatch hands the parent's epic to the starter (parent ${epicKey ? "with" : "without"} an epic)`, async () => {
    await withData(async (data) => {
      seedApprovedFollowUp(data, epicKey);
      const seen: Array<string | null | undefined> = [];
      const { deps: d } = deps(fakeGithub({}), {
        dispatch: {
          async start(_ref: string, _base: string, _autoMerge: boolean, _converge?: boolean, epic?: string | null) {
            seen.push(epic);
          },
        },
      });
      await pollFollowUps(data, d);
      assertEquals(seen, [epicKey]);
    });
  });
}

function capturingEngine(): { engine: never; variables: Record<string, unknown>[] } {
  const variables: Record<string, unknown>[] = [];
  let k = 700;
  const engine = {
    async createInstance(req: { variables?: Record<string, unknown> }) {
      variables.push(req.variables ?? {});
      return { processInstanceKey: String(k++) };
    },
  };
  return { engine: engine as never, variables };
}

test("#1409/#1298 a follow-up started into a finished epic joins it and waits behind the epic's dependency gate", async () => {
  await withData(async (data) => {
    seedEpic(data, "o/r#50", "o/r#40");
    const { engine, variables } = capturingEngine();
    const starter = defaultFollowUpStarter(data, engine, async (_repo, base) => base, undefined, async () => ({ probes: [], probeTimeout: null, probePollEvery: null }));
    await starter.start("o/r#12", "epic/x", false, true, "o/r#50");
    // The epic's pages list the member run (with its live status) off the read model.
    const listed = data.source().db.all<{ feature_key: string; status: string }>("SELECT feature_key, status FROM epic_member_run_read_model WHERE epic_key = 'o/r#50'");
    assertEquals(listed.map((r) => r.feature_key), ["o/r#12"]);
    const probes = JSON.stringify(variables[0]?.readinessProbes ?? null);
    assertStringIncludes(probes, "github-releases:o/r");
    assertStringIncludes(probes, "@o/pkg");
    assert(typeof variables[0]?.probeTimeout === "string" && variables[0].probeTimeout !== "");
  });
});

for (const status of ["planning", "dispatched", "failed", "abandoned"]) {
  test(`#1298 a follow-up of a ${status} epic runs standalone: joins no epic, carries no epic gate`, async () => {
    await withData(async (data) => {
      seedEpic(data, "o/r#50", "o/r#40", status);
      const { engine, variables } = capturingEngine();
      const starter = defaultFollowUpStarter(data, engine, async (_repo, base) => base, undefined, async () => ({ probes: [], probeTimeout: null, probePollEvery: null }));
      await starter.start("o/r#12", "epic/x", false, true, "o/r#50");
      assertEquals(data.source().db.all("SELECT 1 FROM epic_member_runs").length, 0);
      assert(!JSON.stringify(variables[0]?.readinessProbes ?? null).includes("github-releases"));
    });
  });
}

test("#1298 followUpJoinsEpic admits only a finished epic", async () => {
  await withData(async (data) => {
    seedEpic(data, "o/r#50", null, "dispatched");
    seedEpic(data, "o/r#60", null, "done");
    assertEquals(await followUpJoinsEpic(data, "o/r#50"), null);
    assertEquals(await followUpJoinsEpic(data, "o/r#60"), "o/r#60");
    assertEquals(await followUpJoinsEpic(data, "o/r#99"), null);
    assertEquals(await followUpJoinsEpic(data, null), null);
  });
});

test("#1298 review: an epic whose slice PR still converges is not finished, so a follow-up does not join it", async () => {
  await withData(async (data) => {
    seedEpic(data, "o/r#60", null, "done", "waiting_review");
    assertEquals(await followUpJoinsEpic(data, "o/r#60"), null);
  });
});

test("#1298 review: an epic with a still-running joined follow-up is not finished", async () => {
  await withData(async (data) => {
    seedEpic(data, "o/r#60", null, "done");
    assertEquals(await followUpJoinsEpic(data, "o/r#60"), "o/r#60");
    const db = data.source().db;
    db.run("INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, status, base_branch, created_at, updated_at) VALUES ('o/r#13','o/r',13,'u','running','epic/x','t','t')");
    db.run("INSERT INTO epic_member_runs (feature_key, epic_key, joined_at) VALUES ('o/r#13','o/r#60','t')");
    assertEquals(await followUpJoinsEpic(data, "o/r#60"), null);
  });
});

function seedLinkRun(data: DataLayer, key: string, base: string): void {
  const [repo, num] = key.split("#");
  data.source().db.run("INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, status, base_branch, created_at, updated_at) VALUES (?, ?, ?, 'u', 'running', ?, 't', 't')", [key, repo, Number(num), base]);
}

function seedLinkedEpic(data: DataLayer): void {
  seedEpic(data, "o/r#50", null);
  data.source().db.run("UPDATE plans SET base_branch = 'epic/x' WHERE plan_key = 'o/r#50'");
}

test("#1298 review: a standalone follow-up linked to an epic is a promotion-tracked run of it", async () => {
  await withData(async (data) => {
    seedLinkedEpic(data);
    const db = data.source().db;
    for (const k of ["o/r#1", "o/r#12", "o/r#14"]) seedLinkRun(data, k, "epic/x");
    db.run("INSERT INTO epic_member_runs (feature_key, epic_key, joined_at) VALUES ('o/r#1','o/r#50','t')");
    db.run(
      "INSERT INTO followups (pr_key, issue_ref, issue_url, source, parent_ref, epic_key, depth, policy, status, base_branch, converge, auto_merge, created_at, updated_at) VALUES ('o/r#3','o/r#12','u','linked','o/r#3','o/r#50',1,'task','dispatched','epic/x',1,0,'t','t')",
    );
    db.run(
      "INSERT INTO followups (pr_key, issue_ref, issue_url, source, parent_ref, epic_key, depth, policy, status, base_branch, converge, auto_merge, created_at, updated_at) VALUES ('o/r#3','o/r#14','u','linked','o/r#3','o/r#50',1,'task','review','epic/x',1,0,'t','t')",
    );
    assertEquals((await epicLinkedRunKeys(data, "o/r#50")).sort(), ["o/r#1", "o/r#12"]);
  });
});

test("#1298 review: an auto-accept follow-up started onto the epic's branch is promotion-tracked; a deduplicated one is not", async () => {
  await withData(async (data) => {
    seedLinkedEpic(data);
    const db = data.source().db;
    for (const k of ["o/r#21", "o/r#22", "o/r#23"]) seedLinkRun(data, k, "epic/x");
    const ins =
      "INSERT INTO auto_accept_decisions (pr_key, head_sha, decision, reason, base_branch, followup_issue, comment_posted, dispatched_at, dispatch_error, created_at) VALUES (?, ?, 'accept', 'r', 'epic/x', ?, 1, ?, ?, 't')";
    db.run(ins, ["o/r#3", "a", "o/r#21", "t", null]);
    db.run(ins, ["o/r#3", "b", "o/r#22", "t", "not started: already dispatched"]);
    db.run(ins, ["o/r#3", "c", "o/r#23", null, null]);
    assertEquals(await epicLinkedRunKeys(data, "o/r#50"), ["o/r#21"]);
  });
});

test("#1298 review: an auto-accept follow-up on a same-named branch in another repo is not promotion-tracked", async () => {
  await withData(async (data) => {
    seedLinkedEpic(data);
    const db = data.source().db;
    seedLinkRun(data, "other/repo#21", "epic/x");
    seedLinkRun(data, "o/r#22", "epic/x");
    const ins =
      "INSERT INTO auto_accept_decisions (pr_key, head_sha, decision, reason, base_branch, followup_issue, comment_posted, dispatched_at, dispatch_error, created_at) VALUES (?, ?, 'accept', 'r', 'epic/x', ?, 1, 't', NULL, 't')";
    db.run(ins, ["other/repo#3", "a", "other/repo#21"]);
    db.run(ins, ["o/r#3", "b", "o/r#22"]);
    assertEquals(await epicLinkedRunKeys(data, "o/r#50"), ["o/r#22"]);
  });
});

test("#1298 review: an auto-accept follow-up in a case variant of the epic's repository is promotion-tracked", async () => {
  await withData(async (data) => {
    seedLinkedEpic(data);
    seedLinkRun(data, "O/R#23", "epic/x");
    data.source().db.run(
      "INSERT INTO auto_accept_decisions (pr_key, head_sha, decision, reason, base_branch, followup_issue, comment_posted, dispatched_at, dispatch_error, created_at) VALUES ('O/R#3', 'c', 'accept', 'r', 'epic/x', 'O/R#23', 1, 't', NULL, 't')",
    );
    assertEquals(await epicLinkedRunKeys(data, "o/r#50"), ["O/R#23"]);
  });
});

test("#1298 review: an epic restart holding the launch lock wins over a follow-up's join verdict", async () => {
  await withData(async (data) => {
    seedEpic(data, "o/r#50", null);
    assertEquals(await followUpJoinsEpic(data, "o/r#50"), "o/r#50");
    const { engine } = capturingEngine();
    let reached!: () => void;
    const atAdmit = new Promise<void>((r) => (reached = r));
    const starter = defaultFollowUpStarter(
      data,
      engine,
      async (_repo, base) => {
        reached();
        return base;
      },
      undefined,
      async () => ({ probes: [], probeTimeout: null, probePollEvery: null }),
    );
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    // A restart holds the epic's launch lock and resets it to planning, as startPlan does.
    const restart = withFeatureLaunchLock("o/r#50", async () => {
      await held;
      data.source().db.run("UPDATE plans SET status = 'planning' WHERE plan_key = 'o/r#50'");
    });
    const started = starter.start("o/r#12", "epic/x", false, true, "o/r#50");
    // Let the starter run past admission to the contested launch: without the lock it would reach the
    // join verdict now, while the epic is still finished, and join it.
    await atAdmit;
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    release();
    await Promise.all([restart, started]);
    assertEquals(data.source().db.all("SELECT 1 FROM epic_member_runs").length, 0);
  });
});

test("#1298 review: a follow-up nominating its own epic is rejected without deadlocking", async () => {
  await withData(async (data) => {
    seedEpic(data, "o/r#50", null);
    const { engine } = capturingEngine();
    const starter = defaultFollowUpStarter(data, engine, async (_repo, base) => base, undefined, async () => ({ probes: [], probeTimeout: null, probePollEvery: null }));
    let err: unknown = null;
    await starter.start("O/R#50", "epic/x", false, true, "o/r#50").catch((e) => (err = e));
    assertStringIncludes(String(err), "is its own epic");
  });
});

test("#1298 review: a descendant follow-up dispatched onto the epic's branch without a link is promotion-tracked", async () => {
  await withData(async (data) => {
    seedLinkedEpic(data);
    seedLinkRun(data, "o/r#13", "epic/x");
    data.source().db.run(
      "INSERT INTO followups (pr_key, issue_ref, issue_url, source, parent_ref, epic_key, depth, policy, status, base_branch, converge, auto_merge, created_at, updated_at) VALUES ('o/r#12','o/r#13','u','linked','o/r#12',NULL,2,'task','dispatched','epic/x',1,0,'t','t')",
    );
    assertEquals(await epicLinkedRunKeys(data, "o/r#50"), ["o/r#13"]);
  });
});

test("#1298 review: a linked follow-up restarted off the epic's branch no longer counts against its promotion", async () => {
  await withData(async (data) => {
    seedLinkedEpic(data);
    const db = data.source().db;
    seedLinkRun(data, "o/r#12", "main");
    db.run(
      "INSERT INTO followups (pr_key, issue_ref, issue_url, source, parent_ref, epic_key, depth, policy, status, base_branch, converge, auto_merge, created_at, updated_at) VALUES ('o/r#3','o/r#12','u','linked','o/r#3','o/r#50',1,'task','dispatched','epic/x',1,0,'t','t')",
    );
    assertEquals(await epicLinkedRunKeys(data, "o/r#50"), []);
  });
});

test("#1409 a follow-up whose parent is no epic member joins no epic and carries no epic gate", async () => {
  await withData(async (data) => {
    seedEpic(data, "o/r#50", "o/r#40");
    const { engine, variables } = capturingEngine();
    const starter = defaultFollowUpStarter(data, engine, async (_repo, base) => base, undefined, async () => ({ probes: [], probeTimeout: null, probePollEvery: null }));
    await starter.start("o/r#12", "main", false, true, null);
    assertEquals(data.source().db.all("SELECT 1 FROM epic_member_runs").length, 0);
    assert(!JSON.stringify(variables[0]?.readinessProbes ?? null).includes("github-releases"));
  });
});

test("#1409 review: followUpParent resolves epic membership from the producing incarnation, not historical follow-ups", async () => {
  await withData(async (data) => {
    const db = data.source().db;
    await seedMergedPr(data, 7, "2026-12-16T09:00:00Z", 0);
    await seedFeature(data, 1, 7);
    // No harvested follow-up row exists, yet the live run is an epic member ⇒ its epic is inherited.
    db.run("INSERT INTO epic_member_runs (feature_key, epic_key, joined_at) VALUES ('o/r#1','o/r#50','t')");
    assertEquals(followUpParent(data, "o/r#7", null, "main").epicKey, "o/r#50");
    // A stale historical follow-up row naming another epic never overrides (or resurrects) membership.
    const at = NOW.toISOString();
    db.run(
      "INSERT INTO followups (pr_key, issue_ref, issue_url, source, parent_ref, epic_key, depth, policy, status, base_branch, converge, auto_merge, created_at, updated_at) VALUES ('o/r#3','o/r#1','u','linked','o/r#3','o/r#60',1,'task','dispatched','main',1,0,?,?)",
      [at, at],
    );
    db.run("DELETE FROM epic_member_runs");
    assertEquals(followUpParent(data, "o/r#7", null, "main").epicKey, null);
    // A re-seeded prior incarnation keeps the epic it was produced in, via its snapshot.
    db.run("INSERT INTO followup_prior_runs (pr_key, feature_key, base_branch, converge, auto_merge, recorded_at) VALUES ('o/r#5','o/r#1','epic/x',1,0,'t')");
    db.run("INSERT INTO epic_member_prior_runs (pr_key, feature_key, epic_key, recorded_at) VALUES ('o/r#5','o/r#1','o/r#50','t')");
    assertEquals(followUpParent(data, "o/r#5", null, "main").epicKey, "o/r#50");
    // A cleanly-harvested prior PR (no followup_prior_runs row) still resolves through its snapshot.
    db.run("INSERT INTO epic_member_prior_runs (pr_key, feature_key, epic_key, recorded_at) VALUES ('o/r#4','o/r#1','o/r#70','t')");
    assertEquals(followUpParent(data, "o/r#4", null, "main").epicKey, "o/r#70");
  });
});

test("#1409 review: a joined follow-up keeps its epic's delivery (and promotion) from reading landed", async () => {
  await withData(async (data) => {
    const db = data.source().db;
    db.run("INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, auto_merge, created_at, updated_at) VALUES ('o/r#50','o/r',50,'u','done',1,'t','t')");
    db.run("INSERT INTO plan_tasks (plan_key, task_index, task_id, title, status, pr_key, created_at, updated_at) VALUES ('o/r#50',0,'t1','t','opened','o/r#7','t','t')");
    await seedMergedPr(data, 7, "2026-12-16T09:00:00Z", 0);
    const plan = await plans(data).get("o/r#50");
    assert(plan);
    assertEquals(await derivePlanDelivery(data, plan), "landed");
    // A joined follow-up still running WITHOUT a PR holds the epic in `converging`.
    db.run("INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, title, base_branch, status, converge, auto_merge, created_at, updated_at) VALUES ('o/r#12','o/r',12,'u','t','main','running',1,0,'t','t')");
    db.run("INSERT INTO epic_member_runs (feature_key, epic_key, joined_at) VALUES ('o/r#12','o/r#50','t')");
    assertEquals(await derivePlanDelivery(data, plan), "converging");
    // Its PR, once open and unmerged, keeps it converging; once merged the epic lands again.
    db.run("UPDATE feature_runs SET status = 'converging', pr_key = 'o/r#9' WHERE feature_key = 'o/r#12'");
    assertEquals(await derivePlanDelivery(data, plan), "converging");
    await seedMergedPr(data, 9, "2026-12-16T10:00:00Z", 0);
    assertEquals(await derivePlanDelivery(data, plan), "landed");
    // A terminal joined run that never opened a PR delivered nothing and does not block landing.
    db.run("UPDATE feature_runs SET status = 'skipped', pr_key = NULL WHERE feature_key = 'o/r#12'");
    assertEquals(await derivePlanDelivery(data, plan), "landed");
  });
});

test("#1409 review: the prior incarnation's epic membership is snapshotted while its PR key is still readable", async () => {
  await withData(async (data) => {
    const db = data.source().db;
    db.run("INSERT INTO epic_member_runs (feature_key, epic_key, joined_at) VALUES ('o/r#1','o/r#50','t')");
    await snapshotPriorEpicMembership(data, "o/r#1", "o/r#5", "t");
    await snapshotPriorEpicMembership(data, "o/r#1", "o/r#5", "t2"); // idempotent
    assertEquals(db.all<Record<string, unknown>>("SELECT pr_key, epic_key, recorded_at FROM epic_member_prior_runs").map((r) => ({ ...r })), [{ pr_key: "o/r#5", epic_key: "o/r#50", recorded_at: "t" }]);
    await snapshotPriorEpicMembership(data, "o/r#1", null, "t");
    await snapshotPriorEpicMembership(data, "o/r#2", "o/r#6", "t"); // no membership ⇒ no snapshot
    assertEquals(db.all("SELECT 1 FROM epic_member_prior_runs").length, 1);
  });
});

test("#1409 review: the epic member grid reports an operator-cancelled follow-up as cancelled", async () => {
  await withData(async (data) => {
    const db = data.source().db;
    db.run("INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, title, base_branch, status, converge, auto_merge, created_at, updated_at) VALUES ('o/r#12','o/r',12,'u','t','main','abandoned',1,0,'t','t')");
    db.run("UPDATE feature_runs SET process_key = 'pk-1' WHERE feature_key = 'o/r#12'");
    db.run("INSERT INTO run_cancellations (process_key, run_table, cancelled_by, cancel_reason, cancelled_at, committed) VALUES ('pk-1','feature_runs','op','r','t',1)");
    db.run("INSERT INTO epic_member_runs (feature_key, epic_key, joined_at) VALUES ('o/r#12','o/r#50','t')");
    assertEquals(db.all<{ status: string }>("SELECT status FROM epic_member_run_read_model")[0]?.status, "cancelled");
  });
});

// ── Issue #1299: reconcile unfinished review-task claims after a crash / lost start response ─────────

function harvestRow(data: DataLayer): { review_claimed_at: string | null; review_process_key: string | null; review_claim_tokened: number | null } | undefined {
  return data.source().db.all<{ review_claimed_at: string | null; review_process_key: string | null; review_claim_tokened: number | null }>(
    "SELECT review_claimed_at, review_process_key, review_claim_tokened FROM followup_harvests WHERE pr_key = 'o/r#7'",
  )[0];
}

test("#1299 a restart between the review claim and the key write ADOPTS the existing instance (no duplicate)", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const { deps: d, instances } = deps(fake, { repoPolicy: async () => "task" });
    await pollFollowUps(data, d);
    assertEquals(instances.length, 1);
    const key = harvestRow(data)?.review_process_key;
    // Simulate the crash: the instance exists, the key was never recorded.
    data.source().db.run("UPDATE followup_harvests SET review_process_key = NULL WHERE pr_key = 'o/r#7'");
    await pollFollowUps(data, { ...d, now: new Date(NOW.getTime() + 60 * 60_000) });
    assertEquals(instances.length, 1);
    assertEquals(harvestRow(data)?.review_process_key, key);
  });
});

test("#1299 a lost start response keeps the claim and adopts the instance instead of starting a second", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const base = deps(fake, { repoPolicy: async () => "task" });
    const engine = base.deps.engine;
    const lossy = {
      ...engine,
      async createInstance(req: Parameters<typeof engine.createInstance>[0]) {
        await engine.createInstance(req);
        throw new Error("socket hang up");
      },
    } as unknown as FollowUpPassDeps["engine"];
    await pollFollowUps(data, { ...base.deps, engine: lossy });
    assertEquals(base.instances.length, 1);
    assertEquals(harvestRow(data)?.review_process_key, null);
    assert(harvestRow(data)?.review_claimed_at !== null);
    await pollFollowUps(data, base.deps);
    assertEquals(base.instances.length, 1);
    assertEquals(harvestRow(data)?.review_process_key, "100");
  });
});

test("#1299 a failed start with NO instance is retried only after the grace confirms none exists", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const base = deps(fake, { repoPolicy: async () => "task" });
    const failing = {
      ...base.deps.engine,
      async createInstance() {
        throw new Error("engine down");
      },
    } as unknown as FollowUpPassDeps["engine"];
    await pollFollowUps(data, { ...base.deps, engine: failing });
    // Within the grace the read model may lag a created instance: hold the claim, start nothing.
    await pollFollowUps(data, { ...base.deps, now: new Date(NOW.getTime() + 60_000) });
    assertEquals(base.instances.length, 0);
    // An unreadable engine never releases the claim.
    const blind = {
      ...base.deps.engine,
      async searchVariables() {
        throw new Error("read model down");
      },
    } as unknown as FollowUpPassDeps["engine"];
    await pollFollowUps(data, { ...base.deps, engine: blind, now: new Date(NOW.getTime() + FOLLOWUP_REVIEW_RECONCILE_GRACE_MS + 60_000) });
    assertEquals(base.instances.length, 0);
    assertEquals(harvestRow(data)?.review_process_key, null);
    // Past the grace with a confirmed-empty search: released and started exactly once, carrying its token.
    const later = new Date(NOW.getTime() + FOLLOWUP_REVIEW_RECONCILE_GRACE_MS + 60_000);
    await pollFollowUps(data, { ...base.deps, now: later });
    assertEquals(base.instances.length, 1);
    assertEquals(base.instances[0]?.followupReviewClaim, followUpReviewClaimToken("o/r#7", later.toISOString()));
    assertEquals(harvestRow(data)?.review_process_key, "100");
  });
});

test("#1299 review: a pre-token (legacy) ACTIVE instance is adopted; a COMPLETED legacy one is not", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const base = deps(fake, { repoPolicy: async () => "task" });
    await pollFollowUps(data, base.deps);
    // Strip the token to model an instance started by the pre-#1299 code, and drop the recorded key.
    delete base.instances[0]?.followupReviewClaim;
    data.source().db.run("UPDATE followup_harvests SET review_process_key = NULL, review_claim_tokened = NULL WHERE pr_key = 'o/r#7'");
    const later = new Date(NOW.getTime() + FOLLOWUP_REVIEW_RECONCILE_GRACE_MS + 60_000);
    await pollFollowUps(data, { ...base.deps, now: later });
    assertEquals(base.instances.length, 1);
    assertEquals(harvestRow(data)?.review_process_key, "100");
    // A completed legacy instance is an earlier review, never adopted: the claim is released and restarted.
    base.completed.add("100");
    data.source().db.run("UPDATE followup_harvests SET review_process_key = NULL WHERE pr_key = 'o/r#7'");
    await pollFollowUps(data, { ...base.deps, now: new Date(later.getTime() + FOLLOWUP_REVIEW_RECONCILE_GRACE_MS + 60_000) });
    assertEquals(base.instances.length, 2);
  });
});

test("#1299 review: a review completed BEFORE reconciliation records its key applies via its claim token", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const base = deps(fake, { repoPolicy: async () => "task" });
    await pollFollowUps(data, base.deps);
    const token = String(base.instances[0]?.followupReviewClaim);
    data.source().db.run("UPDATE followup_harvests SET review_process_key = NULL WHERE pr_key = 'o/r#7'");
    // A token for a different claim is a stale instance: a no-op that never claims the row (and never throws,
    // which would burn the job's retries into an incident nothing revives).
    assertEquals(recordReviewDecisions(data, "o/r#7", { dispatch: "#12", hold: "", close: "" }, NOW, "100", "o/r#7@other"), { approved: 0, held: 0, close: 0 });
    assertEquals(harvestRow(data)?.review_process_key, null);
    assertEquals(recordReviewDecisions(data, "o/r#7", { dispatch: "#12", hold: "", close: "" }, NOW, "100", token), { approved: 1, held: 0, close: 0 });
    assertEquals(harvestRow(data)?.review_process_key, "100");
  });
});

test("#1299 review: a legacy (pre-token) review completed before reconciliation applies in one attempt", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const base = deps(fake, { repoPolicy: async () => "task" });
    await pollFollowUps(data, base.deps);
    data.source().db.run("UPDATE followup_harvests SET review_process_key = NULL, review_claim_tokened = NULL WHERE pr_key = 'o/r#7'");
    assertEquals(recordReviewDecisions(data, "o/r#7", { dispatch: "#12", hold: "", close: "" }, NOW, "100"), { approved: 1, held: 0, close: 0 });
    assertEquals(harvestRow(data)?.review_process_key, "100");
    assert(data.source().db.all<{ reviewed_at: string | null }>("SELECT reviewed_at FROM followup_harvests WHERE pr_key = 'o/r#7'")[0]?.reviewed_at);
  });
});

test("#1299 review: a stale token-less job never adopts a TOKENED (e.g. reopened) claim", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const base = deps(fake, { repoPolicy: async () => "task" });
    await pollFollowUps(data, base.deps);
    // The current claim was started WITH a token, but its key is unrecorded (a lost start response).
    data.source().db.run("UPDATE followup_harvests SET review_process_key = NULL WHERE pr_key = 'o/r#7'");
    assertEquals(harvestRow(data)?.review_claim_tokened, 1);
    // A redelivered pre-token job from an earlier review carries no token: a no-op, never adopted.
    assertEquals(recordReviewDecisions(data, "o/r#7", { dispatch: "#12", hold: "", close: "" }, NOW, "55"), { approved: 0, held: 0, close: 0 });
    assertEquals(harvestRow(data)?.review_process_key, null);
  });
});

test("#1299 review: reconcile never adopts an ACTIVE token-less instance for a TOKENED claim", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const base = deps(fake, { repoPolicy: async () => "task" });
    await pollFollowUps(data, base.deps);
    // An unrelated token-less instance of the PR (an earlier review) is active; the tokened claim's own
    // instance is gone, so the claim must be released and restarted, not handed to the stale instance.
    delete base.instances[0]?.followupReviewClaim;
    data.source().db.run("UPDATE followup_harvests SET review_process_key = NULL WHERE pr_key = 'o/r#7'");
    await pollFollowUps(data, { ...base.deps, now: new Date(NOW.getTime() + FOLLOWUP_REVIEW_RECONCILE_GRACE_MS + 60_000) });
    assertEquals(base.instances.length, 2);
    assert(harvestRow(data)?.review_process_key !== "100");
  });
});

test("#1299 review: each claim is stamped from a live clock, not the pass-start time", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    const fake = fakeGithub({ body: "Follow-up: #12" });
    const base = deps(fake, { repoPolicy: async () => "task" });
    // Freeze Date at NOW (the fixtures' merge date stays inside the harvest window) while still omitting
    // deps.now, so the live-clock path runs; tick it so the claim must come from the clock, not pass start.
    mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });
    try {
      const pass = pollFollowUps(data, { ...base.deps, now: undefined });
      mock.timers.tick(1000);
      await pass;
      const claimed = Date.parse(String(harvestRow(data)?.review_claimed_at));
      assertEquals(claimed, NOW.getTime() + 1000);
    } finally {
      mock.timers.reset();
    }
  });
});

// Issue #2028: an observed-closed follow-up closes its Deferred row at once, with no extra GitHub call.
const deferredOpen = (data: DataLayer) => data.source().db.all<{ issue_key: string }>("SELECT issue_key FROM deferred_followups_open ORDER BY issue_key", []).map((r) => r.issue_key);
function seedDeferred(data: DataLayer, ...ns: number[]): void {
  for (const n of ns) recordDeferredFollowUp(data.source().db, { repo: "o/r", number: n, url: `https://github.com/o/r/issues/${n}`, title: `t${n}`, sourcePrUrl: null, sourceSha7: null });
}

test("#2028 harvest: a follow-up observed closed ('issue is closed') closes its Deferred row", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "off");
    seedDeferred(data, 12, 13);
    const fake = fakeGithub({ body: "Follow-up: #12, #13", closedIssues: [12] });
    await pollFollowUps(data, deps(fake).deps);
    const by = Object.fromEntries(followUpsForPr(data, "o/r#7").map((x) => [x.issue_ref, x.reason]));
    assertEquals(by["o/r#12"], "issue is closed");
    assertEquals(deferredOpen(data), ["o/r#13"]);
  });
});

test("#2028 close/dispatch: an issue closed before the decision was applied closes its Deferred row", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "off");
    const fake = fakeGithub({ body: "Follow-up: #12, #14" });
    const { deps: d } = deps(fake);
    await pollFollowUps(data, d);
    seedDeferred(data, 12, 14);
    data.source().db.run("UPDATE followups SET status = 'close' WHERE pr_key = 'o/r#7' AND issue_ref = 'o/r#12'");
    data.source().db.run("UPDATE followups SET status = 'approved', reason = ? WHERE pr_key = 'o/r#7' AND issue_ref = 'o/r#14'", [FOLLOWUP_OPERATOR_APPROVED_REASON]);
    fake.github.issueState = async () => "closed";
    await pollFollowUps(data, d);
    const by = Object.fromEntries(followUpsForPr(data, "o/r#7").map((x) => [x.issue_ref, x.reason]));
    assertEquals(by, { "o/r#12": "issue closed before the decision was applied", "o/r#14": "issue closed before the decision was applied" });
    assertEquals(fake.closed, []);
    assertEquals(deferredOpen(data), []);
  });
});

test("#2028 review: a timed-out dispatch probe that answers 'closed' late never hides a newer reopen", async (t) => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "off");
    const fake = fakeGithub({ body: "Follow-up: #14" });
    const { deps: d } = deps(fake);
    await pollFollowUps(data, d);
    data.source().db.run("UPDATE followups SET status = 'approved', reason = ? WHERE pr_key = 'o/r#7' AND issue_ref = 'o/r#14'", [FOLLOWUP_OPERATOR_APPROVED_REASON]);
    let answer: (s: "closed") => void = () => {};
    const probing = new Promise<void>((started) => {
      fake.github.issueState = () => {
        started();
        return new Promise((resolve) => {
          answer = resolve;
        });
      };
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pass = pollFollowUps(data, d);
    await probing;
    t.mock.timers.tick(FOLLOWUP_PROBE_TIMEOUT_MS);
    await pass;
    t.mock.timers.reset();
    seedDeferred(data, 14); // a refresh recorded the issue as open again
    answer("closed");
    await new Promise((r) => setImmediate(r));
    await serialSync(() => {});
    assertEquals(deferredOpen(data), ["o/r#14"]);
    assertEquals(followUpsForPr(data, "o/r#7").map((x) => x.status), ["approved"]);
  });
});

test("#2028 review: harvest, close and in-time dispatch reads of 'closed' never hide a reopen recorded while they were in flight", async () => {
  await withData(async (data) => {
    await seedMergedPr(data, 7);
    setFollowUpPolicy(data, "o/r#7", "off");
    seedDeferred(data, 12, 14);
    const fake = fakeGithub({ body: "Follow-up: #12, #14" });
    const { deps: d } = deps(fake);
    // A refresh records the issue as open again while the state read is in flight.
    fake.github.issueState = async (_repo, n) => {
      seedDeferred(data, n);
      return "closed";
    };
    const reasons = () => Object.fromEntries(followUpsForPr(data, "o/r#7").map((x) => [x.issue_ref, x.reason]));
    await pollFollowUps(data, d);
    assertEquals(reasons(), { "o/r#12": "issue is closed", "o/r#14": "issue is closed" });
    assertEquals(deferredOpen(data), ["o/r#12", "o/r#14"]);
    data.source().db.run("UPDATE followups SET status = 'close' WHERE pr_key = 'o/r#7' AND issue_ref = 'o/r#12'");
    data.source().db.run("UPDATE followups SET status = 'approved', reason = ? WHERE pr_key = 'o/r#7' AND issue_ref = 'o/r#14'", [FOLLOWUP_OPERATOR_APPROVED_REASON]);
    await pollFollowUps(data, d);
    assertEquals(reasons(), { "o/r#12": "issue closed before the decision was applied", "o/r#14": "issue closed before the decision was applied" });
    assertEquals(deferredOpen(data), ["o/r#12", "o/r#14"]);
  });
});
