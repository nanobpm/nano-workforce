// Issue-dependency intent parser (issue #1578, part of epic #1576).
//
// A pure, typed parser for the dependency-aware delivery intent:
//
//   { "name": "Diamond", "repository": "owner/repo", "baseBranch": "main",
//     "issues": [1, { "issue": 2, "id": "api", "after": [1] }, { "issue": 3, "after": [1] },
//                { "issue": 4, "after": ["api", 3] }] }
//
// Semantics: one repository per intent; issue numbers are positive safe integers; an optional `id`
// is a unique symbolic alias; a NUMBER reference always addresses an issue number and a STRING
// reference always addresses an alias; array order implies no dependency (forward references are
// allowed); an entry without `after` is an independent root; `after` means ALL referenced issues'
// implementation PRs have merged.
//
// It returns canonical identities, resolved predecessor sets and each entry's original input path, or
// stable-coded, path-qualified errors. It builds no graph and does no I/O — lowering lives elsewhere.

import { isPlausibleBranchName } from "./baseBranch.ts";
import { isResolvableRepo } from "./repoEnvelope.ts";
import { MAX_SEQUENCE_AFTER, MAX_SEQUENCE_ISSUES } from "./sequenceIssues.ts";

/** Upper bound on `issues[]` — the existing sequence bound, so both intents share one ceiling. */
export const MAX_INTENT_ISSUES = MAX_SEQUENCE_ISSUES;
/** Upper bound on one entry's `after[]` — the existing sequence `after` bound. */
export const MAX_INTENT_PREDECESSORS = MAX_SEQUENCE_AFTER;
/** Upper bound on the intent `name`. */
export const MAX_INTENT_NAME_LENGTH = 200;
/** Alias grammar: starts with a letter (so it can never be read as an issue number), then
 * `[A-Za-z0-9_-]`, bounded — a subset of the delivery-graph node-id grammar, safe to embed in ids. */
export const INTENT_ALIAS_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** Stable error codes — consumers branch on these, never on message text. */
export type IssueIntentErrorCode =
  | "not_object"
  | "unknown_field"
  | "invalid_name"
  | "invalid_repository"
  | "invalid_base_branch"
  | "empty_issues"
  | "too_many_issues"
  | "invalid_entry"
  | "invalid_issue_number"
  | "invalid_alias"
  | "duplicate_issue"
  | "duplicate_alias"
  | "invalid_after"
  | "too_many_predecessors"
  | "invalid_ref"
  | "ambiguous_ref"
  | "unknown_ref"
  | "duplicate_predecessor"
  | "self_dependency"
  | "cycle";

export interface IssueIntentError {
  code: IssueIntentErrorCode;
  /** JSON-path-like location in the input, e.g. `issues[3].after[1]`. */
  path: string;
  /** The issue number the error concerns, when known. */
  issue?: number;
  message: string;
}

/** One normalized issue: canonical identity plus its resolved predecessors. */
export interface NormalizedIntentIssue {
  /** The issue number — the canonical identity. */
  issue: number;
  /** Canonical `owner/repo#N` reference. */
  ref: string;
  /** The symbolic alias, when given. */
  alias: string | null;
  /** Original input path, e.g. `issues[2]`. */
  path: string;
  /** Resolved predecessor issue numbers, ascending, de-duplicated (ALL must have merged). */
  after: number[];
}

export interface NormalizedIssueIntent {
  name: string;
  repository: string;
  baseBranch: string;
  /** Entries in input order. */
  issues: NormalizedIntentIssue[];
}

export type IssueIntentResult =
  | { ok: true; intent: NormalizedIssueIntent; errors: [] }
  | { ok: false; intent: null; errors: IssueIntentError[] };

const TOP_FIELDS = new Set(["name", "repository", "baseBranch", "issues"]);
const ENTRY_FIELDS = new Set(["issue", "id", "after"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isIssueNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
}

interface RawEntry {
  issue: number;
  alias: string | null;
  path: string;
  after: { ref: unknown; path: string }[];
}

/** Parse and normalize an issue-dependency intent. Pure — no I/O, no graph construction. */
export function parseIssueIntent(input: unknown): IssueIntentResult {
  const errors: IssueIntentError[] = [];
  const fail = (e: IssueIntentError) => errors.push(e);

  if (!isRecord(input)) {
    return { ok: false, intent: null, errors: [{ code: "not_object", path: "", message: "the intent must be a JSON object." }] };
  }
  for (const key of Object.keys(input)) {
    if (!TOP_FIELDS.has(key)) fail({ code: "unknown_field", path: key, message: `unknown field \`${key}\`.` });
  }

  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name === "" || name.length > MAX_INTENT_NAME_LENGTH) {
    fail({ code: "invalid_name", path: "name", message: `\`name\` must be a non-empty string of at most ${MAX_INTENT_NAME_LENGTH} characters.` });
  }
  const repository = typeof input.repository === "string" ? input.repository.trim() : "";
  if (!isResolvableRepo(repository)) {
    fail({ code: "invalid_repository", path: "repository", message: "`repository` must be a plain `owner/repo`." });
  }
  const baseBranch = typeof input.baseBranch === "string" ? input.baseBranch.trim() : "";
  if (!isPlausibleBranchName(baseBranch)) {
    fail({ code: "invalid_base_branch", path: "baseBranch", message: "`baseBranch` must be a plausible git branch name." });
  }

  const rawIssues = input.issues;
  const entries: RawEntry[] = [];
  if (!Array.isArray(rawIssues) || rawIssues.length === 0) {
    fail({ code: "empty_issues", path: "issues", message: "`issues` must be a non-empty array." });
  } else if (rawIssues.length > MAX_INTENT_ISSUES) {
    fail({
      code: "too_many_issues",
      path: "issues",
      message: `\`issues\` has ${rawIssues.length} entries — the limit is ${MAX_INTENT_ISSUES}.`,
    });
  } else {
    rawIssues.forEach((raw, i) => {
      const path = `issues[${i}]`;
      if (isIssueNumber(raw)) {
        entries.push({ issue: raw, alias: null, path, after: [] });
        return;
      }
      if (!isRecord(raw)) {
        const code = typeof raw === "number" ? "invalid_issue_number" : "invalid_entry";
        fail({ code, path, message: "an entry must be a positive safe integer issue number or `{ issue, id?, after? }`." });
        return;
      }
      const knownIssue = isIssueNumber(raw.issue) ? { issue: raw.issue } : {};
      for (const key of Object.keys(raw)) {
        if (!ENTRY_FIELDS.has(key))
          fail({ code: "unknown_field", path: `${path}.${key}`, ...knownIssue, message: `unknown field \`${key}\`.` });
      }
      if (!isIssueNumber(raw.issue)) {
        fail({ code: "invalid_issue_number", path: `${path}.issue`, message: "`issue` must be a positive safe integer." });
        return;
      }
      const issue = raw.issue;
      let alias: string | null = null;
      if (raw.id !== undefined) {
        if (typeof raw.id === "string" && INTENT_ALIAS_PATTERN.test(raw.id)) alias = raw.id;
        else
          fail({
            code: "invalid_alias",
            path: `${path}.id`,
            issue,
            message: "`id` must start with a letter and contain only letters, digits, `_` or `-` (at most 64 chars).",
          });
      }
      const after: RawEntry["after"] = [];
      if (raw.after !== undefined) {
        if (!Array.isArray(raw.after)) {
          fail({ code: "invalid_after", path: `${path}.after`, issue, message: "`after` must be an array of issue numbers or aliases." });
        } else if (raw.after.length > MAX_INTENT_PREDECESSORS) {
          fail({
            code: "too_many_predecessors",
            path: `${path}.after`,
            issue,
            message: `\`after\` has ${raw.after.length} entries — the limit is ${MAX_INTENT_PREDECESSORS}.`,
          });
        } else {
          raw.after.forEach((ref, j) => {
            after.push({ ref, path: `${path}.after[${j}]` });
          });
        }
      }
      entries.push({ issue, alias, path, after });
    });
  }

  // ── Identity uniqueness ─────────────────────────────────────────────────────────────────────────
  const byNumber = new Map<number, RawEntry>();
  const byAlias = new Map<string, RawEntry>();
  for (const e of entries) {
    const prior = byNumber.get(e.issue);
    if (prior) {
      fail({ code: "duplicate_issue", path: e.path, issue: e.issue, message: `issue #${e.issue} is already listed at ${prior.path}.` });
    } else byNumber.set(e.issue, e);
    if (e.alias !== null) {
      const priorAlias = byAlias.get(e.alias);
      if (priorAlias) {
        fail({ code: "duplicate_alias", path: `${e.path}.id`, issue: e.issue, message: `alias \`${e.alias}\` is already used at ${priorAlias.path}.` });
      } else byAlias.set(e.alias, e);
    }
  }

  // ── Resolve predecessors (forward references allowed) ──────────────────────────────────────────
  const resolved = new Map<RawEntry, number[]>();
  for (const e of entries) {
    const seen = new Set<number>();
    for (const { ref, path } of e.after) {
      let target: number | null = null;
      if (typeof ref === "number") {
        if (!isIssueNumber(ref)) {
          fail({ code: "invalid_ref", path, issue: e.issue, message: "a numeric reference must be a positive safe integer issue number." });
          continue;
        }
        if (!byNumber.has(ref)) {
          fail({ code: "unknown_ref", path, issue: e.issue, message: `issue #${ref} is not listed in \`issues\`.` });
          continue;
        }
        target = ref;
      } else if (typeof ref === "string") {
        if (/^#?\d+$/.test(ref.trim())) {
          fail({
            code: "ambiguous_ref",
            path,
            issue: e.issue,
            message: `\`${ref}\` is a string that looks like an issue number — use the number itself, or an alias that starts with a letter.`,
          });
          continue;
        }
        const aliased = byAlias.get(ref);
        if (!aliased) {
          fail({ code: "unknown_ref", path, issue: e.issue, message: `alias \`${ref}\` is not defined by any entry.` });
          continue;
        }
        target = aliased.issue;
      } else {
        fail({ code: "invalid_ref", path, issue: e.issue, message: "a reference must be an issue number or an alias string." });
        continue;
      }
      if (target === e.issue) {
        fail({ code: "self_dependency", path, issue: e.issue, message: `issue #${e.issue} cannot come after itself.` });
        continue;
      }
      if (seen.has(target)) {
        fail({ code: "duplicate_predecessor", path, issue: e.issue, message: `issue #${target} is already a predecessor of #${e.issue}.` });
        continue;
      }
      seen.add(target);
    }
    resolved.set(e, [...seen].sort((a, b) => a - b));
  }

  if (errors.length > 0) return { ok: false, intent: null, errors };

  // ── Cycle detection (only on otherwise-valid input) ────────────────────────────────────────────
  const preds = new Map<number, number[]>();
  for (const e of entries) preds.set(e.issue, resolved.get(e) ?? []);
  const cycle = findCycle(preds);
  if (cycle) {
    const head = cycle[0] ?? 0;
    const at = byNumber.get(head);
    return {
      ok: false,
      intent: null,
      errors: [
        {
          code: "cycle",
          path: at ? `${at.path}.after` : "issues",
          issue: head,
          message: `dependency cycle: ${cycle.map((n) => `#${n}`).join(" → ")}.`,
        },
      ],
    };
  }

  return {
    ok: true,
    errors: [],
    intent: {
      name,
      repository,
      baseBranch,
      issues: entries.map((e) => ({
        issue: e.issue,
        ref: `${repository}#${e.issue}`,
        alias: e.alias,
        path: e.path,
        after: resolved.get(e) ?? [],
      })),
    },
  };
}

/** Deterministic cycle finder: visits nodes in ascending order; returns the cycle as
 * `[a, …, a]` (each node comes after the next, i.e. following predecessor edges), or null. */
function findCycle(preds: Map<number, number[]>): number[] | null {
  const state = new Map<number, 1 | 2>();
  const stack: number[] = [];
  const visit = (n: number): number[] | null => {
    state.set(n, 1);
    stack.push(n);
    for (const p of preds.get(n) ?? []) {
      const s = state.get(p);
      if (s === 1) {
        const from = stack.indexOf(p);
        return [...stack.slice(from), p];
      }
      if (s === undefined) {
        const found = visit(p);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(n, 2);
    return null;
  };
  for (const n of [...preds.keys()].sort((a, b) => a - b)) {
    if (state.get(n) === undefined) {
      const found = visit(n);
      if (found) return found;
    }
  }
  return null;
}
