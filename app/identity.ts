// Multi-player identity (issue #1189): the ONE place nwf turns Urban's verified caller (ADR 0069,
// nano-ide#673) into who-did-what, operator-role and repo-access decisions.
//
// Zero-config is unchanged: with Urban auth disabled every request is `ANONYMOUS_CALLER`, which is
// treated as the single operator — no role gate, no GitHub access check, attribution `operator`.
//
// Identity is ALWAYS taken from the verified caller, never from a request body.

import type { DataLayer } from "@nanobpm/urban";
import type { Caller } from "@nanobpm/urban/runtime";
import { callerHasRole } from "@nanobpm/urban/runtime";
import { readEnv, readEnvOr } from "./contracts.ts";
import { githubRest, runGh } from "./github.ts";
import { serialSync } from "./serialTx.ts";

/** The attribution recorded when auth is disabled (the single, anonymous operator). */
export const SINGLE_OPERATOR = "operator";

/** The default escalation candidate group (the historical `candidateGroups="operators"`). */
export const DEFAULT_ESCALATION_GROUP = "operators";

/** True when the request carries a verified identity (auth enabled and a credential presented). */
export function isAuthenticated(caller: Caller | undefined): caller is Caller {
  return caller !== undefined && caller.kind !== "anonymous";
}

/** Whether a caller's repository write access is checked (issue #1189): only a verified USER. Anonymous
 *  (auth off) and machine clients pass every repository check, so a door must not refuse them for a
 *  repository it merely could not resolve. The ONE rule `RepoAccessChecker.check` gates on. */
export function requiresRepoAuthorization(caller: Caller | undefined): caller is Caller & { kind: "user" } {
  return isAuthenticated(caller) && caller.kind === "user";
}

/** The caller identity component of a request-coalescing key: requests from different callers must
 *  never share one caller's admission result or ownership. */
export function callerFingerprint(caller: Caller | undefined): string | null {
  return isAuthenticated(caller) ? `${caller.kind}:${principalOf(caller) ?? ""}:${caller.login ?? ""}` : null;
}

/** The principal name recorded as `submittedBy` / `answeredBy`: the username for a user, the client
 *  id for a machine, else the GitHub login or subject. `null` for the anonymous caller. */
export function principalOf(caller: Caller | undefined): string | null {
  if (!isAuthenticated(caller)) return null;
  const pick = (v: string | undefined): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
  if (caller.kind === "user") return pick(caller.username) ?? pick(caller.login) ?? pick(caller.clientId) ?? pick(caller.subject);
  return pick(caller.clientId) ?? pick(caller.subject) ?? pick(caller.username);
}

/** The attribution string for an action: the principal, or {@link SINGLE_OPERATOR} with auth off. */
export function attributionOf(caller: Caller | undefined): string {
  return principalOf(caller) ?? SINGLE_OPERATOR;
}

/** The configured operator roles (any-of), from `NANO_WORKFORCE_OPERATOR_ROLES`. Never empty: Urban's
 *  `callerHasRole(caller, [])` grants every caller, so a delimiter-only value (e.g. `,`) falls back
 *  to the default `operator` role instead of opening operator commands to everyone (fail closed). */
export function operatorRoles(env: Record<string, string | undefined> = process.env): string[] {
  const roles = readEnvOr("NANO_WORKFORCE_OPERATOR_ROLES", "operator", env)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  return roles.length > 0 ? roles : ["operator"];
}

/** A Camunda-shaped RFC 9457 problem body (`title` = upper-snake status name), matching Urban's own
 *  `problem()` so a 401/403 from nwf reads the same as one from the runtime and the engine. */
// `ok: false` + `error` (mirroring `detail`) so nwf's own `{ error }` response contract still carries the reason.
export function problemBody(status: 401 | 403, detail: string, instance = ""): { type: string; title: string; status: number; detail: string; instance: string; ok: false; error: string } {
  return { type: "about:blank", title: status === 401 ? "UNAUTHORIZED" : "FORBIDDEN", status, detail, instance, ok: false, error: detail };
}

export type Gate = { ok: true } | { ok: false; status: 401 | 403; body: ReturnType<typeof problemBody> };

/** Operator-only commands (ack, cancel, cancel-pr, incident retry, admin). Anonymous (auth off) is
 *  the single operator and passes; a verified caller must hold an operator role or group. */
export function requireOperator(caller: Caller | undefined, env: Record<string, string | undefined> = process.env): Gate {
  if (!isAuthenticated(caller)) return { ok: true };
  const roles = operatorRoles(env);
  if (callerHasRole(caller, roles)) return { ok: true };
  return {
    ok: false,
    status: 403,
    body: problemBody(403, `Insufficient permissions to perform this operator command: requires one of the roles [${roles.join(", ")}]`),
  };
}

/** The escalation candidate group for a repo, from `NANO_WORKFORCE_REPO_GROUPS` (exact
 *  `owner/repo` wins over `owner/*`), else {@link DEFAULT_ESCALATION_GROUP}. */
export function candidateGroupFor(repo: string | null | undefined, env: Record<string, string | undefined> = process.env): string {
  const raw = readEnv("NANO_WORKFORCE_REPO_GROUPS", env);
  if (!raw || !repo) return DEFAULT_ESCALATION_GROUP;
  let map: unknown;
  try {
    map = JSON.parse(raw);
  } catch {
    return DEFAULT_ESCALATION_GROUP;
  }
  if (!map || typeof map !== "object" || Array.isArray(map)) return DEFAULT_ESCALATION_GROUP;
  const lower = new Map<string, unknown>(Object.entries(map).map(([k, v]) => [k.trim().toLowerCase(), v]));
  const r = repo.trim().toLowerCase();
  const owner = r.split("/")[0] ?? "";
  for (const key of [r, `${owner}/*`]) {
    const v = lower.get(key);
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return DEFAULT_ESCALATION_GROUP;
}

/** The escalation ownership seeded onto every submitted run: the submitter is the assignee and the
 *  repo's team is the candidate group. Auth off → unassigned, `operators` (unchanged). */
export interface EscalationOwnership {
  submittedBy: string | null;
  escalationAssignee: string | null;
  escalationCandidateGroup: string;
  /** Issue #1940: the repositories the submitting user was authorized for at admission — the scope
   *  every PR enrolled for this run must stay inside ({@link enrollmentRepoRefusal}). Absent/null when
   *  no user repository authorization applies (auth disabled, or a machine client). */
  authorizedRepos?: readonly string[] | null;
  /** Issue #1940: the run was launched by a caller exempt from repository authorization (a machine
   *  client), recorded independently of any escalation assignee it inherited (a staged revision). */
  repoScopeExempt?: boolean;
  /** Issue #2024: the agent id the request DECLARED (`X-Nano-Agent-Id`, app/declaredAgent.ts). A
   *  claim, never a credential: it never fills `submittedBy` and never affects any decision. */
  declaredAgent?: string | null;
}

/** Issue #2024: the ownership with the request's declared agent attached (no-op for null). */
export function withDeclaredAgent<T extends EscalationOwnership>(ownership: T, declaredAgent: string | null | undefined): T {
  return declaredAgent ? { ...ownership, declaredAgent } : ownership;
}

export function escalationOwnership(caller: Caller | undefined, repo: string | null | undefined, env: Record<string, string | undefined> = process.env): EscalationOwnership {
  const who = principalOf(caller);
  const scoped = requiresRepoAuthorization(caller) && typeof repo === "string" && repo.trim() !== "";
  return {
    submittedBy: who,
    escalationAssignee: caller?.kind === "user" ? who : null,
    escalationCandidateGroup: candidateGroupFor(repo, env),
    ...(scoped ? { authorizedRepos: [repo.trim()] } : {}),
  };
}

/** The ONE repository-authorization check at PR enrollment (issue #1940), applied by `submitPr` to every
 *  enrollment — operator doors, contract-met agent results, escalation resumes, implicit agent
 *  converge/merge and delivery connectors alike. A run submitted by a verified user may only enroll a
 *  PR in a repository that user was authorized for; when that scope cannot be established the
 *  enrollment fails closed. Ownerless or machine-client runs (auth disabled) are unchanged. Returns the
 *  refusal message, or `null` to admit. */
export function enrollmentRepoRefusal(ownership: EscalationOwnership | null | undefined, prKey: string, prRepo: string): string | null {
  if (!ownership || ownership.repoScopeExempt === true) return null;
  const scope = ownership.authorizedRepos ?? null;
  // A recorded scope binds whoever owns the escalations: a verified user's staged dispatch records the
  // scope even when the staged revision carried no escalation assignee.
  if (scope === null || scope.length === 0) {
    if (ownership.escalationAssignee === null) return null;
    return `PR enrollment refused: ${prKey} belongs to a run submitted by ${ownership.escalationAssignee}, but the repositories that user was authorized for cannot be established (issue #1940)`;
  }
  const want = prRepo.toLowerCase();
  if (scope.some((r) => r.toLowerCase() === want)) return null;
  return `PR enrollment refused: ${prKey} is outside the repositories ${ownership.escalationAssignee ?? ownership.submittedBy ?? "the dispatching user"} was authorized for (${scope.join(", ")}) (issue #1940)`;
}

/** Raised by `submitPr` when {@link enrollmentRepoRefusal} refuses an enrollment. */
export class EnrollmentUnauthorizedError extends Error {
  override name = "EnrollmentUnauthorizedError";
}

/** The ownership a parked escalation carries in its variables (seeded at submit by
 *  {@link escalationOwnership}). A run submitted before #1189 has none → the `operators` group. */
export function taskOwnership(variables: Record<string, unknown> | undefined): { assignee: string | null; candidateGroups: string[] } {
  const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
  return {
    assignee: str(variables?.escalationAssignee),
    candidateGroups: [str(variables?.escalationCandidateGroup) ?? DEFAULT_ESCALATION_GROUP],
  };
}

/** Whether `caller` may answer a user task with this assignee / candidate groups — the Camunda
 *  task-worker rule: the assignee, a member of a candidate group, or an operator. Anonymous passes. */
export function mayCompleteTask(
  caller: Caller | undefined,
  task: { assignee?: string | null; candidateGroups?: readonly string[] | null },
  env: Record<string, string | undefined> = process.env,
): Gate {
  if (!isAuthenticated(caller)) return { ok: true };
  const who = principalOf(caller);
  // Assignees are user identities (escalationOwnership never assigns a client), and usernames and
  // client ids are separate namespaces: only a USER caller can match by assignee.
  if (caller?.kind === "user" && task.assignee && who && task.assignee === who) return { ok: true };
  if (callerHasRole(caller, operatorRoles(env))) return { ok: true };
  const groups = (task.candidateGroups ?? []).filter((g) => g.trim() !== "");
  if (groups.length > 0 && callerHasRole(caller, groups)) return { ok: true };
  return {
    ok: false,
    status: 403,
    body: problemBody(403, "Insufficient permissions to perform operation 'UPDATE_USER_TASK' on resource 'PROCESS_DEFINITION': not the assignee or a candidate"),
  };
}

/** The ledger actor kind for a completion by `caller` (issue #1189): a verified machine client is an
 *  `agent` (reversible, agent policy); a user — or the anonymous operator with auth off — is `human`. */
export function completionActorKind(caller: Caller | undefined): "agent" | "human" {
  return caller?.kind === "client" ? "agent" : "human";
}

/** Reads a GitHub user's permission on a repo (`admin`/`maintain`/`write`/`triage`/`read`/`none`). */
export type RepoPermissionReader = (repo: string, login: string) => Promise<string>;

/** Transport-aware (README: a token-only deployment has no `gh` CLI): the REST seam when a
 *  `GITHUB_TOKEN` is configured, else the `gh` CLI. Both bounded and fail closed via the caller. */
const ghPermissionReader: RepoPermissionReader = async (repo, login) => {
  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) {
    const res = await githubRest("identity.repo-permission", token, 15_000)("GET", `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`);
    const perm = res && typeof res === "object" && "permission" in res ? res.permission : undefined;
    if (typeof perm !== "string") throw new Error("permission lookup returned no permission");
    return perm;
  }
  const out = await runGh(["api", `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`, "--jq", ".permission"], {
    site: "identity.repo-permission",
    timeoutMs: 15_000,
  });
  return out.trim();
};

const WRITE_LEVELS = new Set(["admin", "maintain", "write"]);

/** A cached GitHub write-access check (Camunda has no "repo" resource, so nwf keeps it). */
export class RepoAccessChecker {
  private readonly cache = new Map<string, { at: number; ok: boolean }>();
  private readonly reader: RepoPermissionReader;
  private readonly ttlMs: number;
  private readonly now: () => number;
  constructor(opts: { reader?: RepoPermissionReader; ttlMs?: number; now?: () => number } = {}) {
    this.reader = opts.reader ?? ghPermissionReader;
    const ttl = opts.ttlMs ?? Number(readEnvOr("NANO_WORKFORCE_REPO_ACCESS_TTL_MS", "300000"));
    this.ttlMs = Number.isFinite(ttl) && ttl >= 0 ? ttl : 300_000;
    this.now = opts.now ?? Date.now;
  }

  /** Anonymous (auth off) and machine clients pass (a worker/client is authorized by its engine
   *  role). A user needs a GitHub login claim and write access to `repo`. */
  async check(caller: Caller | undefined, repo: string): Promise<Gate> {
    if (!requiresRepoAuthorization(caller)) return { ok: true };
    const login = caller.login?.trim();
    if (!login) {
      return { ok: false, status: 403, body: problemBody(403, "Insufficient permissions: the caller has no GitHub login claim, so write access to the repository cannot be verified") };
    }
    const key = `${repo.toLowerCase()}\u0000${login.toLowerCase()}`;
    const hit = this.cache.get(key);
    let ok: boolean;
    if (hit && this.now() - hit.at < this.ttlMs) ok = hit.ok;
    else {
      try {
        ok = WRITE_LEVELS.has(await this.reader(repo, login));
      } catch {
        // Fail closed; a failure is not cached so the next call retries.
        return { ok: false, status: 403, body: problemBody(403, `Insufficient permissions: could not verify write access to ${repo} for ${login}`) };
      }
      this.cache.set(key, { at: this.now(), ok });
    }
    return ok ? { ok: true } : { ok: false, status: 403, body: problemBody(403, `Insufficient permissions: ${login} has no write access to ${repo}`) };
  }
}

/** The submit admission shared by every submit door: the repo write-access check, then the
 *  ownership (submitter + escalation assignee/group) to seed onto the run. */
export async function admitSubmitter(
  caller: Caller | undefined,
  repo: string,
  checker: RepoAccessChecker = repoAccess,
): Promise<{ ok: true; ownership: EscalationOwnership } | { ok: false; status: 401 | 403; body: ReturnType<typeof problemBody> }> {
  const gate = await checker.check(caller, repo);
  if (!gate.ok) return gate;
  return { ok: true, ownership: escalationOwnership(caller, repo) };
}

/** The process-wide checker used by the submit and cancel operations. */
export const repoAccess = new RepoAccessChecker();

/** The run kinds recorded in `run_submitters` (issue #1189): the {@link RunKind} of `/run`, so the
 *  attribution of a feature and an epic sharing one issue key never collide. */
export type SubmitKind = "feature" | "epic" | "pr" | "delivery" | "staged-delivery";

/** The run an attribution belongs to: its kind, subject key, and engine instance (null while the run
 *  is staged and not yet launched). */
export interface RunRef {
  kind: SubmitKind;
  subjectKey: string;
  processKey?: string | null;
}

/** The stored subject key: GitHub references (`owner/repo#N`) are case-insensitive and normalised to
 *  lowercase; a delivery run key is opaque and case-sensitive, so it is kept verbatim. */
function subjectKeyOf(run: RunRef): string {
  return run.kind === "delivery" || run.kind === "staged-delivery" ? run.subjectKey : run.subjectKey.toLowerCase();
}

function processKeyOf(v: string | null | undefined): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** Record who submitted a run (one row per kind + subject; a new launch overwrites with its submitter
 *  and process key). Call it only when a NEW run starts, never on an idempotent `alreadyRunning`. */
/** The one `run_submitters` upsert (issue #1189): shared by {@link recordSubmitter} and by staging, which
 *  runs it INSIDE the proposal's staging transaction so a revision is never dispatchable unattributed. */
export function submitterUpsert(run: RunRef, ownership: EscalationOwnership): { sql: string; params: (string | number | null)[] } {
  const callerKind = ownership.submittedBy === null ? null : ownership.escalationAssignee !== null ? "user" : "client";
  const scope = ownership.authorizedRepos && ownership.authorizedRepos.length > 0 ? JSON.stringify([...ownership.authorizedRepos]) : null;
  return {
    sql:
      "INSERT INTO run_submitters (kind, subject_key, process_key, submitted_by, caller_kind, submitted_at, authorized_repos, repo_scope_exempt, declared_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(kind, subject_key) DO UPDATE SET process_key = excluded.process_key, submitted_by = excluded.submitted_by, caller_kind = excluded.caller_kind, submitted_at = excluded.submitted_at, authorized_repos = excluded.authorized_repos, repo_scope_exempt = excluded.repo_scope_exempt, declared_agent = excluded.declared_agent",
    params: [run.kind, subjectKeyOf(run), processKeyOf(run.processKey), ownership.submittedBy, callerKind, new Date().toISOString(), scope, ownership.repoScopeExempt === true ? 1 : null, ownership.declaredAgent ?? null],
  };
}

/** Record who submitted a run (one row per kind + subject; a new launch overwrites with its submitter
 *  and process key). Call it only when a NEW run starts, never on an idempotent `alreadyRunning`. */
export async function recordSubmitter(data: DataLayer, run: RunRef, ownership: EscalationOwnership): Promise<void> {
  // Best-effort: attribution must never fail a run that has already started.
  // Through the process-wide SQLite queue (app/serialTx.ts): a bare write could join, and be rolled
  // back with, another handler's suspended transaction on the same connection.
  const { sql, params } = submitterUpsert(run, ownership);
  try {
    await serialSync(() => data.source().db.run(sql, params));
  } catch (err) {
    console.error(`[identity] record submitter of ${run.kind} ${run.subjectKey}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Persist (or, with no ownership, CLEAR) a run's attribution inside canonical admission, BEFORE the
 *  engine instance exists (issue #1940). Unlike {@link recordSubmitter} it is not best-effort: nothing
 *  has launched yet, so a failed write fails the start instead of leaving a run unattributed (a crash
 *  after launch, before a post-launch write, lost the submitter on every `already-active` retry) or
 *  attributed to a PREVIOUS launch's submitter (an internal launch omitting ownership). The row is
 *  written keyless; {@link bindSubmitterProcess} binds the instance once its key is known. */
export async function persistSubmitterBeforeLaunch(data: DataLayer, run: Omit<RunRef, "processKey">, ownership: EscalationOwnership | undefined, repo: string | null): Promise<void> {
  const { sql, params } = submitterUpsert({ ...run, processKey: null }, ownership ?? ownerlessOwnership(repo));
  // A data layer with no SQL source has no attribution store (and nothing reads one): nothing to persist.
  let db: ReturnType<DataLayer["source"]>["db"];
  try {
    db = data.source().db;
  } catch {
    return;
  }
  await serialSync(() => db.run(sql, params));
}

/** Bind the keyless attribution written by {@link persistSubmitterBeforeLaunch} to the launched
 *  instance. Only a still-keyless row is bound, so a newer launch's row is never claimed. */
export async function bindSubmitterProcess(data: DataLayer, run: Omit<RunRef, "processKey">, processKey: string): Promise<void> {
  try {
    await serialSync(() =>
      data.source().db.run("UPDATE run_submitters SET process_key = ? WHERE kind = ? AND subject_key = ? AND process_key IS NULL", [processKey, run.kind, subjectKeyOf(run)]),
    );
  } catch (err) {
    console.error(`[identity] bind submitter of ${run.kind} ${run.subjectKey}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The attribution of ONE staged revision of a delivery proposal. It lives under its OWN kind
 *  (`staged-delivery`), never as a `delivery` subject: a delivery run key is caller-chosen and opaque,
 *  so any in-kind prefix could be claimed by a live run's key and staging would overwrite that run's
 *  attribution (issue #1189 review). It is keyed by digest AND the revision's `stage_seq`: every
 *  re-stage of a digest (through any staging door) takes a new seq, so it never inherits a previous
 *  submitter — a revision staged without one dispatches ownerless rather than as someone else. */
export function stagedRun(digest: string, stageSeq: number): RunRef {
  return { kind: "staged-delivery", subjectKey: `${digest}@${stageSeq}` };
}

/** Re-point a recorded attribution at a successor stage instance (issue #1189): a PR's convergence →
 *  merge → reconverge handoffs are ONE submission, so the attribution follows the live instance rather
 *  than being orphaned on the retired one. Best-effort, like {@link recordSubmitter}. */
export async function rebindSubmitter(data: DataLayer, run: RunRef, processKey: string): Promise<void> {
  // `run.processKey`, when given, is the EXPECTED predecessor: only an attribution still bound to that
  // instance (or to no instance yet) follows the handoff, so a stale row from an unrelated earlier
  // launch is never re-pointed at — and so never claims — the new run.
  const expected = processKeyOf(run.processKey);
  try {
    await serialSync(() =>
      expected === null
        ? data.source().db.run("UPDATE run_submitters SET process_key = ? WHERE kind = ? AND subject_key = ?", [processKey, run.kind, subjectKeyOf(run)])
        : data
            .source()
            .db.run("UPDATE run_submitters SET process_key = ? WHERE kind = ? AND subject_key = ? AND (process_key IS NULL OR process_key = ?)", [
              processKey,
              run.kind,
              subjectKeyOf(run),
              expected,
            ]),
    );
  } catch (err) {
    console.error(`[identity] rebind submitter of ${run.kind} ${run.subjectKey}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

type SubmitterRow = { submitted_by: string | null; caller_kind: string | null; process_key: string | null; authorized_repos: string | null; repo_scope_exempt?: number | null; declared_agent?: string | null };

function parseAuthorizedRepos(raw: string | null | undefined): string[] | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((r): r is string => typeof r === "string" && r.trim() !== "") : null;
  } catch {
    return null;
  }
}

function submitterRow(data: DataLayer, run: RunRef): SubmitterRow | undefined {
  let row: SubmitterRow | undefined;
  try {
    row = data
      .source()
      .db.all<SubmitterRow>(
        "SELECT submitted_by, caller_kind, process_key, authorized_repos, repo_scope_exempt, declared_agent FROM run_submitters WHERE kind = ? AND subject_key = ? LIMIT 1",
        [run.kind, subjectKeyOf(run)],
      )[0];
  } catch {
    return undefined; // no default source / table → unknown
  }
  if (!row) return undefined;
  // The selected run is a different launch than the one recorded → its submitter is unknown.
  const want = processKeyOf(run.processKey);
  const have = processKeyOf(row.process_key);
  if (want !== null && have !== null && want !== have) return undefined;
  return row;
}

/** The ownership of a run recorded earlier (a staged start). Unrecorded → unassigned, the repo's group. */
export function recordedOwnership(data: DataLayer, run: RunRef, repo: string | null): EscalationOwnership {
  const row = submitterRow(data, run);
  const who = row?.submitted_by ?? null;
  const authorizedRepos = parseAuthorizedRepos(row?.authorized_repos);
  return { submittedBy: who, escalationAssignee: row?.caller_kind === "user" ? who : null, escalationCandidateGroup: candidateGroupFor(repo), ...(authorizedRepos ? { authorizedRepos } : {}),
    ...(row?.repo_scope_exempt === 1 ? { repoScopeExempt: true } : {}),
    ...(row?.declared_agent ? { declaredAgent: row.declared_agent } : {}),
  };
}

/** The ownerless attribution: unknown submitter, unassigned, offered to the repo's group. Recording it
 *  on a fresh unattended enrollment clears a previous launch's stale submitter (issue #1189 review). */
export function ownerlessOwnership(repo: string | null): EscalationOwnership {
  return { submittedBy: null, escalationAssignee: null, escalationCandidateGroup: candidateGroupFor(repo) };
}

/** Who submitted this run, or null (unknown, a different launch, or auth disabled). */
export function submitterOf(data: DataLayer, run: RunRef): string | null {
  return submitterRow(data, run)?.submitted_by ?? null;
}

/** Issue #2024: the agent id the run's submitter DECLARED, or null (none, a different launch, or unknown). */
export function declaredSubmitterOf(data: DataLayer, run: RunRef): string | null {
  return submitterRow(data, run)?.declared_agent ?? null;
}

/** The attribution of an operator request (issue #2024): the verified caller and the declared agent. */
export interface OperatorRequest {
  caller: Caller | undefined;
  declaredAgent: string | null;
}

/** An operator command recorded with its attribution (issue #2024). */
export type OperatorCommand = "cancel" | "cancel-pr" | "acknowledge" | "incident-retry";

/** The aggregate an operator command targeted (issue #2024): its base table and its OWN key. Keys of
 *  different aggregates can collide (a delivery run may be keyed `o/r#1`), so a subject is always the
 *  (kind, key) pair. `instance` is a bare engine key with no tracked aggregate. */
export interface OperatorSubject {
  kind: string;
  key: string;
}

/** Each tracked aggregate's own subject-key column. A row can carry ANOTHER aggregate's key too (a
 *  feature run records the `pr_key` it produced), so the column is chosen by table, never by probing. */
const OPERATOR_SUBJECT_KEY_COLUMN: Readonly<Record<string, string>> = {
  pull_requests: "pr_key",
  plans: "plan_key",
  feature_runs: "feature_key",
  delivery_graph_runs: "run_key",
};

/** The ONE resolver for the subject of an operator command over a tracked record (cancel, incident
 *  retry): the record's own key under its table, else the engine instance key. */
export function operatorSubjectOf(table: string | undefined, row: Record<string, unknown> | undefined, processInstanceKey: string): OperatorSubject {
  const column = table === undefined ? undefined : OPERATOR_SUBJECT_KEY_COLUMN[table];
  const value = column === undefined ? undefined : row?.[column];
  if (table !== undefined && typeof value === "string" && value.trim() !== "") return { kind: table, key: value.trim() };
  return { kind: "instance", key: processInstanceKey };
}

/** Record an operator command made through a request door: the verified attribution and the declared
 *  agent. Best-effort: attribution must never fail a command that has already taken effect. */
export async function recordOperatorAction(
  data: DataLayer,
  input: { command: OperatorCommand; subject: OperatorSubject; caller: Caller | undefined; declaredAgent: string | null },
): Promise<void> {
  try {
    await serialSync(() =>
      data
        .source()
        .db.run("INSERT INTO operator_actions (command, subject_kind, subject_key, actor, declared_agent, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
          input.command,
          input.subject.kind,
          input.subject.key,
          attributionOf(input.caller),
          input.declaredAgent,
          new Date().toISOString(),
        ]),
    );
  } catch (err) {
    console.error(`[identity] record operator ${input.command}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The operator commands recorded for a subject, oldest first (issue #2024). */
export function operatorActionsFor(data: DataLayer, subject: OperatorSubject): { command: string; actor: string; declaredAgent: string | null; at: string }[] {
  try {
    return data
      .source()
      .db.all<{ command: string; actor: string; declared_agent: string | null; created_at: string }>(
        "SELECT command, actor, declared_agent, created_at FROM operator_actions WHERE subject_kind = ? AND subject_key = ? ORDER BY id",
        [subject.kind, subject.key],
      )
      .map((r) => ({ command: r.command, actor: r.actor, declaredAgent: r.declared_agent ?? null, at: r.created_at }));
  } catch {
    return [];
  }
}
