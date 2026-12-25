// Deterministic pre-plan sub-issue discovery (issue #1954).
//
// Step 0 of the planner prompt used to ask the `senior:plan` agent to discover an epic's existing
// decomposition itself: list native GitHub `sub_issues`, parse `- [ ] #N` task-list items in the body,
// read each child, skip closed ones, and turn every `Depends-on: #M` line into a `dependsOn` edge. All
// of that is deterministic, so the `pr.discover-sub-issues` worker does it here, before the planner
// runs, and hands the result to the planner as the modelled `adoptedTasks` variable (plus a prose
// `subIssueBrief` appended to its prompt). The planner then only plans the remainder.
//
// Dependency lines reuse the ONE issue-body dependency grammar (`parseIssueDependencies`,
// app/featureReadiness.ts) and refs reuse the canonical issue grammar (`parseIssue`).
import type { Rest } from "./deliveryPrecheck.ts";
import { parseIssueDependencies } from "./featureReadiness.ts";
import { UNREADABLE_GITHUB_RESPONSE } from "./githubTransient.ts";
import { parseIssue } from "./issueParse.ts";

/** One adopted sub-issue, in the `RecordPlanTask` shape the planner emits. */
export interface AdoptedTask {
  id: string;
  title: string;
  prompt: string;
  dependsOn: string[];
}

export interface SubIssueDiscovery {
  /** The open sub-issues, one task each, with their sibling `dependsOn` edges. */
  adoptedTasks: AdoptedTask[];
  /** Every distinct child found (open and closed); 0 means the issue is not decomposed. */
  subIssueCount: number;
  /** The prose the planner receives on its prompt, stating which case applies. */
  subIssueBrief: string;
}

const rec = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : null);
/** Every "GitHub gave no readable answer" error here carries the shared marker, so the poller's
 * incident revival classifies it as transient and revives the job once the transport recovers. */
const unreadable = (what: string): Error => new Error(`sub-issue discovery: ${UNREADABLE_GITHUB_RESPONSE} (${what})`);
const strOf = (v: unknown): string => (typeof v === "string" ? v : "");

/** A checklist line: `- [ ] …` / `* [x] …` (optionally indented). */
const CHECKLIST_LINE = /^\s*[-*+]\s+\[[ xX]\]\s+(.*)$/;

/** The same-repo issue numbers referenced by task-list (checklist) items in an issue body. A bare
 * `#N` is this repo; a full `owner/repo#N` or issue URL counts only when it names this same repo
 * (compared case-insensitively). Order of first appearance, de-duplicated. Pure. */
/** Normalise a link reference label for matching (case-insensitive, whitespace-collapsed). */
const refKey = (label: string): string => label.trim().replace(/\s+/g, " ").toLowerCase();

/** A reference definition line: `[ref]: url` (up to three spaces of indent). */
const REF_DEF = /^\s{0,3}\[((?:\\.|[^\]\\])+)\]:\s*<?([^\s>]+)>?/;

/** Index of the bracket closing the one at `open` (balanced, `\`-escapes skipped), or -1. */
function closeOf(s: string, open: number, o: string, c: string): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "\\") { i++; continue; }
    if (s[i] === o) depth++;
    else if (s[i] === c && --depth === 0) return i;
  }
  return -1;
}

/** Index of the `)` closing an inline link destination opened at `open`, or -1. A quoted title
 * (`"…"`, `'…'`) after whitespace is consumed atomically, so a `)` inside it can't end the link. */
function closeDest(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\") { i++; continue; }
    if ((ch === '"' || ch === "'") && /\s/.test(s[i - 1] ?? "")) {
      let j = i + 1;
      while (j < s.length && s[j] !== ch) j += s[j] === "\\" ? 2 : 1;
      if (j >= s.length) return -1;
      i = j;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Replace every square-bracket label (nested brackets included) with only its link destination:
 * `[label](url)` → url; `[label][ref]` / `[label][]` / `[label]` → the matching reference
 * definition's URL, or nothing when none resolves. Text inside a label never survives, so a label
 * can't adopt an unrelated local issue. Plain text outside labels is untouched. */
function stripLabels(text: string, defs: Map<string, string>): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") { out += text.slice(i, i + 2); i++; continue; }
    if (ch !== "[") { out += ch; continue; }
    const end = closeOf(text, i, "[", "]");
    if (end < 0) break; // unbalanced: adopt nothing from the rest (and keep the scan linear)
    const label = text.slice(i + 1, end);
    let dest = "";
    let next = end + 1;
    if (text[next] === "(") {
      const pe = closeDest(text, next);
      if (pe >= 0) {
        dest = text.slice(next + 1, pe).trim().match(/^<?([^\s>]*)/)?.[1] ?? "";
        next = pe + 1;
      } else next = text.length; // unterminated destination: adopt nothing from the rest
    } else if (text[next] === "[") {
      const re = closeOf(text, next, "[", "]");
      if (re >= 0) {
        const ref = text.slice(next + 1, re);
        dest = defs.get(refKey(ref === "" ? label : ref)) ?? "";
        next = re + 1;
      }
    } else dest = defs.get(refKey(label)) ?? "";
    // Only a full URL destination counts: a fragment (`#2`) or relative path is not an issue ref.
    out += /^https?:\/\//i.test(dest) ? ` ${dest} ` : " ";
    i = next - 1;
  }
  return out;
}

/** The same-repo issue numbers referenced by task-list (checklist) items in an issue body. A bare
 * `#N` is this repo; a full `owner/repo#N` or issue URL counts only when it names this same repo
 * (compared case-insensitively). Text inside a `[...]` link label never counts: only the link's
 * destination (inline, or a resolved reference definition) does. Order of first appearance,
 * de-duplicated. Pure. */
export function parseTaskListRefs(body: string | null | undefined, repo: string): number[] {
  const out: number[] = [];
  const self = repo.toLowerCase();
  const items: string[] = [];
  const defs = new Map<string, string>();
  let fence: string | null = null;
  for (const line of (body ?? "").split(/\r?\n/)) {
    // Skip fenced code blocks (``` or ~~~): a Markdown example checklist is not a child issue.
    const f = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (f) {
      if (fence === null) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const d = line.match(REF_DEF);
    if (d) {
      const k = refKey(d[1]);
      if (!defs.has(k)) defs.set(k, d[2]); // first definition wins (CommonMark)
      continue;
    }
    const m = line.match(CHECKLIST_LINE);
    if (m) items.push(m[1]);
  }
  for (const item of items) {
    const text = stripLabels(item, defs);
    for (const tok of text.match(/(?:https?:\/\/\S+|[\w.-]+\/[\w.-]+#\d+|#\d+)/gi) ?? []) {
      const ref = parseIssue(tok.startsWith("#") ? `${repo}${tok}` : tok.replace(/[.,;:)]+$/, ""));
      if (!ref || ref.repo.toLowerCase() !== self) continue;
      if (!out.includes(ref.number)) out.push(ref.number);
    }
  }
  return out;
}

interface Child {
  /** The child's repository (`owner/name`), from its `html_url`; the parent's repo when absent. */
  repo: string;
  number: number;
  title: string;
  body: string;
  open: boolean;
}

function toChild(v: unknown, parentRepo: string): Child | null {
  const r = rec(v);
  if (!r) throw unreadable("issue");
  if (typeof r.number !== "number") return null;
  // A task-list `#N` can name a pull request (issues and PRs share a number space); never adopt one.
  if (r.pull_request !== undefined && r.pull_request !== null) return null;
  const url = strOf(r.html_url);
  const ref = url.includes("/issues/") ? parseIssue(url) : null;
  return { repo: ref?.repo ?? parentRepo, number: r.number, title: strOf(r.title), body: strOf(r.body), open: strOf(r.state).toLowerCase() !== "closed" };
}

/** Every native sub-issue of `repo#n`, all pages. */
async function nativeSubIssues(rest: Rest, repo: string, n: number): Promise<Child[]> {
  const out: Child[] = [];
  for (let page = 1; ; page++) {
    const arr = await rest("GET", `repos/${repo}/issues/${n}/sub_issues?per_page=100&page=${page}`);
    // An unreadable listing (e.g. `null` from a tokenless transport) must never pass as "no more
    // children": that would publish a partial decomposition. Fail so the worker is retried.
    if (!Array.isArray(arr)) throw unreadable(`sub_issues listing for ${repo}#${n}`);
    for (const s of arr) {
      const c = toChild(s, repo);
      if (c) out.push(c);
    }
    if (arr.length < 100) break;
  }
  return out;
}

/** The self-contained brief for one adopted sub-issue: its full body plus the closing instruction. */
export function adoptedPrompt(repo: string, c: { number: number; title: string; body: string }): string {
  return [
    // Every issue reference here is the bare `#N` the closing instruction uses, so the scope guard
    // (which keys `owner/repo#N` and `#N` as distinct identities) sees one issue, not two.
    `Implement #${c.number} (in ${repo}): ${c.title}`,
    "",
    // The acknowledgement is anchored to `#N`: an unanchored one only counts when the prompt names a
    // single issue, so a body with `Depends-on: #M` would fail the scope guard in `pr.record-plan`.
    `Deliver #${c.number}'s full stated scope (every acceptance criterion of #${c.number}, listed below).`,
    "",
    c.body.trim() || "(the sub-issue has no body; read it and its comments for scope)",
    "",
    `Read the sub-issue in full first (\`gh issue view ${c.number} -R ${repo} --json title,body,state,labels,comments\`). Open your PR against this sub-issue and include \`Closes #${c.number}\` in the PR body.`,
  ].join("\n");
}

/** Discover `repo#n`'s existing decomposition: native sub-issues unioned with same-repo task-list
 * refs, closed children skipped, `Depends-on` edges kept between adopted siblings. GitHub read errors
 * propagate (the worker is retried) so a transient failure never silently re-decomposes an epic. */
export async function discoverSubIssues(rest: Rest, repo: string, n: number): Promise<SubIssueDiscovery> {
  const issue = rec(await rest("GET", `repos/${repo}/issues/${n}`));
  if (!issue) throw unreadable(`issue ${repo}#${n}`);
  const self = repo.toLowerCase();
  // Keyed by the repo-qualified identity, so a cross-repo child never collides with a same-number one.
  const children = new Map<string, Child>();
  const key = (r: string, num: number) => `${r}#${num}`.toLowerCase();
  for (const c of await nativeSubIssues(rest, repo, n)) if (key(c.repo, c.number) !== key(repo, n)) children.set(key(c.repo, c.number), c);
  for (const num of parseTaskListRefs(strOf(issue.body), repo)) {
    if (num === n || children.has(key(repo, num))) continue;
    const c = toChild(await rest("GET", `repos/${repo}/issues/${num}`), repo);
    if (c) children.set(key(repo, num), c);
  }
  // Cross-repository children are not adopted: tasks run in this repo and close with a bare `#N`,
  // which would name an unrelated issue here. They are reported to the planner instead.
  const all = [...children.values()];
  const foreign = all.filter((c) => c.open && c.repo.toLowerCase() !== self).map((c) => `${c.repo}#${c.number}`);
  const open = all.filter((c) => c.open && c.repo.toLowerCase() === self);
  const adoptedIds = new Set(open.map((c) => key(repo, c.number)));
  const adoptedTasks = open.map((c): AdoptedTask => {
    const dependsOn = parseIssueDependencies(c.body, repo, `${repo}#${c.number}`)
      .filter((h) => adoptedIds.has(h.toLowerCase()))
      .map((h) => `issue-${h.slice(h.lastIndexOf("#") + 1)}`);
    return { id: `issue-${c.number}`, title: c.title, prompt: adoptedPrompt(repo, c), dependsOn };
  });
  return { adoptedTasks, subIssueCount: children.size, subIssueBrief: subIssueBrief(adoptedTasks, children.size, foreign) };
}

/** The planner-facing statement of which Step 0 case applies. Pure. */
export function subIssueBrief(adopted: readonly AdoptedTask[], found: number, foreign: readonly string[] = []): string {
  if (found === 0) return "";
  const head = "\n\n---\n\n## Sub-issue discovery (deterministic, already done for you)\n\n";
  if (foreign.length > 0) {
    return `${head}This issue has open sub-issue(s) in another repository (${foreign.join(", ")}), which this repo's tasks cannot deliver or close. Emit \`{ "tasks": [] }\` with a \`note\` naming them so a human decides how to proceed.`;
  }
  if (adopted.length === 0) {
    return `${head}This issue has ${found} sub-issue(s) and every one is closed: the epic is already delivered. Emit \`{ "tasks": [] }\` with a \`note\` saying all sub-issues are closed.`;
  }
  const list = adopted.map((t) => `- \`${t.id}\` — ${t.title}${t.dependsOn.length ? ` (dependsOn: ${t.dependsOn.join(", ")})` : ""}`).join("\n");
  return `${head}This issue is already decomposed. \`variables.adoptedTasks\` holds the ${adopted.length} open sub-issue task(s) below, with their ids, full-scope prompts and declared \`dependsOn\` edges. Emit exactly these tasks (same ids and edges); do not add, merge, re-split or remove any. Append each task's acceptance-kind text (the \`Acceptance kind:\` line) to its prompt on the first pass. Beyond that, you may refine a prompt or add a \`dependsOn\` edge between them only to address review findings.\n\n${list}`;
}
