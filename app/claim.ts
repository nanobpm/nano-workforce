// The cross-instance claim (issue #1349): GitHub issue/PR ASSIGNMENT is the distributed lock that
// several nwf instances (and people working by hand) all see. The repo lock (app/repoLock.ts) only
// coordinates runs inside ONE instance; the claim is per issue/PR and across instances. Both apply,
// claim first.
//
// One canonical implementation: the pure decision (`decideClaim`), the ONE GitHub read/write port
// (`ClaimGithub`), and the acquire/release operations the `claim.acquire`/`claim.release` workers and
// the claim process (`resources/processes/claim.bpmn`, called by feature.bpmn and convergence-loop.bpmn)
// share. "Us" is the login nwf authenticates as — resolved once from `viewer { login }`, never configured.

import type { DataLayer } from "@nanobpm/urban";
import { runGh, useGh } from "./github.ts";
import { githubFetch } from "./githubTransient.ts";

/** One claimable GitHub subject: an issue, or a PR (a PR is an issue to the assignees endpoint). */
export interface ClaimSubject {
  kind: "issue" | "pr";
  number: number;
  assignees: string[];
}

/** What the claim read sees: our login plus every subject the run claims (the issue for a feature run;
 * the PR AND its closing issues for a convergence run). */
export interface ClaimSnapshot {
  viewer: string;
  subjects: ClaimSubject[];
}

/** `claimed` — we added our assignment to at least one subject; `ours` — every subject already carried
 * us (a retry or re-dispatch, idempotent); `locked` — some subject is assigned ONLY to other logins (the
 * lock-warning escalation); `unverified` — no GitHub transport is configured, so the claim cannot be
 * read (a hermetic/offline install runs unclaimed rather than wedging). */
export type ClaimOutcome = "claimed" | "ours" | "locked" | "unverified";

export interface ClaimDecision {
  outcome: Exclude<ClaimOutcome, "unverified">;
  /** Subjects (by number) we must assign ourselves to. Empty on `locked` without a take-over. */
  toAssign: number[];
  /** The other logins holding a locked subject, for the lock warning. */
  holders: string[];
  /** The locked subjects, `#N`, for the lock warning. */
  lockedSubjects: string[];
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The pure claim rule. Per subject: no assignee → assign us; includes us → fine; only others → locked.
 * Any locked subject blocks the WHOLE claim (we assign nothing) unless the human chose `takeOver`, which
 * adds us alongside the others (never removing them). */
export function decideClaim(snapshot: ClaimSnapshot, takeOver = false): ClaimDecision {
  const toAssign: number[] = [];
  const holders = new Set<string>();
  const lockedSubjects: string[] = [];
  for (const s of snapshot.subjects) {
    const assignees = s.assignees.filter((a) => a.trim() !== "");
    if (assignees.some((a) => same(a, snapshot.viewer))) continue;
    if (assignees.length > 0) {
      lockedSubjects.push(`#${s.number}`);
      for (const a of assignees) holders.add(a);
      if (!takeOver) continue;
    }
    if (!toAssign.includes(s.number)) toAssign.push(s.number);
  }
  if (lockedSubjects.length > 0 && !takeOver) return { outcome: "locked", toAssign: [], holders: [...holders], lockedSubjects };
  return { outcome: toAssign.length > 0 ? "claimed" : "ours", toAssign, holders: [...holders], lockedSubjects };
}

/** Whether a PR is held by ANOTHER instance/person: assigned, and not to us. The orphan-PR sweep skips
 * such a PR instead of adopting it (no hand-maintained exclusion list). */
export function heldByOthers(assignees: readonly string[], viewer: string | null): boolean {
  const live = assignees.filter((a) => a.trim() !== "");
  if (live.length === 0) return false;
  if (viewer === null) return true; // can't prove it's ours: leave it alone
  return !live.some((a) => same(a, viewer));
}

/** The ONE GitHub port the claim reads and writes through (a stub replaces it in tests). */
export interface ClaimGithub {
  /** `null` when no GitHub transport is configured. */
  read(repo: string, target: { issueNumber?: number | null; prNumber?: number | null }): Promise<ClaimSnapshot | null>;
  assign(repo: string, number: number, login: string): Promise<void>;
  unassign(repo: string, number: number, login: string): Promise<void>;
  /** Our login, or `null` when no transport is configured. */
  viewer(): Promise<string | null>;
}

const CLAIM_QUERY_ISSUE = `query($o:String!,$r:String!,$n:Int!){viewer{login} repository(owner:$o,name:$r){issue(number:$n){number assignees(first:50){nodes{login}}}}}`;
const CLAIM_QUERY_PR = `query($o:String!,$r:String!,$n:Int!){viewer{login} repository(owner:$o,name:$r){pullRequest(number:$n){number assignees(first:50){nodes{login}} closingIssuesReferences(first:20){nodes{number assignees(first:50){nodes{login}}}}}}}`;

interface Node {
  number?: number;
  assignees?: { nodes?: { login?: string }[] };
  closingIssuesReferences?: { nodes?: Node[] };
}

const loginsOf = (n: Node | null | undefined): string[] =>
  (n?.assignees?.nodes ?? []).flatMap((a) => (typeof a?.login === "string" ? [a.login] : []));

/** Parse the claim GraphQL payload (`{ data: { viewer, repository: { issue | pullRequest } } }`). */
export function parseClaimPayload(payload: unknown, kind: "issue" | "pr"): ClaimSnapshot {
  // biome-ignore lint/plugin: runtime contract boundary for parsed JSON
  const data = (payload as { data?: { viewer?: { login?: string }; repository?: { issue?: Node; pullRequest?: Node } } } | null)?.data;
  const viewer = data?.viewer?.login;
  if (typeof viewer !== "string" || viewer === "") throw new Error("claim: GitHub returned no viewer login");
  const node = kind === "pr" ? data?.repository?.pullRequest : data?.repository?.issue;
  if (!node || typeof node.number !== "number") throw new Error(`claim: GitHub returned no ${kind}`);
  const subjects: ClaimSubject[] = [{ kind, number: node.number, assignees: loginsOf(node) }];
  for (const i of node.closingIssuesReferences?.nodes ?? []) {
    if (typeof i?.number === "number") subjects.push({ kind: "issue", number: i.number, assignees: loginsOf(i) });
  }
  return { viewer, subjects };
}

async function graphql(query: string, vars: Record<string, string | number>, site: string): Promise<unknown | null> {
  if (await useGh()) {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [k, v] of Object.entries(vars)) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
    return JSON.parse(await runGh(args, { site }));
  }
  const token = process.env.GITHUB_TOKEN ?? "";
  if (!token) return null;
  const r = await githubFetch("https://api.github.com/graphql", {
    site,
    method: "POST",
    headers: { authorization: `bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query, variables: vars }),
  });
  if (!r.ok) throw new Error(`claim: GitHub GraphQL ${r.status}`);
  return await r.json();
}

async function assignees(repo: string, number: number, login: string, method: "POST" | "DELETE"): Promise<void> {
  const path = `repos/${repo}/issues/${number}/assignees`;
  const site = method === "POST" ? "github.claim-assign" : "github.claim-unassign";
  if (await useGh()) {
    await runGh(["api", path, "-X", method, "-f", `assignees[]=${login}`], { site });
    return;
  }
  const token = process.env.GITHUB_TOKEN ?? "";
  if (!token) return;
  const r = await githubFetch(`https://api.github.com/${path}`, {
    site,
    method,
    headers: { authorization: `bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
    body: JSON.stringify({ assignees: [login] }),
  });
  if (!r.ok) throw new Error(`claim: ${method} ${path} → ${r.status}`);
}

let viewerCache: string | null = null;

/** The production port: one GraphQL read (viewer + assignees + closing issues), REST assignees writes. */
export const githubClaimPort: ClaimGithub = {
  async read(repo, target) {
    const [o, r] = repo.split("/");
    const kind = target.prNumber ? "pr" : "issue";
    const n = Number(kind === "pr" ? target.prNumber : target.issueNumber);
    const payload = await graphql(kind === "pr" ? CLAIM_QUERY_PR : CLAIM_QUERY_ISSUE, { o: o ?? "", r: r ?? "", n }, "github.claim-read");
    if (payload === null) return null;
    const snap = parseClaimPayload(payload, kind);
    viewerCache = snap.viewer;
    return snap;
  },
  assign: (repo, number, login) => assignees(repo, number, login, "POST"),
  unassign: (repo, number, login) => assignees(repo, number, login, "DELETE"),
  async viewer() {
    if (viewerCache !== null) return viewerCache;
    const payload = await graphql("query{viewer{login}}", {}, "github.claim-viewer");
    // biome-ignore lint/plugin: runtime contract boundary for parsed JSON
    const login = (payload as { data?: { viewer?: { login?: string } } } | null)?.data?.viewer?.login;
    viewerCache = typeof login === "string" && login !== "" ? login : null;
    return viewerCache;
  },
};

let port: ClaimGithub = githubClaimPort;

/** The active claim port. */
export function claimGithub(): ClaimGithub {
  return port;
}

/** Swap the claim port (tests); returns a restore function. */
export function setClaimGithubForTests(p: ClaimGithub): () => void {
  const prior = port;
  port = p;
  viewerCache = null;
  return () => {
    port = prior;
    viewerCache = null;
  };
}

export interface AcquireClaimInput {
  /** The owning run (featureKey or prKey): the ledger key release reads. */
  ownerKey: string;
  repo: string;
  issueNumber?: number | null;
  prNumber?: number | null;
  takeOver?: boolean;
}

export interface AcquireClaimResult {
  outcome: ClaimOutcome;
  holders: string;
  lockedSubjects: string;
  assigned: number[];
}

type ClaimData = Pick<DataLayer, "open">;

/** Read, decide, and (when not locked) assign us, recording each assignment WE added in the durable
 * `issue_claims` ledger. Idempotent: a retry sees our assignment and is `ours`. */
export async function acquireClaim(data: ClaimData, input: AcquireClaimInput, gh: ClaimGithub = claimGithub()): Promise<AcquireClaimResult> {
  const snap = await gh.read(input.repo, { issueNumber: input.issueNumber ?? null, prNumber: input.prNumber ?? null });
  if (snap === null) return { outcome: "unverified", holders: "", lockedSubjects: "", assigned: [] };
  const d = decideClaim(snap, input.takeOver === true);
  const db = data.open();
  for (const n of d.toAssign) {
    // Ledger first: a crash between the two leaves a row whose release is a harmless no-op unassign,
    // never an assignment nwf added but cannot release.
    await db.exec(
      `INSERT INTO "issue_claims" ("owner_key", "repo", "number", "login", "added_at") VALUES (?, ?, ?, ?, ?)
       ON CONFLICT ("owner_key", "repo", "number") DO UPDATE SET "login" = excluded."login", "added_at" = excluded."added_at", "released_at" = NULL`,
      [input.ownerKey, input.repo, n, snap.viewer, new Date().toISOString()],
    );
    await gh.assign(input.repo, n, snap.viewer);
  }
  return { outcome: d.outcome, holders: d.holders.join(", "), lockedSubjects: d.lockedSubjects.join(", "), assigned: d.toAssign };
}

interface ClaimRow {
  repo: string;
  number: number;
  login: string;
}

/** Remove ONLY the assignments nwf added for `ownerKey` (the `issue_claims` ledger), as the login that
 * added them — another user's assignment is never removed. Idempotent: released rows are skipped.
 * Returns the subjects released. */
export async function releaseClaim(data: ClaimData, ownerKey: string, gh: ClaimGithub = claimGithub()): Promise<number[]> {
  const db = data.open();
  const rows = await db.query<ClaimRow>(`SELECT "repo", "number", "login" FROM "issue_claims" WHERE "owner_key" = ? AND "released_at" IS NULL`, [ownerKey]);
  const out: number[] = [];
  for (const r of rows) {
    await gh.unassign(r.repo, Number(r.number), r.login);
    await db.exec(`UPDATE "issue_claims" SET "released_at" = ? WHERE "owner_key" = ? AND "repo" = ? AND "number" = ?`, [new Date().toISOString(), ownerKey, r.repo, r.number]);
    out.push(Number(r.number));
  }
  return out;
}

/** Release the claims of the run a process instance tracks (the operator cancel door, which only knows
 * the process key): its feature run's and/or PR loop's owner keys. */
export async function releaseClaimsForProcess(data: ClaimData, processKey: string, gh: ClaimGithub = claimGithub()): Promise<number[]> {
  const db = data.open();
  const owners = [
    ...(await db.query<{ k: string }>(`SELECT "feature_key" AS "k" FROM "feature_runs" WHERE "process_key" = ?`, [processKey])),
    ...(await db.query<{ k: string }>(`SELECT "pr_key" AS "k" FROM "pull_requests" WHERE "process_key" = ?`, [processKey])),
  ];
  // A delivery-graph run's agent steps claim under their node-qualified lock key `<runKey>:<el>:lock`
  // (`agentStepLockRunKey`), so a cancelled graph releases every step claim under its run key.
  const runs = await db.query<{ k: string }>(`SELECT "run_key" AS "k" FROM "delivery_graph_runs" WHERE "process_key" = ?`, [processKey]);
  for (const r of runs) {
    const prefix = `${String(r.k)}:`;
    const keys = await db.query<{ k: string }>(`SELECT DISTINCT "owner_key" AS "k" FROM "issue_claims" WHERE "released_at" IS NULL AND substr("owner_key", 1, ?) = ?`, [prefix.length, prefix]);
    owners.push(...keys);
  }
  const out: number[] = [];
  for (const o of owners) out.push(...(await releaseClaim(data, String(o.k), gh)));
  return out;
}
